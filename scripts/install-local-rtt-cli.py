#!/usr/bin/env python3
"""Install RTT subcommands while preserving an existing UART CLI and its options."""
import argparse
import json
import os
import shlex
import shutil
import subprocess
from datetime import datetime
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--prefix', type=Path, default=Path.home() / '.local/bin')
parser.add_argument('--binary', type=Path, default=Path(__file__).resolve().parents[1] / 'target/release/hush')
args = parser.parse_args()
prefix = args.prefix.resolve()
binary = args.binary.resolve()
check = subprocess.run([str(binary), 'rtt', 'help'], capture_output=True, text=True, check=True)
if 'send: SESSION' not in check.stdout + check.stderr:
    raise SystemExit('Build the current RTT CLI first: cargo build --release --locked')
prefix.mkdir(parents=True, exist_ok=True)
hush = prefix / 'hush'
rtt = prefix / 'hush-rtt'
stamp = datetime.now().strftime('%Y%m%d-%H%M%S-%f')
marker = '# Hush RTT dispatcher; preserve the original UART CLI'
existing_dispatcher = False
if hush.exists():
    with hush.open('rb') as stream:
        existing_dispatcher = marker.encode() in stream.read(256)
backups = []
# Updating our dispatcher only needs a new RTT binary; leave its UART route intact.
legacy = prefix / f'hush-uart-legacy-{stamp}' if hush.exists() and not existing_dispatcher else rtt
if not existing_dispatcher:
    text = '#!/bin/sh\n' + marker + '\ncase "${1-}" in\n'
    text += f'  rtt) exec {shlex.quote(str(rtt))} "$@" ;;\n'
    text += f'  *) exec {shlex.quote(str(legacy))} "$@" ;;\nesac\n'
    wrapper = prefix / f'.hush-dispatcher-{stamp}'
    wrapper.write_text(text)
    wrapper.chmod(0o755)
staged = prefix / f'.hush-rtt-{stamp}'
shutil.copy2(binary, staged)
staged.chmod(0o755)
if rtt.exists():
    backup = prefix / f'hush-rtt-before-{stamp}'
    shutil.copy2(rtt, backup)
    backups.append(str(backup))
os.replace(staged, rtt)
if not existing_dispatcher:
    moved = False
    try:
        if hush.exists():
            os.replace(hush, legacy)
            backups.append(str(legacy))
            moved = True
        os.replace(wrapper, hush)
    except Exception:
        if moved:
            os.replace(legacy, hush)
        raise
print(json.dumps({'command': str(hush), 'rtt_binary': str(rtt), 'backups': backups, 'existing_uart_route_preserved': True}))
