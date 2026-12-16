#!/usr/bin/env python3
"""DAC browser E2E runner: drives real Chromium over the W3C WebDriver protocol and reports
ONE RESULT PER JOURNEY, each bound to the acceptance criterion it is evidence for.

Invariants this runner relies on and never relaxes:
  * Only the standard library is imported. Nothing is installed or fetched at run time.
  * Network use is loopback only: a local http.server for the build under test and chromedriver
    on 127.0.0.1. The container is expected to run with no network interfaces at all.
  * Chromium keeps its OWN sandbox. `--no-sandbox` is never passed and must never be added:
    the container permits unprivileged user namespaces, so the namespace sandbox works.
  * The directory served is passed in and is never written to; this runner only reads it.
  * Exit status is 0 only when every declared journey passed and no journey was skipped.

Usage: runner.py --app <served-dir> --spec <journeys.json> [--out <result.json>] [--port N]
"""
import json, os, subprocess, sys, time, urllib.error, urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

EK = 'element-6066-11e4-a52e-4f735466cecf'  # W3C element identifier


class Driver:
    def __init__(self, hub): self.hub, self.sid = hub, None

    def _rq(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.hub + path, data=data, method=method,
                                     headers={'Content-Type': 'application/json'})
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read() or b'{}')

    def start(self):
        caps = {'capabilities': {'alwaysMatch': {'browserName': 'chrome', 'goog:chromeOptions': {
            'args': ['--headless=new', '--disable-gpu', '--disable-dev-shm-usage',
                     '--window-size=1280,900']}}}}
        v = self._rq('POST', '/session', caps)['value']
        self.sid = v['sessionId']
        return {'browser': v['capabilities'].get('browserVersion'),
                'driver': v['capabilities'].get('chrome', {}).get('chromedriverVersion'),
                'headless': True, 'sandbox': 'chromium namespace sandbox (no --no-sandbox)'}

    def stop(self):
        if self.sid:
            try: self._rq('DELETE', f'/session/{self.sid}')
            except Exception: pass
            self.sid = None

    def go(self, url): self._rq('POST', f'/session/{self.sid}/url', {'url': url})

    def js(self, script, *args):
        return self._rq('POST', f'/session/{self.sid}/execute/sync',
                        {'script': script, 'args': list(args)})['value']

    def button_named(self, name):
        v = self.js("const n=arguments[0];return [...document.querySelectorAll('button')]"
                    ".find(b=>(b.getAttribute('aria-label')||b.textContent||'').trim()===n)||null;", name)
        if not v: raise AssertionError(f'no button whose accessible name is {name!r}')
        return v[EK]

    def click(self, eid): self._rq('POST', f'/session/{self.sid}/element/{eid}/click', {})

    def text(self, css):
        v = self._rq('POST', f'/session/{self.sid}/element',
                     {'using': 'css selector', 'value': css})['value'][EK]
        return (self._rq('GET', f'/session/{self.sid}/element/{v}/text')['value'] or '').strip()

    def keys(self, s):
        seq = []
        for c in s: seq += [{'type': 'keyDown', 'value': c}, {'type': 'keyUp', 'value': c}]
        self._rq('POST', f'/session/{self.sid}/actions',
                 {'actions': [{'type': 'key', 'id': 'kb', 'actions': seq}]})

    def focused(self):
        # document.activeElement is <body> when nothing is focused; returning its textContent there would dump
        # the whole page, so that case reports a null name instead.
        return self.js("const a=document.activeElement;"
                       "if(!a||a===document.body||a===document.documentElement)"
                       " return {tag: a ? a.tagName : null, name: null};"
                       "return {tag:a.tagName,name:(a.getAttribute('aria-label')||a.textContent||'').trim()};")

    def resize(self, w, h):
        self._rq('POST', f'/session/{self.sid}/window/rect', {'width': w, 'height': h, 'x': 0, 'y': 0})


def step(drv, st, display_css, base):
    op = st['op']
    if op == 'navigate': drv.go(base)
    elif op == 'tap': drv.click(drv.button_named(st['name']))
    elif op == 'keys': drv.keys(st['value'])
    elif op == 'resize': drv.resize(st['width'], st['height']); time.sleep(0.2)
    elif op == 'expect_display':
        got = drv.text(display_css)
        if got != st['value']:
            raise AssertionError(f'display reads {got!r}, expected {st["value"]!r}')
    elif op == 'expect_no_hscroll':
        if not drv.js('return document.documentElement.scrollWidth<=window.innerWidth;'):
            raise AssertionError('content overflows horizontally at this viewport')
    elif op == 'expect_focused':
        f = drv.focused() or {}
        if f.get('name') != st['name']:
            raise AssertionError(f'focus is on {f.get("tag")} named {f.get("name")!r}, expected {st["name"]!r}')
    elif op == 'expect_buttons':
        n = drv.js('return document.querySelectorAll("button").length;')
        if n != st['count']: raise AssertionError(f'{n} buttons present, expected {st["count"]}')
    else:
        raise AssertionError(f'unknown step op {op!r}')


