// The browser E2E validation backend must fail closed. These tests are hermetic: `spawn` is injected, so
// they assert the runner's CONTRACT (identity, argv allowlist, image identity, isolation flags, report
// handling) without needing podman or the image. The end-to-end behaviour of the image itself is proven
// separately by running it; it is not asserted here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { browserRunner, parseE2eArgv, ISOLATION_FLAGS, AUTHORIZED_IMAGE_ID, AUTHORIZED_IMAGE_REF } from '../adapters/shared/sdd-run/e2e/podman-runner.mjs';
import { assertSafeValidationProfile } from '../adapters/shared/sdd-run/validation.mjs';

const OK_ARGV = ['dac-e2e', '--app', 'dist', '--spec', 'tests/e2e/journeys.json'];
const REPORT = { overall: 'PASS', totals: { declared: 1, journeys: 1, passed: 1, failed: 0 }, journeys: [] };

// Answers `image inspect` with the authorized id and `run` with a passing report, recording every argv.
function fakeSpawn({ id = AUTHORIZED_IMAGE_ID, runStatus = 0, stdout = JSON.stringify(REPORT), inspectStatus = 0 } = {}) {
  const calls = [];
  const spawn = (bin, argv) => {
    calls.push({ bin, argv });
    if (argv[0] === 'image') return { status: inspectStatus, stdout: `sha256:${id}\n`, stderr: '' };
    return { status: runStatus, stdout, stderr: '' };
  };
  spawn.calls = calls;
  return spawn;
}
const mk = (over = {}) => browserRunner({ spawn: fakeSpawn(over.fake ?? {}), podmanAvailable: () => true, platform: 'darwin', ...over.opts });

test('its profile is a valid, independent validation identity', () => {
  const r = mk();
  const p = assertSafeValidationProfile(r, 'codex-exec-implement', 'codex-exec-review');
  assert.equal(p.id, 'dac-browser-e2e-validation');
  assert.equal(p.role, 'validate');
  assert.equal(p.shell, false);
  assert.equal(p.bypass, false);
  // It must never be accepted as the validator when it is also the implementer or the reviewer.
  assert.throws(() => assertSafeValidationProfile(r, r.id), /different identity/);
});

test('the profile states the limits of what it evidences', () => {
  const p = mk().describe();
  assert.match(p.covers, /NOT native mobile\/desktop/);
  assert.match(p.evidences_only, /Physical devices/);
  assert.match(p.isolation.no_fallback, /never direct-spawned/);
});

test('argv outside the closed allowlist is refused', () => {
  for (const [argv, re] of [
    [['npm', 'test'], /only runs "dac-e2e"/],
    [['dac-e2e', '--app', 'dist', '--spec', 's.json', '--privileged', 'x'], /unauthorized flag/],
    [['dac-e2e', '--app', '../../etc', '--spec', 's.json'], /escape the workspace/],
    [['dac-e2e', '--app', 'a/../../b', '--spec', 's.json'], /escape the workspace/],
    [['dac-e2e', '--app', '/etc', '--spec', 's.json'], /not absolute/],
    [['dac-e2e', '--app', '--spec', '--spec', 's.json'], /look like a flag/],
    [['dac-e2e', '--app', '', '--spec', 's.json'], /non-empty/],
    [['dac-e2e', '--app', 'dist'], /missing required flag: --spec/],
    [['dac-e2e', '--app', 'dist', '--app', 'other', '--spec', 's.json'], /repeated flag/],
  ]) assert.throws(() => parseE2eArgv(argv), re, `should refuse ${JSON.stringify(argv)}`);
  assert.deepEqual(parseE2eArgv(OK_ARGV), { app: 'dist', spec: 'tests/e2e/journeys.json' });
});

test('an image that is not the authorized one is refused', () => {
  assert.throws(() => mk({ fake: { id: '0'.repeat(64) } }).run({ argv: OK_ARGV, cwd: process.cwd() }),
    /image identity mismatch/);
});

test('a missing image is refused rather than built or substituted', () => {
  assert.throws(() => mk({ fake: { inspectStatus: 1 } }).run({ argv: OK_ARGV, cwd: process.cwd() }),
    /is not present/);
});

