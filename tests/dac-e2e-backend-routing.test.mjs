// Routing between isolation backends inside independent validation. A browser command must reach the browser
// backend and ONLY it; with no browser backend available the command must be BLOCKED, never rerouted to the
// default isolator; and the recorded `limits` must describe the isolators that actually ran, never a blanket
// claim. Everything here is simulated: no container is started.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as H from './support/run-harness.mjs';
import { makeProject, persist, projectDoc, task, impl, runs, validationSim, implRunner, SCAFFOLD, ok } from './support/run-harness.mjs';
import { runIndependentValidation, routeBackend, limitsOf, BROWSER_E2E_COMMAND } from '../adapters/shared/sdd-run/validation.mjs';
import { inspectValidationBinding, buildEvidenceMatrix } from '../adapters/shared/sdd-run/criteria-evidence.mjs';

after(() => { rmSync(H.scratch, { recursive: true, force: true }); });

const E2E = `${BROWSER_E2E_COMMAND} --app dist --spec tests/e2e/journeys.json`;

async function ready(validation_commands) {
  const root = makeProject({ persistDocs: false });
  persist(root, { project: projectDoc({ tasks: [task({ validation_commands })] }) });
  const r = await impl(root, { runner: implRunner(SCAFFOLD, ok()) });
  assert.equal(r.code, 0, r.out);
  const [run] = runs(root, r.st);
  return run;
}
const validate = (run, v, browser) => {
  const authz = JSON.parse(readFileSync(join(run.dir, 'authorization.json'), 'utf8'));
  return runIndependentValidation({ root: '/unused', run: run.run, contract: { validation_commands: authz.validation_commands },
    audit: run.audit, runDir: run.dir, runner: v, browser, clock: Date.now, checkBinding: () => [] });
};
const record = (run) => JSON.parse(readFileSync(join(run.dir, 'validation', 'attempt-1', 'record.json'), 'utf8'));

test('routeBackend sends only the browser command to the browser backend', () => {
  const a = { id: 'default' }, b = { id: 'browser' };
  assert.deepEqual(routeBackend(['npm', 'test'], a, b), { runner: a, backend: 'default' });
  assert.deepEqual(routeBackend(['npm', 'test'], a, null), { runner: a, backend: 'default' });
  assert.deepEqual(routeBackend([BROWSER_E2E_COMMAND, '--app', 'dist'], a, b), { runner: b, backend: 'browser' });
  // Fail closed: never silently handed to the isolator that cannot host it.
  assert.throws(() => routeBackend([BROWSER_E2E_COMMAND], a, null), /BLOCKED \(the command is never run under a different isolator\)/);
});

test('the recorded limits describe the isolators that actually ran', () => {
  const d = limitsOf(new Set(['default'])), b = limitsOf(new Set(['browser'])), both = limitsOf(new Set(['default', 'browser']));
  assert.match(d, /macOS sandbox-exec/);
  assert.doesNotMatch(d, /READ-ONLY|OCI container/);
  // The claim that must not survive a browser command: it would misdescribe the isolation under which the
  // evidence was produced.
  assert.doesNotMatch(b, /sandbox-exec/);
  assert.match(b, /no network interfaces/);
  assert.match(b, /mounted READ-ONLY/);
  assert.match(b, /content address equals the authorized one/);
  assert.match(both, /macOS sandbox-exec/);
  assert.match(both, /mounted READ-ONLY/);
  for (const t of [d, b, both]) assert.match(t, /No control here proves what a command did not do/);
});

