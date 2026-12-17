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

# The tag carries the digest so a human can find this artifact, but the tag is NOT the identity: the gate
# authorizes the digest, so repointing the tag later cannot redirect it.
SHORT="${LOCAL_DIGEST#sha256:}"; SHORT="${SHORT:0:12}"
PUSH_TAG="$REPO:pinned-$SHORT"
echo "pushing to:    $PUSH_TAG"
echo

# --format oci keeps the manifest exactly as built. Letting podman convert it to docker v2s2 would change
# the manifest bytes and therefore the digest, silently invalidating the identity this gate authorizes.
podman push --format oci "$TAG" "$PUSH_TAG" 2>&1 | tail -5 \
  || { echo; echo "push failed. Are you logged in?  podman login ${REPO%%/*}" >&2; exit 1; }

echo
echo "verifying by pulling back the digest this gate would authorize..."
# This is the whole verification, and podman does it, not this script: asking the registry for
# repo@LOCAL_DIGEST makes it return those exact manifest bytes or fail. Hashing `manifest inspect` output
# here would prove nothing, because its formatting need not match the manifest that was stored.
if ! podman pull --quiet "$REPO@$LOCAL_DIGEST" >/dev/null 2>&1; then
  echo "REFUSING: the registry returned a different manifest digest." >&2
  echo "  pushed:    $LOCAL_DIGEST" >&2
  echo "  the registry does not serve that digest, so it stored different manifest bytes" >&2
  echo "  (usually a format conversion, or a proxy rewriting the manifest)." >&2
  echo "Do NOT register either digest until this is understood." >&2
  exit 1
fi

PULLED_ID=$(podman image inspect "$REPO@$LOCAL_DIGEST" --format '{{.Id}}')
if [ "$PULLED_ID" != "$LOCAL_ID" ]; then
  echo "REFUSING: the registry returned a different manifest digest." >&2
  echo "  the digest resolves, but its config digest is $PULLED_ID, not $LOCAL_ID" >&2
  echo "Do NOT register either digest until this is understood." >&2
  exit 1
fi

echo "published and verified: $REPO@$LOCAL_DIGEST"
echo "  pulled back with the identical config digest $PULLED_ID"
echo
echo "Register these in e2e/podman-runner.mjs, review the diff, and commit:"
echo "  export const AUTHORIZED_IMAGE_REPO   = '$REPO';"
echo "  export const AUTHORIZED_IMAGE_DIGEST = '$LOCAL_DIGEST';"
echo "  export const AUTHORIZED_IMAGE_ID     = '$LOCAL_ID';"
echo
echo "Other machines then provision with, and nothing else:"
echo "  podman pull $REPO@$LOCAL_DIGEST"