test('a missing podman or an unsupported platform BLOCKS, it does not direct-spawn', () => {
  assert.throws(() => mk({ opts: { podmanAvailable: () => false } }).run({ argv: OK_ARGV, cwd: process.cwd() }),
    /missing or unusable: validation is BLOCKED/);
  assert.throws(() => mk({ opts: { platform: 'linux' } }).run({ argv: OK_ARGV, cwd: process.cwd() }),
    /BLOCKED \(never run without isolation\)/);
});

test('the podman argv it builds carries the isolation flags and no escape hatch', () => {
  const spawn = fakeSpawn();
  const r = browserRunner({ spawn, podmanAvailable: () => true, platform: 'darwin' });
  const out = r.run({ argv: OK_ARGV, cwd: process.cwd() });
  const run = spawn.calls.find((c) => c.argv[0] === 'run');
  const line = run.argv.join(' ');

  for (const f of ISOLATION_FLAGS) assert.ok(run.argv.includes(f), `missing isolation flag ${f}`);
  assert.match(line, /--network none/);
  assert.match(line, /--read-only/);
  assert.match(line, /:\/workspace:ro/);
  assert.ok(run.argv.includes(AUTHORIZED_IMAGE_REF));
  // The two things that must never appear, however convenient they look.
  assert.doesNotMatch(line, /--no-sandbox/);
  assert.doesNotMatch(line, /--privileged|--cap-add|:\/workspace:rw|--network host/);
  // Paths are rewritten under the mount; the caller's strings never reach podman as-is.
  assert.ok(run.argv.includes('/workspace/dist'));
  assert.ok(run.argv.includes('/workspace/tests/e2e/journeys.json'));
  assert.deepEqual(out.isolation_verified.workspace_mount, 'ro');
  assert.equal(out.isolation_verified.image_id, AUTHORIZED_IMAGE_ID);
});

test('the parsed report never overrides the exit status', () => {
  // A report claiming PASS while the process failed must still surface the failure: validation.mjs decides
  // from `status`, and `report` is additive evidence only.
  const bad = mk({ fake: { runStatus: 1, stdout: JSON.stringify({ ...REPORT, overall: 'PASS' }) } })
    .run({ argv: OK_ARGV, cwd: process.cwd() });
  assert.equal(bad.status, 1);
  assert.equal(bad.report.overall, 'PASS');
  assert.equal(bad.report_error, null);
});

test('unparseable output is recorded, not guessed at', () => {
  const out = mk({ fake: { stdout: 'Traceback (most recent call last):' } }).run({ argv: OK_ARGV, cwd: process.cwd() });
  assert.equal(out.report, null);
  assert.match(out.report_error, /not parseable JSON/);
});

