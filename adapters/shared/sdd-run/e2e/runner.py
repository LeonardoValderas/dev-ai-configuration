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
    elif op == 'expect_buttons':
        n = drv.js('return document.querySelectorAll("button").length;')
        if n != st['count']: raise AssertionError(f'{n} buttons present, expected {st["count"]}')
    else:
        raise AssertionError(f'unknown step op {op!r}')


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


def parse(argv):
    o = {'--app': None, '--spec': None, '--out': None, '--port': '4173', '--driver-port': '9515'}
    it = iter(argv)
    for a in it:
        if a not in o: raise SystemExit(f'usage error: unknown option {a!r}\n{__doc__}')
        o[a] = next(it, None)
    if not o['--app'] or not o['--spec']: raise SystemExit(f'usage error: --app and --spec are required\n{__doc__}')
    return o


def main(argv):
    o = parse(argv)
    spec = json.load(open(o['--spec']))
    journeys = spec.get('journeys') or []
    display_css = spec.get('display_css')
    if not journeys: raise SystemExit('usage error: the spec declares no journeys')
    if not display_css: raise SystemExit('usage error: the spec declares no display_css')
    os.makedirs(os.environ.get('HOME', '/tmp/dac-e2e-home'), exist_ok=True)

    port, dport = int(o['--port']), int(o['--driver-port'])
    base, hub = f'http://127.0.0.1:{port}/', f'http://127.0.0.1:{dport}'
    out = {'kind': 'dac-browser-e2e-result', 'schema': 1, 'url': base,
           'served_dir': o['--app'], 'journeys': [], 'environment': {}}

    srv = serve(o['--app'], port)
    proc = subprocess.Popen(['chromedriver', f'--port={dport}', '--allowed-ips=', '--allowed-origins=*'],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    drv = Driver(hub)
    try:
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
        drv.stop(); proc.terminate(); srv.shutdown()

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
