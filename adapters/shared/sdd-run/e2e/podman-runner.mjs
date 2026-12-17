// Browser E2E validation runner: a SECOND isolation backend for `dac review`'s independent validation,
// alongside validationRunner (macOS sandbox-exec). It satisfies the same injectable-runner contract
// ({ id, role, describe, run }) so validation.mjs drives it exactly like the existing one, and so
// assertSafeValidationProfile rejects it on the same grounds.
//
// Why a second backend and not an "external evidence" import path: validation.mjs already materializes a
// disposable workspace whose Git tree id is PROVEN equal to audit.result_tree. Running the browser command
// in that same workspace makes build identity correct BY CONSTRUCTION — there is nothing to sign, replay or
// trust. Authorizing `npm run build` before the browser command puts dist/ inside the proven workspace.
//
// What this backend adds over sandbox-exec, measured on this host, not assumed:
//   reads        sandbox-exec leaves reads UNRESTRICTED; here only the declared mounts exist
//   privileges   CapEff 0 / CapPrm 0, uid 65534, no-new-privileges, every capability dropped
//   seccomp      an active filter (Seccomp: 2); sandbox-exec applies none
//   network      no interfaces at all, so DNS cannot resolve; not a policy that denies syscalls
//   kernel       an applehv VM boundary between the command and the host kernel
// It also runs the browser WITH ITS OWN SANDBOX ACTIVE. --no-sandbox is never passed and must never be
// added: Chromium's namespace sandbox works here, which is precisely what failed nested under Seatbelt.
//
// The workspace is mounted READ-ONLY. The browser command cannot modify the tree it is judged on, so its
// post-command byproduct diff is provably empty. Anything that must WRITE (the build) stays on the
// sandbox-exec runner, which validation.mjs already records per command.
//
// Fail closed, with no fallback path: missing podman, a machine that is not running, an image whose id is
// not the authorized one, or an argv outside the closed allowlist all THROW. There is no direct-spawn
// branch and no "best effort" degraded mode, by the same rule validationRunner applies to non-darwin.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { RunError, sha256 } from '../git.mjs';

// The identity the gate verifies: the MANIFEST DIGEST of the authorized image, plus the repository that
// holds it. podman is always given `repo@digest`, never `repo:tag`, so the reference itself is
// content-addressed and a tag cannot be repointed at another image behind the gate's back.
//
// Why the digest and not only the local image id: pinning the base by digest, the apt sources to a
// snapshot.debian.org timestamp and every package to an exact version makes the image's CONTENTS
// deterministic, but NOT its bytes. Measured on one machine, same Containerfile, same podman: a
// `--no-cache` rebuild produced a different image id (51bc858ee141 -> dcd4806aef9d) and different layer
// diff_ids, differing by 4 bytes in total size; only the digest-pinned base layer reproduced exactly.
// So an image id identifies ONE BUILD, not a recipe, and authorizing a build means nobody else - not
// another machine, and not even this one after `podman system prune` - can ever reproduce the authorized
// identity. Authorizing the ARTIFACT fixes that: one machine builds and publishes, every other machine
// pulls `repo@digest`, and podman verifies the bytes against that digest on the way in.
//
// The image id stays verified as well, and that is not a second authorization path: an image id IS the
// digest of the config blob named by the manifest, so one manifest digest implies one id. Checking both
// only proves podman resolved the reference to the artifact we asked for.
//
// The digest below is the one the REGISTRY stored, as the push itself reported it - NOT what
// `podman image inspect` reports for a locally built image. Those two differ, and it is not a bug: a local
// build's manifest references uncompressed layer diff_ids, while the push stores gzip-compressed blobs, so
// the published manifest is different bytes with a different digest (measured: the local
// sha256:be2caf1640ca was never served, the registry answered `manifest unknown`). So e2e/publish.sh
// authorizes what the registry reports, then pulls it back and checks that its CONFIG digest equals the
// locally built one - the config digest is what the push preserves, and it is what proves the published
// artifact is the image built here.
//
// Refreshing the image is a deliberate, reviewable change to THESE constants, and it must go through
// e2e/publish.sh, which refuses to suggest an identity it could not pull back and match.
export const AUTHORIZED_IMAGE_REPO = 'ghcr.io/leonardovalderas/dac-e2e-runner';
export const AUTHORIZED_IMAGE_DIGEST = 'sha256:aa9000b02734a1459dca21100a8dc87317e3bdc3fc41a8fccfcb27bc50c684c5';
export const AUTHORIZED_IMAGE_ID = '51bc858ee141bb570b3872d7f359246cffc7be2135012482ce57dfae5cd65e05';
export const AUTHORIZED_IMAGE_REF = `${AUTHORIZED_IMAGE_REPO}@${AUTHORIZED_IMAGE_DIGEST}`;

// The only command word this backend accepts, and the only flags it accepts after it. argv is NEVER passed
// through to podman: it is re-built here from validated parts, so a contract cannot reach podman's own flags.
export const E2E_COMMAND = 'dac-e2e';
const FLAGS = new Set(['--app', '--spec']);

