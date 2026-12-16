#!/bin/bash
# Builds the DAC browser E2E runner image from the pinned Containerfile and records its identity.
#
# This is the ONLY step that uses the network, and it is deliberate and separate from validation:
# `dac review` never builds, never pulls and never installs — it only runs an image whose digest
# the authorized policy already names. Run this by hand, review the recorded digest, then register
# that digest as the authorized runner image.
#
# Usage: build.sh [tag]        (default tag: localhost/dac-e2e-runner:pinned)
set -euo pipefail

TAG="${1:-localhost/dac-e2e-runner:pinned}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$HERE/image-identity.json"

command -v podman >/dev/null || { echo "podman is not installed" >&2; exit 1; }
podman machine list --format '{{.Running}}' | grep -q true \
  || { echo "no podman machine is running (podman machine start <name>)" >&2; exit 1; }

echo "building $TAG from $HERE/Containerfile"
podman build --platform linux/arm64 --pull=newer -t "$TAG" -f "$HERE/Containerfile" "$HERE"

ID=$(podman image inspect "$TAG" --format '{{.Id}}')
DIGEST=$(podman image inspect "$TAG" --format '{{.Digest}}')
ARCH=$(podman image inspect "$TAG" --format '{{.Architecture}}/{{.Os}}')
SIZE=$(podman image inspect "$TAG" --format '{{.Size}}')

# Versions reported by the image itself, not by the Containerfile's claims.
VERS=$(podman run --rm --network none "$TAG" --help >/dev/null 2>&1; \
       podman run --rm --network none --entrypoint sh "$TAG" -c \
         'chromium --version; chromedriver --version; python3 --version' 2>/dev/null)

python3 - "$OUT" "$TAG" "$ID" "$DIGEST" "$ARCH" "$SIZE" "$VERS" <<'PY'
import hashlib, json, sys, os, datetime
out, tag, iid, digest, arch, size, vers = sys.argv[1:8]
here = os.path.dirname(out)
cf = open(os.path.join(here, 'Containerfile'), 'rb').read()
rn = open(os.path.join(here, 'runner.py'), 'rb').read()
sc = open(os.path.join(here, 'journeys.schema.json'), 'rb').read()
doc = {
  'kind': 'dac-e2e-image-identity', 'schema': 1,
  'built_at_utc': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
  'tag': tag, 'image_id': iid, 'digest': digest, 'platform': arch, 'size_bytes': int(size),
  'sources': {'Containerfile_sha256': hashlib.sha256(cf).hexdigest(),
              'runner.py_sha256': hashlib.sha256(rn).hexdigest(),
              'journeys.schema.json_sha256': hashlib.sha256(sc).hexdigest()},
  'reported_versions': [l for l in vers.splitlines() if l.strip()],
  'note': ('Register image_id as the authorized runner image. The build is the only networked '
           'step; validation runs offline against this identity.'),
}
open(out, 'w').write(json.dumps(doc, indent=2, sort_keys=True) + '\n')
print(json.dumps({k: doc[k] for k in ('tag','image_id','platform','size_bytes')}, indent=2))
print(f'identity written to {out}')
PY
