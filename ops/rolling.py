"""Single-host rolling switch. Run through deploy.sh under the repository lock."""
import json
import os
from pathlib import Path
import re
import subprocess as sp
import tempfile
import time

ROUTE = Path('/etc/nginx/conf.d/02-abc-route.conf')
STATE = Path('.deploy-state')
SLOTS = {
    'blue': ('abc-authentic.service', 3002, 3190, 3191, 3102),
    'green': ('abc-authentic-green.service', 3003, 3290, 3291, 3202),
}
REQUIRED = set('abc-engine bdris-apply birth-final death-final land-khatian land-mouza-value '
               'land-scan land-search land-verify nid-replica nid-server-copy nid-server-report '
               'nid-smart-card qr-photo-verify'.split())


def run(*args, **kwargs):
    return sp.run(args, check=True, text=True, **kwargs)


def output(*args):
    return run(*args, stdout=sp.PIPE).stdout.strip()


def system(action, slot):
    run('sudo', '-n', 'systemctl', action, SLOTS[slot][0])


def active(slot):
    return sp.run(['systemctl', 'is-active', '--quiet', SLOTS[slot][0]]).returncode == 0


def route(slot, draining=None):
    text = f'# active {slot}\nmap "$uri:$http_x_engine_ticket" $abc_backend {{\n'
    if draining:
        # Only the two ticket lookup paths can target the retiring slot.
        prefix = draining if draining == 'green' else '(?:blue)?'
        text += ('    "~^/(?:api|abc-engine)/_wait:' + prefix +
                 '[0-9a-f]{48}$" 127.0.0.1:' + str(SLOTS[draining][1]) + ';\n')
    return text + f'    default 127.0.0.1:{SLOTS[slot][1]};\n}}\n'


def reload_route(text):
    with tempfile.NamedTemporaryFile(mode='w') as tmp:
        tmp.write(text)
        tmp.flush()
        run('sudo', '-n', 'install', '-m', '644', tmp.name, ROUTE)
    run('sudo', '-n', 'nginx', '-t')
    run('sudo', '-n', 'systemctl', 'reload', 'nginx')


def healthy(data):
    engines = data.get('engines', {})
    return (data.get('ok') is True and data.get('db') == 'up' and REQUIRED <= engines.keys()
            and all(state in ('loaded', 'ready') for state in engines.values()))


def check(slot, edge=False):
    _, port, birth, death, apply = SLOTS[slot]
    curl = ['curl', '--noproxy', '*', '-s', '--max-time', '4']
    try:
        if edge:
            body = output(*curl, '-fi', '--resolve', 'abc-authentic.store:443:127.0.0.1',
                          'https://abc-authentic.store/api/health')
        else:
            body = output(*curl, '-fi', f'http://127.0.0.1:{port}/api/health')
        headers, _, data = body.partition('\n\n')
        label = re.search(r'(?im)^x-abc-slot: (\w+)$', headers)
        if not label or label[1] != slot or not healthy(json.loads(data)):
            return False
        if edge:
            return True
        for child, code in [(birth, '401'), (death, '404'), (apply, '200')]:
            status = output(*curl, '-o', '/dev/null', '-w', '%{http_code}',
                            f'http://127.0.0.1:{child}/api/health')
            if status not in (code, '200'):
                return False
        return True
    except (ValueError, sp.CalledProcessError):
        return False


def ready(slot, seconds, edge=False):
    deadline = time.monotonic() + seconds
    consecutive = 0
    while time.monotonic() < deadline:
        consecutive = consecutive + 1 if check(slot, edge) else 0
        if consecutive >= 3:
            return
        time.sleep(1)
    raise RuntimeError(f'{slot} readiness timeout (nginx={edge})')


def idle(slot):
    # The loopback request backing a long poll remains established between polls.
    return not output('ss', '-Hnt', 'state', 'established', 'sport', '=', ':' + str(SLOTS[slot][1]))


def hold(slot):
    return Path('backend/.warm-hold-' + slot)


def retire(old, current):
    deadline = time.monotonic() + 660
    quiet = 0
    while active(old):
        if time.monotonic() > deadline:
            raise RuntimeError('Active connections remain. Leaving both slots running until next deploy.')
        quiet = quiet + 1 if idle(old) else 0
        if quiet >= 6:
            ready(current, 20, True)
            if idle(old):
                system('stop', old)
                break
            quiet = 0
        time.sleep(1)
    system('disable', old)
    hold(current).unlink(missing_ok=True)
    hold(old).unlink(missing_ok=True)
    if ROUTE.read_text() != route(current):
        reload_route(route(current))
    ready(current, 25, True)


def prepare(previous):
    # Migrations must be backward compatible with the serving version.
    changed = output('git', 'diff', '--name-only', previous, 'HEAD').splitlines()
    for directory in [Path('backend'), *Path('engines').glob('*')]:
        if not (directory / 'package.json').exists():
            continue
        if any(str(directory / name) in changed for name in ('package.json', 'package-lock.json')):
            run('npm', 'install', '--omit=dev', '--no-audit', '--no-fund', cwd=directory)
    if any(p == 'backend/migrate.js' or p.startswith('database/') for p in changed):
        run('node', 'migrate.js', cwd='backend')
    run('node', '--check', 'backend/server.js')


def deploy():
    source = ROUTE.read_text()
    old = re.match(r'# active (blue|green)\n', source)[1]
    new = 'green' if old == 'blue' else 'blue'
    commit = output('git', 'rev-parse', 'HEAD')
    previous = STATE.read_text().strip()
    if not active(old):
        raise RuntimeError('Active unit unavailable. Do not stop the other slot.')
    if active(new) or source != route(old):
        retire(new, old)
    if previous == commit:
        # A transient health failure must not deploy the same version every minute.
        if not check(old, True):
            raise RuntimeError('Live health check failed with no new commit')
        print('Already live', old, commit)
        return
    prepare(previous)
    hold(new).touch()
    print('Preparing', new, commit, flush=True)
    switched = False
    try:
        system('start', new)
        ready(new, 240)
        system('enable', new)
        switched = True
        reload_route(route(new, old))
        ready(new, 30, True)
        ready(new, 25)
    except BaseException:
        if switched:
            reload_route(route(old, new))
            # Do not kill requests admitted briefly on the candidate.
            if check(old, True):
                retire(new, old)
        else:
            system('stop', new)
            hold(new).unlink(missing_ok=True)
        raise
    temp = STATE.with_suffix('.tmp')
    temp.write_text(commit + '\n')
    os.replace(temp, STATE)
    print('Traffic switched to', new, flush=True)
    retire(old, new)
    print('Verified', new, commit)


if __name__ == '__main__':
    deploy()