// NOT in this list, deliberately: `--cap-drop ALL`. It looks like the strongest flag available and it is
// the wrong one. Chromium builds its layer-1 sandbox by entering its own user namespace and chroot-ing the
// zygote into an empty directory, which needs CAP_SYS_CHROOT in the BOUNDING set; emptying the bounding set
// makes that chroot fail and Chromium abort (measured: `Check failed: sys_chroot("/proc/self/fdinfo/") == 0`,
// zygote_host_impl_linux.cc:251). So --cap-drop ALL does not harden the run, it DISABLES the browser's own
// sandbox — and the usual next move, adding --no-sandbox, is exactly what must never happen here.
// Without it the run already has NO effective privilege on the host: measured CapEff 0, CapPrm 0,
// NoNewPrivs 1, with an active seccomp filter. Capabilities remain only in the bounding set, reachable
// solely inside the unprivileged user namespace Chromium creates for its own sandbox.
export const ISOLATION_FLAGS = Object.freeze([
  '--rm', '--network', 'none', '--user', '65534:65534',
  '--security-opt', 'no-new-privileges', '--read-only',
  '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
]);
export const ISOLATION_FLAGS_SHA256 = sha256(ISOLATION_FLAGS.join(' '));

// A workspace-relative path: never absolute, never escaping, never a flag, never empty.
function relPathArg(value, what) {
  if (typeof value !== 'string' || value === '') throw new RunError('E2E_ARGV', `${what} must be a non-empty workspace-relative path`);
  if (value.startsWith('-')) throw new RunError('E2E_ARGV', `${what} must not look like a flag: ${value}`);
  if (value.startsWith('/')) throw new RunError('E2E_ARGV', `${what} must be workspace-relative, not absolute: ${value}`);
  if (value.split('/').includes('..')) throw new RunError('E2E_ARGV', `${what} must not escape the workspace: ${value}`);
  return value;
}

export function parseE2eArgv(argv) {
  if (!Array.isArray(argv) || argv[0] !== E2E_COMMAND) throw new RunError('E2E_ARGV', `this backend only runs "${E2E_COMMAND}"; got ${JSON.stringify(argv?.[0] ?? null)}`);
  const out = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!FLAGS.has(flag)) throw new RunError('E2E_ARGV', `unknown or unauthorized flag: ${JSON.stringify(flag)} (allowed: ${[...FLAGS].join(', ')})`);
    if (flag in out) throw new RunError('E2E_ARGV', `repeated flag: ${flag}`);
    out[flag] = relPathArg(argv[i + 1], flag);
  }
  for (const f of FLAGS) if (!(f in out)) throw new RunError('E2E_ARGV', `missing required flag: ${f}`);
  return { app: out['--app'], spec: out['--spec'] };
}