SCHEMA_PATH = '/opt/dac/journeys.schema.json'


def _type_ok(v, t):
    # bool is a subclass of int in Python; a step count of True is not an integer.
    if t == 'integer':
        return isinstance(v, int) and not isinstance(v, bool)
    return isinstance(v, {'string': str, 'array': list, 'object': dict}[t])


def validate_spec(spec, schema):
    """Enforce the PUBLISHED spec contract and return every problem found.

    The rules are read from journeys.schema.json, which ships inside this image and is the same file
    the implementer is shown, so the contract and its enforcement cannot drift apart. Every problem is
    reported at once with its exact location, because a spec is never partially executed.
    """
    if not isinstance(spec, dict):
        return ['the spec must be a JSON object']
    p = []
    props, ops = schema['properties'], schema['x-op-params']
    for k in schema['required']:
        if k not in spec:
            p.append(f'missing required key: {k!r}')
    for k in spec:
        if k not in props:
            p.append(f'unknown key: {k!r} (this spec takes only {", ".join(sorted(props))})')
    want_version = props['schema']['const']
    if 'schema' in spec and spec['schema'] != want_version:
        p.append(f'schema must be {want_version!r}, got {spec["schema"]!r}')
    if 'display_css' in spec and not (isinstance(spec['display_css'], str) and spec['display_css']):
        p.append('display_css must be a non-empty CSS selector for the display element')

    journeys = spec.get('journeys')
    if journeys is None:
        return p
    if not isinstance(journeys, list) or not journeys:
        p.append('journeys must be a non-empty array')
        return p

    jitem = props['journeys']['items']
    seen = set()
    for i, j in enumerate(journeys):
        at = f'journeys[{i}]'
        if not isinstance(j, dict):
            p.append(f'{at}: must be an object')
            continue
        for k in jitem['required']:
            if k not in j:
                p.append(f'{at}: missing required key: {k!r}')
        for k in j:
            if k not in jitem['properties']:
                p.append(f'{at}: unknown key: {k!r}')
        jid = j.get('id')
        if isinstance(jid, str) and jid:
            if jid in seen:
                p.append(f'{at}: duplicate journey id {jid!r}')
            seen.add(jid)
        if not (isinstance(j.get('criterion'), str) and j.get('criterion')):
            p.append(f'{at}: criterion must name the acceptance criterion this journey evidences; a journey bound to nothing evidences nothing')
        steps = j.get('steps')
        if not isinstance(steps, list) or not steps:
            p.append(f'{at}.steps: must be a non-empty array')
            continue
        for n, st in enumerate(steps):
            sat = f'{at}.steps[{n}]'
            if not isinstance(st, dict):
                p.append(f'{sat}: must be an object')
                continue
            op = st.get('op')
            if op not in ops:
                p.append(f'{sat}: unknown op {op!r} (allowed: {", ".join(sorted(ops))})')
                continue
            for k, t in ops[op].items():
                if k not in st:
                    p.append(f'{sat}: op {op!r} requires {k!r} ({t})')
                elif not _type_ok(st[k], t):
                    p.append(f'{sat}: {k!r} must be a {t}')
            for k in st:
                if k != 'op' and k not in ops[op]:
                    p.append(f'{sat}: op {op!r} takes no {k!r}')
    return p


