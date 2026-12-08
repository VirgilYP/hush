#!/usr/bin/env python3
"""Exercise RTT CLI RPC and installation with fake sockets, without a probe."""
import argparse
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import threading
import uuid

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--binary', type=Path, default=Path(__file__).resolve().parents[1] / 'target/release/hush')
args = parser.parse_args()
binary = args.binary.resolve()
repo = Path(__file__).resolve().parents[1]
runtime = Path('/tmp') / f'hush-rtt-{os.geteuid()}'
runtime.mkdir(mode=0o700, exist_ok=True)

def exchange(arguments, response=None, events=None, env=None):
    name = 'cli-test-' + uuid.uuid4().hex
    address = runtime / (name + '.sock')
    received, errors = [], []
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(address))
        address.chmod(0o600)
        server.listen(1)
        server.settimeout(5)
        def serve():
            try:
                with server.accept()[0] as stream:
                    request = json.loads(stream.makefile('rb').readline())
                    received.append(request)
                    reply = events if events is not None else [response or {'ok': True, 'written': len(base64.b64decode(request['dataBase64'])), 'channel': request['channel'], 'instanceId': 'fake-instance'}]
                    stream.sendall(b''.join((json.dumps(item) + '\n').encode() for item in reply))
            except Exception as error:
                errors.append(error)
        thread = threading.Thread(target=serve)
        thread.start()
        try:
            result = subprocess.run([str(binary), 'rtt', arguments[0], name, *arguments[1:]], capture_output=True, text=True, timeout=6, env=env)
            thread.join(6)
            assert not thread.is_alive()
            assert not errors, errors
            assert len(received) == 1
            return result, received[0]
        finally:
            address.unlink(missing_ok=True)

for options, expected in [
    (['--text', 'help'], b'help\n'),
    (['--text', '中文', '--newline', 'crlf'], '中文\r\n'.encode()),
    (['--text', '', '--newline', 'lf'], b'\n'),
    (['--hex', '68 69 0a'], b'hi\n'),
    (['--text', 'raw', '--newline', 'none'], b'raw'),
]:
    result, request = exchange(['send', '--channel', '2', '--instance-id', 'fake-instance', *options])
    assert result.returncode == 0, result.stderr
    assert request == {'op': 'write', 'channel': 2, 'dataBase64': base64.b64encode(expected).decode(), 'instanceId': 'fake-instance'}
    assert json.loads(result.stdout)['written'] == len(expected)

result, _ = exchange(['send', '--channel', '2', '--text', 'help'], response={'ok': False, 'error': '2 of 5 bytes sent. Do not automatically resend.'})
assert result.returncode != 0 and '2 of 5 bytes' in result.stderr
for options in [[], ['--channel', '0'], ['--channel', '0', '--text', 'x', '--hex', '78'], ['--channel', '0', '--text', 'x', '--newline', 'bad'], ['--channel', '0', '--hex', 'xx']]:
    result = subprocess.run([str(binary), 'rtt', 'send', 'no-such-session', *options], capture_output=True, text=True)
    assert result.returncode != 0
    assert 'No such file' not in result.stderr, result.stderr

payload = [ {'kind': 'data', 'channel': 0, 'dataBase64': 'b2sK', 'seq': 1}, {'kind': 'tx', 'channel': 2, 'message': 'agent', 'dataBase64': 'aGVscAo=', 'seq': 2} ]
result, request = exchange(['observe', '--channel', '0', '--since', '7'], events=payload)
assert result.returncode == 0
assert request['op'] == 'observe' and request['channel'] == 0 and request['since'] == 7
assert [json.loads(line) for line in result.stdout.splitlines()] == payload

with tempfile.TemporaryDirectory() as temporary:
    labels = Path(temporary) / 'probes.toml'
    env = {**os.environ, 'ARIA_PROBES_FILE': str(labels)}
    selector = '1acc:1a76-0:ARIA-000000000000001A'
    status = {'ok': True, 'status': {'probe': selector, 'state': 'live'}}
    for label in ('27a', '27A', None):
        if label is None:
            labels.unlink()
        else:
            labels.write_text(f'version = 1\n\n[probes]\n"ARIA-000000000000001A" = "{label}"\n')
        result, request = exchange(['status'], response=status, env=env)
        assert result.returncode == 0, result.stderr
        assert request == {'op': 'status'}
        expected = {'probe': selector, 'state': 'live'}
        if label is not None:
            expected['probeLabel'] = label
        assert json.loads(result.stdout) == {'ok': True, 'status': expected}

    prefix = Path(temporary) / 'bin'
    prefix.mkdir()
    legacy = prefix / 'hush'
    legacy.write_text('#!/usr/bin/env python3\nimport sys,json\nprint(json.dumps(sys.argv[1:]))\n')
    legacy.chmod(0o755)
    for _ in range(2):
        subprocess.run(['python3', str(repo / 'scripts/install-local-rtt-cli.py'), '--prefix', str(prefix), '--binary', str(binary)], check=True, capture_output=True)
        result = subprocess.run([str(prefix / 'hush'), '--tx-delay-ms', '5', '--session', 'keep'], capture_output=True, text=True, check=True)
        assert json.loads(result.stdout) == ['--tx-delay-ms', '5', '--session', 'keep']
        result = subprocess.run([str(prefix / 'hush'), 'rtt', 'help'], capture_output=True, text=True, check=True)
        assert 'send: SESSION' in result.stdout + result.stderr
print('PASS: RTT CLI text/UTF-8/newline/HEX RPC, explicit channel and identity, nonzero partial errors, invalid arguments, observation events, probe label refresh and fallback, repeated installer preserving legacy UART flags. Fake sockets only; no hardware accessed.')