export function browserRunner({
  spawn = spawnSync, timeoutMs = 15 * 60 * 1000, platform = process.platform,
  podman = '/opt/homebrew/bin/podman', podmanAvailable = () => existsSync(podman),
  imageRef = AUTHORIZED_IMAGE_REF, imageId = AUTHORIZED_IMAGE_ID,
  imageDigest = AUTHORIZED_IMAGE_DIGEST, parentEnv = process.env,
} = {}) {
  const id = 'dac-browser-e2e-validation';

  // Ask podman what it actually has, by content address. The reference is already `repo@digest`, so a tag
  // cannot redirect it; both the manifest digest and the config digest (the image id) are then checked
  // against the authorized ones, because a local store is a mutable place and this gate trusts nothing it
  // has not just verified.
  const resolveImage = () => {
    const r = spawn(podman, ['image', 'inspect', '--format', '{{.Id}} {{.Digest}}', imageRef], { encoding: 'utf8', timeout: 60_000, shell: false });
    if (r.error) throw new RunError('E2E_IMAGE', `cannot inspect ${imageRef}: ${r.error.code ?? 'error'}: ${r.error.message}`);
    if ((r.status ?? 1) !== 0) {
      throw new RunError('E2E_IMAGE', `the authorized image ${imageRef} is not in this machine's podman store, `
        + `so validation is BLOCKED (never run without isolation). Provision it with \`podman pull ${imageRef}\`; `
        + `on the machine that owns the image, build it with e2e/build.sh and publish it with e2e/publish.sh. `
        + `Rebuilding does NOT recreate this identity: the digest names one published artifact, not a recipe. `
        + `${String(r.stderr ?? '').trim()}`);
    }
    const [rawId = '', rawDigest = ''] = String(r.stdout ?? '').trim().split(/\s+/);
    const gotId = rawId.replace(/^sha256:/, '');
    const gotDigest = rawDigest.startsWith('sha256:') ? rawDigest : `sha256:${rawDigest}`;
    if (gotDigest !== imageDigest) throw new RunError('E2E_IMAGE', `image manifest digest mismatch: ${imageRef} resolved to ${gotDigest}, the authorized digest is ${imageDigest}. The gate does not run an unauthorized image.`);
    if (gotId !== imageId) throw new RunError('E2E_IMAGE', `image identity mismatch: ${imageRef} is ${gotId}, the authorized image is ${imageId}. The gate does not run an unauthorized image.`);
    return { image_id: gotId, manifest_digest: gotDigest };
  };

  const describe = () => ({
    id, role: 'validate', kind: 'podman-oci-argv', shell: false, bypass: false,
    isolation: {
      backend: 'podman-oci-container', executable: podman,
      image_ref: imageRef, image_id: imageId, image_manifest_digest: imageDigest,
      image_provenance: 'built from e2e/Containerfile by e2e/build.sh and published by e2e/publish.sh; base pinned by digest, apt pinned to a snapshot.debian.org timestamp and exact package versions; no network install step, no `podman commit`. The authorized identity is the published manifest digest, which is verified on every run: a rebuild from the same Containerfile does NOT reproduce it (measured), so the gate authorizes the artifact rather than the build.',
      flags: ISOLATION_FLAGS, flags_sha256: ISOLATION_FLAGS_SHA256,
      platform_supported: platform === 'darwin',
      no_fallback: 'BLOCKED when podman, the machine or the authorized image is unavailable; commands are never direct-spawned and never run under a different image',
    },
    sandbox: 'OCI container (applehv VM boundary) + Chromium namespace sandbox ACTIVE (--no-sandbox is never passed)',
    network: 'denied (--network none: no interfaces exist, so DNS cannot resolve)',
    filesystem: 'workspace mounted READ-ONLY at /workspace; container rootfs read-only; only /tmp is a size-capped tmpfs; reads outside the declared mounts are impossible',
    privileges: 'uid 65534, no effective privilege on the host (CapEff 0 / CapPrm 0), NoNewPrivs 1, active seccomp filter; capabilities remain in the bounding set ONLY so Chromium can build its own sandbox inside its own user namespace',
    cwd: 'the same disposable validation workspace whose Git tree id is proven equal to audit.result_tree, mounted read-only',
    env: 'nothing from the parent environment is forwarded into the container; HOME is set by the image',
    accepts: `only \`${E2E_COMMAND} --app <workspace-relative> --spec <workspace-relative>\`; argv is re-built from validated parts and is never passed through to podman`,
    covers: 'web targets through the W3C WebDriver protocol. NOT native mobile/desktop (Android, iOS, Kotlin Multiplatform native, Compose canvas rendering): those need a device or emulator and a separate isolation decision, so they belong to a different backend.',
    evidences_only: 'what a headless browser can observe. Physical devices, real assistive technology, real zoom, physical keyboards, HTTPS publication, hosting logs, legal review, rollback rehearsal and maintenance are NOT evidenced here and must stay declared.',
    timeout_ms: timeoutMs,
  });

  return {
    id, role: 'validate', describe,
    run({ argv, cwd }) {
      if (platform !== 'darwin') throw new RunError('E2E_PLATFORM', `no supported browser isolator on platform ${platform}: validation is BLOCKED (never run without isolation)`);
      if (!podmanAvailable()) throw new RunError('E2E_PODMAN', `${podman} is missing or unusable: validation is BLOCKED (never run without isolation)`);
      const { app, spec } = parseE2eArgv(argv);
      const resolved = resolveImage();
      const ws = realpathSync(cwd);

      const full = [
        'run', ...ISOLATION_FLAGS,
        '--volume', `${ws}:/workspace:ro`,
        '--workdir', '/workspace',
        `${imageRef}`,
        '--app', `/workspace/${app}`, '--spec', `/workspace/${spec}`,
      ];
      const r = spawn(podman, full, { encoding: 'utf8', timeout: timeoutMs, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: parentEnv.PATH ?? '/usr/bin:/bin' } });

      // The per-journey report travels on stdout. Parsing it here is additive: validation.mjs keeps recording
      // argv/status/stdout/stderr exactly as it does for the sandbox-exec runner, and never infers a verdict
      // from `report`. A report that does not parse, or whose own overall is not PASS, leaves status to decide.
      let report = null, report_error = null;
      try {
        const parsed = JSON.parse(String(r.stdout ?? ''));
        if (parsed && typeof parsed === 'object') report = parsed;
        else report_error = 'stdout did not contain a JSON object';
      } catch (e) { report_error = `stdout is not parseable JSON: ${e.message}`; }

      return {
        argv, status: r.status ?? null, signal: r.signal ?? null,
        error: r.error ? `${r.error.code ?? 'error'}: ${r.error.message}` : null,
        stdout: r.stdout ?? '', stderr: r.stderr ?? '',
        isolation_verified: { image_id: resolved.image_id, image_manifest_digest: resolved.manifest_digest, flags_sha256: ISOLATION_FLAGS_SHA256, workspace_mount: 'ro' },
        report, report_error,
      };
    },
  };
}