test('a browser command reaches the browser backend only, and the record says so', async () => {
  const run = await ready([E2E]);
  const def = validationSim(() => ({}), { id: 'sim-default' });
  const br = validationSim(() => ({ isolation_verified: { image_id: 'f'.repeat(64), workspace_mount: 'ro' },
    report: { overall: 'PASS', totals: { declared: 2, journeys: 2, passed: 2, failed: 0 },
      journeys: [{ id: 'j-01', criterion: 'ac-user-01', result: 'PASS' }, { id: 'j-02', criterion: 'ac-integral', result: 'PASS' }] } }),
    { id: 'sim-browser' });
  const res = await validate(run, def, br);

  assert.equal(res.ok, true, res.reasons.join('; '));
  assert.equal(br.calls.length, 1, 'the browser backend must run the command');
  assert.equal(def.calls.length, 0, 'the default isolator must not see a browser command');

  const rec = record(run);
  assert.deepEqual(rec.backends.used, ['browser']);
  assert.equal(rec.backends.browser.id, 'sim-browser');
  assert.equal(rec.backends.default.id, 'sim-default');
  assert.deepEqual(rec.commands[0].runner, { id: 'sim-browser', backend: 'browser' });
  // The backend's self-reported isolation evidence and the per-criterion outcomes are preserved.
  assert.equal(rec.commands[0].isolation_verified.workspace_mount, 'ro');
  assert.deepEqual(rec.commands[0].journeys.map((j) => [j.id, j.criterion, j.result]),
    [['j-01', 'ac-user-01', 'PASS'], ['j-02', 'ac-integral', 'PASS']]);
  assert.match(rec.limits, /mounted READ-ONLY/);
  assert.doesNotMatch(rec.limits, /macOS sandbox-exec/);
  // The reviewer's bounded summary must carry who ran what, not just the outputs.
  const s = res.summary; // canonicalize() returns a key-sorted object, not a string
  assert.deepEqual(s.commands[0].runner, { id: 'sim-browser', backend: 'browser' });
  assert.equal(s.commands[0].journeys_overall, 'PASS');
});

test('a browser command with no browser backend is BLOCKED and nothing is executed', async () => {
  const run = await ready([E2E]);
  const def = validationSim(() => ({}), { id: 'sim-default' });
  const res = await validate(run, def, null);
  assert.equal(res.ok, false);
  assert.equal(def.calls.length, 0, 'it must never fall back to the default isolator');
  assert.match(res.reasons.join('; '), /requires the browser E2E isolation backend/);
  const rec = record(run);
  assert.equal(rec.overall, 'BLOCKED');
  assert.deepEqual(rec.backends.used, []);
  assert.equal(rec.backends.browser, null);
});

test('a task with no browser command is unaffected and claims no container limits', async () => {
  const run = await ready(['npm test']);
  const def = validationSim(() => ({}), { id: 'sim-default' });
  const br = validationSim(() => ({}), { id: 'sim-browser' });
  const res = await validate(run, def, br);
  assert.equal(res.ok, true, res.reasons.join('; '));
  assert.equal(def.calls.length, 1);
  assert.equal(br.calls.length, 0, 'the browser backend must not be used when no command needs it');
  const rec = record(run);
  assert.deepEqual(rec.backends.used, ['default']);
  assert.deepEqual(rec.commands[0].runner, { id: 'sim-default', backend: 'default' });
  assert.doesNotMatch(rec.limits, /READ-ONLY|OCI container/);
});

test('per-journey outcomes reach the reviewer bound to their criterion, and only from verified commands', async () => {
  const journeys = [{ id: 'j-01', criterion: 'ac-user-01', result: 'PASS' },
                    { id: 'j-04', criterion: 'ac-integral', result: 'PASS' }];
  const run = await ready([E2E]);
  const br = validationSim(() => ({ report: { overall: 'PASS', totals: { declared: 2, journeys: 2, passed: 2, failed: 0 }, journeys } }), { id: 'sim-browser' });
  const res = await validate(run, validationSim(() => ({}), { id: 'sim-default' }), br);
  assert.equal(res.ok, true, res.reasons.join('; '));

  const vb = inspectValidationBinding({ recordFile: res.recordFile, recordSha256: res.recordSha, run: run.run, audit: run.audit, contract: { validation_commands: [E2E] } });
  assert.equal(vb.status, 'verified-bound');
  assert.deepEqual(Object.keys(vb.journeys_by_criterion).sort(), ['ac-integral', 'ac-user-01']);
  assert.deepEqual(vb.journeys_by_criterion['ac-user-01'],
    [{ command_index: 1, runner: 'sim-browser', backend: 'browser', journey: 'j-01', result: 'PASS' }]);
  // It must not disturb the existing status vocabulary.
  assert.ok(!('journeys_by_criterion' in vb.items), 'it must stay outside items, where statuses are computed');

  // The matrix exposes it as evidence for the reviewer, explicitly NOT as an upgrade.
  const rows = buildEvidenceMatrix({ contract: { acceptance_criteria: ['ac-user-01: the user adds two numbers'], validation_commands: [E2E] },
    run: run.run, audit: run.audit, metadata: { status: 'absent' }, packageJson: { status: 'match', source: 's' }, validationBinding: vb, profile: {} });
  const r0 = rows.find((r) => r.criterion === 'ac-user-01');
  assert.equal(r0.browser_journeys.length, 1);
  assert.match(r0.browser_journeys_rule, /never an automatic upgrade/);
  assert.ok(r0.browser_journeys_not_evidenced.includes('physical devices'));
});