// The image's own guarantees live in non-JS files, so they are asserted here rather than in the JavaScript
// tripwire that scans sdd-run's .mjs sources. These are the properties that let the gate trust the digest.
test('the image definition stays reproducible and installs nothing from the network at run time', () => {
  const dir = new URL('../adapters/shared/sdd-run/e2e/', import.meta.url);
  const containerfile = readFileSync(new URL('Containerfile', dir), 'utf8');
  const runner = readFileSync(new URL('runner.py', dir), 'utf8');
  const build = readFileSync(new URL('build.sh', dir), 'utf8');
  // Comments in these files legitimately NAME what is forbidden, to explain why it is absent. The content
  // assertions below therefore run against directives only; the comments are documentation, not behaviour.
  // Python docstrings are documentation too, and runner.py's states the sandbox rule in backticks.
  const code = (src) => src.replace(/"""[\s\S]*?"""/g, '').replace(/^\s*(#|\/\/)[^\n]*$/gm, '');

  // Pinned on every axis: base by digest, apt by snapshot timestamp, packages by exact version.
  assert.match(containerfile, /^FROM \S+@sha256:[0-9a-f]{64}$/m, 'the base must be pinned by digest');
  assert.match(containerfile, /snapshot\.debian\.org\/archive\/debian(-security)?\/\$\{SNAPSHOT\}/, 'apt must read from a pinned snapshot');
  for (const pkg of ['chromium', 'chromium-driver', 'python3', 'ca-certificates'])
    assert.match(containerfile, new RegExp(`"${pkg}=\\\$\\{[A-Z0-9_]+\\}"`), `${pkg} must be pinned to an exact version`);
  assert.match(containerfile, /^USER 65534:65534$/m, 'the image must not run as root');

  // The supply-chain rules the previous, cached image broke: nothing fetched by a pipe into a shell, and no
  // layer produced by committing a mutated container instead of by this file.
  assert.doesNotMatch(code(containerfile) + code(build), /curl[^\n]*\|\s*(ba)?sh|wget[^\n]*\|\s*(ba)?sh/, 'no piped network installer');
  assert.doesNotMatch(code(build), /podman\s+commit/, 'layers must come from the Containerfile, never from `podman commit`');
  assert.doesNotMatch(code(containerfile), /\b(curl|wget|unzip|default-jre|openjdk)\b/, 'no network-fetch tooling or JVM belongs in the image');

  // The single rule that must survive every future edit of these files. The flag is matched only in the
  // form that PASSES it (a quoted argv element or a shell word), never as prose: these files deliberately
  // mention it to record that it is absent, and runner.py reports "no --no-sandbox" as its own evidence.
  const PASSES_FLAG = /(['"`]--no-sandbox['"`]|(^|\s)--no-sandbox(\s|$))/m;
  for (const [name, src] of [['Containerfile', containerfile], ['runner.py', runner], ['build.sh', build]])
    assert.doesNotMatch(code(src), PASSES_FLAG, `${name} must never disable the browser sandbox`);
  // Guard the guard: the pattern must actually catch the thing it is meant to catch.
  assert.match("args: ['--headless=new', '--no-sandbox']", PASSES_FLAG);
  assert.match('chromium --no-sandbox --dump-dom', PASSES_FLAG);
  assert.doesNotMatch('chromium namespace sandbox (no --no-sandbox)', PASSES_FLAG);
  assert.match(runner, /--headless=new/, 'the runner drives a real headless browser');
});

test('the published spec contract ships in the image and cannot drift from what the runner executes', () => {
  const dir = new URL('../adapters/shared/sdd-run/e2e/', import.meta.url);
  const containerfile = readFileSync(new URL('Containerfile', dir), 'utf8');
  const runner = readFileSync(new URL('runner.py', dir), 'utf8');
  const schema = JSON.parse(readFileSync(new URL('journeys.schema.json', dir), 'utf8'));

  // Without this COPY the image has no contract to enforce and the runner refuses to run at all.
  assert.match(containerfile, /^COPY journeys\.schema\.json \/opt\/dac\/journeys\.schema\.json$/m);
  assert.match(runner, /SCHEMA_PATH = '\/opt\/dac\/journeys\.schema\.json'/);

  assert.deepEqual(schema.required, ['schema', 'display_css', 'journeys']);
  assert.equal(schema.properties.schema.const, 1);
  assert.equal(schema.properties.journeys.items.required.includes('criterion'), true,
    'a journey must name the criterion it evidences, or the result binds to nothing');

  // validate_spec reads the op set from the schema, but step() dispatches on hardcoded names. An op declared
  // and not implemented would pass validation and then abort mid-journey, so the two sets must match exactly.
  const declared = Object.keys(schema['x-op-params']).sort();
  const dispatched = [...runner.matchAll(/op == '([a-z_]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual(dispatched, declared, 'schema ops and runner.step() ops must be the same set');
  // Every op must also be documented, since this file is what the implementer is shown.
  assert.deepEqual(Object.keys(schema['x-op-docs']).sort(), declared);
});

test('a refusal is reported in the same structured shape as a run, never as a bare usage error', () => {
  const runner = readFileSync(new URL('../adapters/shared/sdd-run/e2e/runner.py', import.meta.url), 'utf8');
  // The gate recorded "stdout is not parseable JSON" when the runner exited with a plain usage message, which
  // left the reviewer nothing to read. Every exit path now goes through report().
  assert.doesNotMatch(runner, /raise SystemExit/);
  assert.match(runner, /def report\(out, code=1, message=None, problems=None\)/);
  // Starting the server and driver must be inside the try, or a missing chromedriver escapes as a traceback.
  const main = runner.slice(runner.indexOf('def main('));
  assert.ok(main.indexOf('try:') < main.indexOf('subprocess.Popen'), 'the driver launch must be inside the try');
});