def serve(app, port):
    class H(SimpleHTTPRequestHandler):
        def __init__(self, *a, **k): super().__init__(*a, directory=app, **k)
        def log_message(self, *a): pass
    srv = ThreadingHTTPServer(('127.0.0.1', port), H)
    Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def wait(url, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        try:
            urllib.request.urlopen(url, timeout=2); return True
        except urllib.error.HTTPError:
            return True
        except Exception:
            time.sleep(0.3)
    return False


class SpecError(Exception):
    """A refusal to run: bad arguments or a spec that does not meet the published contract."""

    def __init__(self, message, problems=None):
        super().__init__(message)
        self.problems = problems or []


def parse(argv):
    o = {'--app': None, '--spec': None, '--out': None, '--schema': SCHEMA_PATH,
         '--port': '4173', '--driver-port': '9515'}
    it = iter(argv)
    for a in it:
        if a not in o: raise SpecError(f'unknown option {a!r}')
        o[a] = next(it, None)
    if not o['--app'] or not o['--spec']: raise SpecError('--app and --spec are required')
    return o


def report(out, code=1, message=None, problems=None):
    """Always emit ONE structured JSON report, even when refusing to run.

    A bare usage error on stderr forces whatever reads this to guess; the gate recorded exactly that as
    'stdout is not parseable JSON'. A refusal is evidence too, so it is reported in the same shape as a
    run, with overall FAIL and the precise problems.
    """
    if message: out['error'] = message
    if problems: out['spec_problems'] = problems
    out.setdefault('journeys', [])
    out.setdefault('totals', {'journeys': 0, 'declared': 0, 'passed': 0, 'failed': 0})
    out['overall'] = 'FAIL' if code else out.get('overall', 'FAIL')
    print(json.dumps(out, indent=2, ensure_ascii=False, sort_keys=True))
    return code


def main(argv):
    out = {'kind': 'dac-browser-e2e-result', 'schema': 1, 'journeys': [], 'environment': {}}
    try:
        o = parse(argv)
    except SpecError as e:
        return report(out, 1, f'usage error: {e}')

    out['served_dir'] = o['--app']
    out['spec_file'] = o['--spec']
    try:
        schema = json.load(open(o['--schema']))
    except Exception as e:
        return report(out, 1, f'the published spec schema could not be read from {o["--schema"]!r}: {e}')
    try:
        spec = json.load(open(o['--spec']))
    except Exception as e:
        return report(out, 1, f'the spec could not be read as JSON: {e}')

    problems = validate_spec(spec, schema)
    if problems:
        return report(out, 1, f'the spec does not meet the published contract {schema.get("$id", "")} '
                              f'({len(problems)} problem(s)); see spec_problems', problems)

    journeys = spec['journeys']
    display_css = spec['display_css']
    out['spec_schema_id'] = schema.get('$id')
    os.makedirs(os.environ.get('HOME', '/tmp/dac-e2e-home'), exist_ok=True)

    port, dport = int(o['--port']), int(o['--driver-port'])
    base, hub = f'http://127.0.0.1:{port}/', f'http://127.0.0.1:{dport}'
    out['url'] = base

    # Starting the server and the driver is INSIDE the try: a missing chromedriver or a taken port must be
    # reported in the same structured shape as everything else, never as an uncaught traceback that whatever
    # reads this output cannot parse.
    srv = proc = None
    drv = Driver(hub)
    try:
        srv = serve(o['--app'], port)
        proc = subprocess.Popen(['chromedriver', f'--port={dport}', '--allowed-ips=', '--allowed-origins=*'],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if not wait(base): raise RuntimeError('the loopback http server did not come up')
        if not wait(hub + '/status'): raise RuntimeError('chromedriver did not come up')
        env = drv.start()
        env.update({'os': f'{os.uname().sysname} {os.uname().machine}'})
        out['environment'] = env
        for j in journeys:
            rec = {'id': j['id'], 'criterion': j.get('criterion'), 'title': j['title']}
            try:
                drv.go(base)
                for st in j['steps']: step(drv, st, display_css, base)
                rec['result'] = 'PASS'
            except Exception as e:
                rec['result'] = 'FAIL'
                rec['detail'] = f'{type(e).__name__}: {e}'
            out['journeys'].append(rec)
    except Exception as e:
        out['error'] = f'{type(e).__name__}: {e}'
    finally:
        drv.stop()
        if proc: proc.terminate()
        if srv: srv.shutdown()

    passed = sum(1 for j in out['journeys'] if j['result'] == 'PASS')
    out['totals'] = {'journeys': len(out['journeys']), 'declared': len(journeys),
                     'passed': passed, 'failed': len(out['journeys']) - passed}
    # Fail closed: every DECLARED journey must have run and passed.
    out['overall'] = ('PASS' if 'error' not in out and len(out['journeys']) == len(journeys)
                      and passed == len(journeys) else 'FAIL')
    text = json.dumps(out, indent=2, ensure_ascii=False, sort_keys=True)
    if o['--out']: open(o['--out'], 'w').write(text + '\n')
    print(text)
    return 0 if out['overall'] == 'PASS' else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