test('journeys from a command whose own evidence did not verify are not exposed as evidence', async () => {
  const run = await ready([E2E]);
  // The command reports journeys but exits non-zero: its journeys must not surface as criterion evidence.
  const br = validationSim(() => ({ status: 1, report: { overall: 'FAIL', totals: { declared: 1, journeys: 1, passed: 0, failed: 1 },
    journeys: [{ id: 'j-01', criterion: 'ac-user-01', result: 'FAIL', detail: 'display reads 4, expected 5' }] } }), { id: 'sim-browser' });
  const res = await validate(run, validationSim(() => ({}), { id: 'sim-default' }), br);
  assert.equal(res.ok, false);

  const vb = inspectValidationBinding({ recordFile: res.recordFile, recordSha256: res.recordSha, run: run.run, audit: run.audit, contract: { validation_commands: [E2E] } });
  assert.deepEqual(vb.journeys_by_criterion, {}, 'a command that did not verify evidences nothing');
  // The failure detail is still preserved in the record itself; it is simply not promoted to criterion evidence.
  const rec = record(run);
  assert.equal(rec.commands[0].journeys[0].result, 'FAIL');
  assert.match(rec.commands[0].journeys[0].detail, /display reads 4/);
});

// A validation command that consumes a spec file is useless unless the implementer is told what the file
// must contain. The schema must travel in the PROMPT, so it is covered by prompt_sha256 and therefore by
// the authorization the human approved, rather than reaching the implementer through a side channel.
async function promptFor(validation_commands) {
  const root = makeProject({ persistDocs: false });
  persist(root, { project: projectDoc({ tasks: [task({ validation_commands })] }) });
  const runner = implRunner(SCAFFOLD, ok());
  const r = await impl(root, { runner });
  assert.equal(r.code, 0, r.out);
  return runner.calls[0].prompt;
}

test('a task with a browser command is told the published spec contract, in the prompt', async () => {
  const prompt = await promptFor([E2E]);
  assert.match(prompt, /Browser E2E journeys spec — REQUIRED/);
  // The exact file it must create, taken from the authorized command itself.
  assert.match(prompt, /reads `tests\/e2e\/journeys\.json`/);
  assert.match(prompt, /You MUST create that file/);
  // The contract itself, not a summary of it.
  assert.match(prompt, /"\$id": "dac-browser-e2e-journeys\/1"/);
  for (const key of ['schema', 'display_css', 'journeys', 'criterion']) assert.ok(prompt.includes(key), `prompt must carry ${key}`);
  assert.match(prompt, /"x-op-params"/);
  assert.match(prompt, /expect_no_hscroll/);
  // The rule that makes the evidence usable at all.
  assert.match(prompt, /A journey bound to\n?nothing evidences nothing/);
  assert.match(prompt, /a criterion with no journey stays/);
});

test('a task without a browser command gets no such section', async () => {
  const prompt = await promptFor(['npm test']);
  assert.doesNotMatch(prompt, /Browser E2E journeys spec/);
  assert.doesNotMatch(prompt, /dac-browser-e2e-journeys/);
  assert.doesNotMatch(prompt, /x-op-params/);
});
