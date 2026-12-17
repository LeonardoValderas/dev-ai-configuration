#!/bin/bash
# Publishes the DAC browser E2E runner image so OTHER machines can run the gate.
#
# Why this exists: an image id identifies one build, not a recipe. Measured on one machine, with the same
# Containerfile and the same podman, a --no-cache rebuild produced a different id and different layer
# diff_ids. So "rebuild it there" can never reproduce the authorized identity. One machine builds and
# publishes; every other machine pulls `repo@digest` and podman verifies the bytes against that digest.
#
# This script PUSHES to a registry: it is the only step that writes anything outside this machine, it is
# never run by `dac review`, and it needs you to be logged in already (podman login <registry>). It does
# not log in, does not create repositories and does not touch the authorized constants: it prints them for
# you to review and commit.
#
# Usage: publish.sh <registry-repo> [local-tag]
#   e.g. publish.sh ghcr.io/<owner>/dac-e2e-runner
set -euo pipefail

REPO="${1:-}"
TAG="${2:-localhost/dac-e2e-runner:pinned}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[ -n "$REPO" ] || { echo "usage: publish.sh <registry-repo> [local-tag]" >&2; exit 2; }
case "$REPO" in
  *@*|*:*/*) echo "pass a repository without a tag or digest, e.g. ghcr.io/<owner>/dac-e2e-runner" >&2; exit 2;;
  localhost/*) echo "localhost is not a registry: other machines cannot pull from it" >&2; exit 2;;
  *[A-Z]*) echo "registry repository names must be lowercase: try $(echo "$REPO" | tr '[:upper:]' '[:lower:]')" >&2; exit 2;;
  */*) ;;
  *) echo "a registry repository needs a host, e.g. ghcr.io/<owner>/dac-e2e-runner" >&2; exit 2;;
esac

command -v podman >/dev/null || { echo "podman is not installed" >&2; exit 1; }
podman image exists "$TAG" || { echo "local image $TAG is not present (build it with build.sh)" >&2; exit 1; }

LOCAL_ID=$(podman image inspect "$TAG" --format '{{.Id}}')
LOCAL_DIGEST=$(podman image inspect "$TAG" --format '{{.Digest}}')

echo "local image:   $TAG"
echo "  id:          $LOCAL_ID"
echo "  digest:      $LOCAL_DIGEST"

# The tag carries the local digest only so a human can find this artifact; the tag is NOT the identity,
# and neither is the local digest. What gets authorized is the digest the REGISTRY stored, which this
# script reads from the push itself.
SHORT="${LOCAL_DIGEST#sha256:}"; SHORT="${SHORT:0:12}"
PUSH_TAG="$REPO:pinned-$SHORT"
echo "pushing to:    $PUSH_TAG"
echo

# --format oci keeps the manifest in the format it was built in, rather than letting it be converted to
# docker v2s2. That still does NOT make the published digest equal the local one: a locally built image's
# manifest references uncompressed layer diff_ids, while the push stores gzip-compressed blobs, so the
# published manifest is different bytes with a different digest (measured: local sha256:be2caf1640ca was
# never served by the registry, which answered `manifest unknown`). The config digest - the image id -
# does survive the push unchanged, and that is what ties the published artifact to what was built here.
DIGESTFILE=$(mktemp)
PUSH_LOG=$(mktemp)
cleanup() { rm -f "$DIGESTFILE" "$PUSH_LOG"; }
trap cleanup EXIT

if ! podman push --format oci --digestfile "$DIGESTFILE" "$TAG" "$PUSH_TAG" >"$PUSH_LOG" 2>&1; then
  echo
  tail -5 "$PUSH_LOG" >&2
  echo >&2
  if grep -qi 'does not match expected scopes\|permission_denied\|insufficient_scope' "$PUSH_LOG"; then
    echo "The registry accepted the credential and refused the write: the token lacks write:packages." >&2
    echo "  - it must be a CLASSIC token (ghcr.io does not accept fine-grained tokens for push)" >&2
    echo "  - with the write:packages scope ticked" >&2
    echo "  Check the scopes at https://github.com/settings/tokens, then log in again." >&2
  elif grep -qi 'unauthorized\|bearer token\|403\|401' "$PUSH_LOG"; then
    echo "The registry rejected the credential. Log in first:  podman login ${REPO%%/*}" >&2
  else
    echo "The push failed for the reason printed above; nothing was published." >&2
  fi
  exit 1
fi
tail -5 "$PUSH_LOG"

PUBLISHED_DIGEST=$(tr -d '[:space:]' < "$DIGESTFILE")
case "$PUBLISHED_DIGEST" in
  sha256:*) ;;
  *) echo "the push did not report a published digest; nothing can be authorized" >&2; exit 1;;
esac

echo
echo "published digest: $PUBLISHED_DIGEST"
[ "$PUBLISHED_DIGEST" = "$LOCAL_DIGEST" ] \
  || echo "  (expected: it differs from the local manifest digest $LOCAL_DIGEST - see the comment above)"
echo
echo "verifying by pulling that digest back..."

# podman does the verification, not this script: asking for repo@PUBLISHED_DIGEST either returns those
# exact manifest bytes or fails. The failure is then reported as the registry stated it - a missing
# manifest and a refused credential are different problems, and the operator is told which one it is.
PULL_LOG=$(mktemp)
cleanup() { rm -f "$DIGESTFILE" "$PUSH_LOG" "$PULL_LOG"; }
if ! podman pull --quiet "$REPO@$PUBLISHED_DIGEST" >"$PULL_LOG" 2>&1; then
  echo
  tail -3 "$PULL_LOG" >&2
  echo >&2
  if grep -qi 'manifest unknown\|not found' "$PULL_LOG"; then
    echo "REFUSING: the registry does not serve the digest it just reported storing." >&2
    echo "Do NOT register it: nothing can be pulled by that identity." >&2
  elif grep -qi 'unauthorized\|denied\|403\|401' "$PULL_LOG"; then
    echo "The push succeeded but reading it back was refused: the token can write packages but not read" >&2
    echo "them. Tick read:packages as well, log in again and re-run; nothing needs to be pushed twice." >&2
  else
    echo "REFUSING: could not read the published image back, for the reason above." >&2
  fi
  exit 1
fi

PULLED_ID=$(podman image inspect "$REPO@$PUBLISHED_DIGEST" --format '{{.Id}}')
if [ "$PULLED_ID" != "$LOCAL_ID" ]; then
  echo "REFUSING: the published image is not the one built here." >&2
  echo "  local config digest:     $LOCAL_ID" >&2
  echo "  published config digest: $PULLED_ID" >&2
  echo "Do NOT register either identity until this is understood." >&2
  exit 1
fi

echo "published and verified: $REPO@$PUBLISHED_DIGEST"
echo "  pulled back with the identical config digest $PULLED_ID"
echo
echo "Register these in e2e/podman-runner.mjs, review the diff, and commit:"
echo "  export const AUTHORIZED_IMAGE_REPO   = '$REPO';"
echo "  export const AUTHORIZED_IMAGE_DIGEST = '$PUBLISHED_DIGEST';"
echo "  export const AUTHORIZED_IMAGE_ID     = '$LOCAL_ID';"
echo
echo "Other machines then provision with, and nothing else:"
echo "  podman pull $REPO@$PUBLISHED_DIGEST"
