# hush

[English](README.md) | [中文](README.zh-CN.md)

`hush` is a prompt-aware wrapper for `tio`-style UART sessions with noisy device
logs.

It is useful when a device continuously prints background logs while you need to
type shell commands. The console can briefly stop the log stream at a prompt,
let you type a command, flush the paused logs first, and then send your command
to the device.

The repository also contains a macOS-first Tauri GUI with UART, USB HID, and
RTT console modes. The receive terminal and manual send bar stay visible;
the editable command bank opens on demand.

## Shared RTT

Choose **RTT** beside UART and USB HID, then open **Configure RTT** when a
connection needs setup. Select a probe, chip, and matching ELF (or an explicit
RTT control block address), then connect. The small configuration window closes
after a successful connection; RTT output fills the console. Hush owns the probe once and
shares the same read-only event stream with local Agents. UART and HID can stay
connected while you switch modes; RTT capture continues in the background.
Channel 0 is selected by default; other RTT up
channels appear when the target advertises them. Raw bytes are saved per channel
under the private `/tmp/hush-rtt-UID/` directory.

Scrolling RTT output upward pauses the display while capture, raw logging, and
Agent observation continue. Scroll back to the bottom or click **Resume display**
to show buffered output. **Pause display** stays paused until manually resumed;
**Pause capture** controls the probe separately. **Clear** removes displayed and
buffered text without changing raw logs. Display buffers retain the latest
150,000 characters. These controls also apply to Aria RTT.

The RTT console also provides shell input and the **Commands** sidebar, including
Aria RTT. Select an advertised **Down** channel and a line ending (LF by default).
Enter sends a command; empty Enter sends only the line ending. Manual input keeps
the same ↑/↓ history as UART/HID; preset Text and HEX sends use the selected RTT
down channel. Display pause does not block input. Capture must be live; input is
disabled during probe loans or when the target exposes no down channel. The
firmware must consume that channel as a shell. Sends confirm bytes written to RTT,
not command execution; partial failures report progress and are never retried
automatically.

An Agent can observe a GUI-owned session without opening the probe:

```bash
hush rtt sessions
hush rtt status dut-rtt
hush rtt observe dut-rtt --channel 0
```

AI can also send through the same GUI-owned RTT session; no second probe is opened:

```bash
hush rtt status aria-rtt
hush rtt observe aria-rtt --channel 0
hush rtt send aria-rtt --channel 0 --text "help" --newline lf
hush rtt send aria-rtt --channel 0 --hex "68 65 6c 70 0a"
```

Use the session name shown in RTT settings and a down channel advertised by
`status`. Send returns JSON with `written`, `channel`, and `instanceId`; failures
exit nonzero. Optional `--instance-id` rejects writes to a replaced session.
AI sends are visible in the GUI and shared observation events. Observation stays
read-only; sending is an explicit operation. To add RTT commands while preserving
an older local UART CLI (including its pacing options), run `cargo build --release
--locked` then `python3 scripts/install-local-rtt-cli.py`.

`observe` writes newline-delimited JSON events; RTT payload bytes are base64 in
`dataBase64`. A CLI-owned session uses the same API:

```bash
hush rtt probes
hush rtt start --session dut-rtt --probe VID:PID:SERIAL --chip CHIP --elf firmware.elf
```

With **Allow local Agent probe loans** enabled in the GUI, wrap a command that
needs exclusive probe access:

```bash
hush rtt exec dut-rtt --owner agent --reason inspect -- probe-rs info --chip CHIP --probe VID:PID:SERIAL
hush rtt exec dut-rtt --owner agent --reason flash --next-elf new-firmware.elf -- probe-rs download --verify --chip CHIP --probe VID:PID:SERIAL new-firmware.elf
```

Hush stops RTT and closes its probe handle before the external command starts.
It resumes after an inspection command finishes. For flashing, Hush requires a
successful command and a valid new ELF before reconnecting. Otherwise it stays
in `needsImage`; supply the verified ELF in the GUI before resuming. The RTT
session remains visible to observers while the probe is borrowed.

If Hush exits while a probe is borrowed, the private loan record blocks a new
RTT session. After checking that the external command or debug server has fully
ended, clear that record explicitly with
`hush rtt resolve-loan --probe VID:PID:SERIAL --confirm-idle`.

## macOS GUI

The GUI keeps UART / HID ownership and byte handling in Rust. The webview is only
responsible for presentation and invokes the shared `hush` library instead of
launching or scraping the CLI as a subprocess.

```bash
cd apps/hush-gui
npm install
npm run tauri dev
```

Build a local macOS application bundle:

```bash
npm run tauri build -- --bundles app
open src-tauri/target/release/bundle/macos/Hush.app
```

The installed GUI version is shown beside Hush in the top toolbar. The app
reads its bundled version at startup, so this label identifies the running app.

In the command input, **↑ / ↓** recalls older / newer successfully sent manual
commands. Moving past the newest entry restores your unsent draft. The GUI keeps
the latest 1000 entries across app restarts in its local WebView storage; this
history is separate from CLI history. Failed sends are not added.

The development bundle is ad-hoc signed. External distribution still requires
an Apple Developer signature and notarization.

### DM30 defaults

The first-run command bank is `DM30`:

- UART1: 115200 baud, 8 data bits, no parity, 1 stop bit
- a top-level `UART` / `USB HID` selector; HID lists legacy DM30 `1ACC:1A61`
  and current DM30 `1ACC:1AEC`, uses
  report ID 1, and accepts up to 63 command bytes including the line ending
- text line ending: CR
- 14 editable commands: power on, full configuration report, documented
  gain/report-off commands, and two explicitly warned IN1 32.0→31.9 dB
  transition-reproduction commands
- one-click `Silence UART reports` sends the six module-specific `rpsw=off`
  commands without changing gain
- a safe `-200..0 dB` gain test slider selects one of the ten documented gain
  module IDs and updates the matching editable command; `Apply` performs the send
- an Algorithm selector groups every active `sw=on/off` module by audio path and
  sends only source-verified MID/switch combinations
- `/dev/cu.*` callout devices are shown on macOS; saved `/dev/tty.*` peers are
  migrated when a matching callout device exists

All slots remain editable. Text and HEX slots can be added, removed, or
reordered. `Load` and `Export` exchange a versioned JSON command-bank file that
contains the bank name and slots, but deliberately excludes machine-specific
device paths.

`examples/dm30-three-task-hil.hush-commands.json` is a 12-slot acceptance bank
for the DM30 `1ACC:1AEC`, `mid=-2,dsp`, and `mid=51,g=-280..0` changes. It keeps
the accepted boundary values and expected rejection cases in one loadable file.

The current DM30 firmware accepts `set mid=-2,power=on` from UART / shell only,
and USB HID does not enumerate until the unit is powered. Hush disables that
slot in HID mode; the remaining DSP commands share the same editable slots.

The receive stream is forwarded every few milliseconds and appended on the
next display frame, matching the continuous feel of the CLI without rebuilding
the entire terminal DOM. The GUI renders ANSI SGR colours from UART, HID, and
RTT output, including 16-colour, 256-colour, and true-colour sequences. Raw
UART bytes are written to `/tmp/hush-gui-*.log`;
raw HID input reports are written to `/tmp/hush-gui-hid-*.log`.
Pausing or clearing the display does not modify either log.

Only one program can own a serial device. Close any CLI terminal that already
has the port open before connecting the GUI.

UART receive output offers **Text / Hex** in the receive header. Hex shows the
original bytes as uppercase pairs, with up to 16 bytes per line, including NUL,
control bytes, and invalid UTF-8. Switching format clears displayed and buffered
text and applies to newly received data; raw logging and the connection continue.
The selection persists across restarts. Manual and preset commands keep their
existing text/HEX send modes. This also applies to Aria UART.

Scrolling the receive view away from the bottom activates Smart Pause before
new data can steal the scroll position. Returning to the bottom resumes only a
scroll-triggered pause; a manual pause remains manual.

## Relationship to tio

This tool is intended as a small wrapper around the `tio` workflow, not as a
replacement for `tio`'s full feature set.

Use `tio` directly for ordinary serial sessions. Use `hush` when the device keeps
printing background logs and you need a prompt-aware interaction layer on top of
that familiar serial-console flow. The key bindings intentionally keep the
`Ctrl-T` prefix style used by `tio`.

## Install

```bash
cargo install --path .
```

Or build a release binary:

```bash
cargo build --release
```

To install the bundled Codex skill for UART monitor workflows:

```bash
scripts/install-codex-skill.sh
```

By default this installs to `$CODEX_HOME/skills/hush-uart-console`, or
`~/.codex/skills/hush-uart-console` when `CODEX_HOME` is not set. To install the
skill somewhere else:

```bash
scripts/install-codex-skill.sh --dest /path/to/skills
scripts/install-codex-skill.sh --target /path/to/hush-uart-console --force
```

## Usage

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000
```

You can also provide the device through an environment variable:

```bash
export HUSH_DEVICE=/dev/cu.usbmodem01234567895
hush -b 3000000
```

By default the tool writes a temporary log file under `/tmp`, for example:

```text
/tmp/hush-1779081234.log
```

The log file keeps the original UART bytes. Display-only cleanup does not modify
the log.

The primary session also opens a local monitor socket based on the serial device
basename. For the command above, another terminal can attach with:

```bash
hush monitor usbmodem01234567895
```

The monitor window mirrors the primary `hush` screen and forwards its keyboard
input into the primary session. It does not open the serial device itself.

## Interaction Model

Normal mode:

```text
device logs print in real time
```

Press an empty `Enter`:

```text
send one line ending to the device
wait until a '$' prompt is seen
display the prompt
pause further device output
```

Type a command and press `Enter`:

```text
clear the local input line
flush the paused device output to the screen
send your command to the device
resume real-time output
```

This keeps old background logs from appearing after the command response.

## Keys

```text
Empty Enter    Send a newline, wait for '$', then pause at the prompt
Enter          Flush paused output, then send the typed line
Up / Down      Select an older / newer command from persistent history
Ctrl-U         Clear current input
Backspace      Delete one input character
Ctrl-C         Send Ctrl-C to the device
Ctrl-T r       Resume real-time output
Ctrl-T q       Quit
Ctrl-T l       Clear screen
Ctrl-T ?       Show help
```

## Monitor Windows

Start `hush` normally in the terminal that owns the serial device:

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000
```

Then attach from another terminal:

```bash
hush monitor usbmodem01234567895
```

Input typed in the monitor is forwarded to the primary `hush` session and uses
the same prompt-aware state machine as the primary terminal. `Ctrl-T` sequences
are forwarded too, so `Ctrl-T r`, `Ctrl-T l`, `Ctrl-T ?`, and `Ctrl-T q` control
the primary `hush` session.

To detach only the monitor window, press `Ctrl-]`.

If the primary `hush` session exits or its terminal is closed, attached monitor
windows exit automatically after the monitor socket closes.

For a view-only monitor:

```bash
hush monitor --read-only usbmodem01234567895
```

To list active monitorable sessions:

```bash
hush sessions
hush monitor --list
```

You can choose a stable session name when starting the primary session:

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000 --session dut-a
hush monitor dut-a
```

## Shared Agent Workflow

For AI-assisted debugging, keep the primary serial terminal under the user's
control and let the agent attach through a monitor:

```bash
# User terminal
hush /dev/cu.usbmodem01234567895 -b 3000000 --session dut-c

# Agent terminal
hush sessions
hush monitor dut-c
```

The agent can type commands through the monitor and the user can watch every
command and device response in the primary terminal. Because both terminals feed
the same input stream, avoid typing from both windows at the same time.

Use `hush monitor --read-only dut-c` when the agent should observe without
driving the device.

## Options

```text
-d <device>              Serial device. Positional <device> is also accepted.
-b <baud>                Baud rate. Default: 3000000.
-l <logfile>             Log file path. Default: /tmp/hush-*.log.
--session <name>         Monitor session name. Default: serial device basename.
--newline cr|lf|crlf     Command line ending. Default: cr.
```

## Notes

- Prompt detection currently uses the `$` character.
- Command history persists across `hush` sessions in
  `$XDG_STATE_HOME/hush/history`, or `~/.local/state/hush/history` when
  `XDG_STATE_HOME` is unset. The most recent 1000 commands are loaded into each
  session. Pressing Down past the newest command restores the input draft from
  before navigation.
- The default command line ending is carriage return (`cr`, `\r`), which is
  common for embedded UART shells.
- If your shell expects LF or CRLF, use `--newline lf` or `--newline crlf`.

## Native Windows CLI

The same CLI now runs on macOS and Windows. Use `hush COM56 --session dut`
(default 3 Mbaud), `hush monitor dut`, `hush monitor --read-only dut`, and
`hush sessions`. Only the serial device path differs on macOS. Enter waits for
the device prompt, Up/Down select history, Ctrl-T r resumes output, Ctrl-T q
closes the primary, and Ctrl-] detaches an interactive monitor. All interactive
windows share the same input stream.

Windows uses native console modes and AF_UNIX sockets via uds_windows (Windows
10/11), not TCP. Logs/sockets live in `%TEMP%`, history in `%LOCALAPPDATA%`.
Build with the pinned Rust 1.98.1 and install using `scripts/windows/install.ps1`.
See [validation](docs/verification/windows-console/README.md). Windows Tauri GUI
packaging is outside this CLI change.


### Aria probe connections (GUI 0.5.7)

Use the probe's full USB serial to set its display name in
`~/.config/aria/probes.toml`. Refresh the device list to pick up edits.

```toml
version = 1

[probes]
"ARIA-000000000000001A" = "27a"
"ARIA-000000000000001B" = { label = "27b", note = "bench B" }
```

`ARIA_PROBES_FILE` selects a different TOML file as the sole source. With no
override and no default TOML file, Hush can read the `## 本机 ARIA Probe 代号`
table in `~/.codex/AGENTS.md`. An unreadable or malformed TOML file and unknown
probes leave the usual hardware labels visible.

Select **Aria**, then use the single device picker in the top toolbar to choose
one physical probe by its serial number and CDC path. The same selection stays
visible in both **UART** and **RTT** modes; there is no second Probe picker.
The top refresh button rescans all Aria probes. Hush binds the matching CDC path
and RTT selector together, and applies the selected UART/RTT pin mode.
Each mode keeps its own settings; generic UART and RTT profiles remain independent.
Connect selects probe UART before opening CDC. Aria RTT selects probe SWD before attaching.
Choosing **UART** immediately selects probe UART; choosing **RTT** immediately selects probe SWD. Hush reads back the result and reports ownership/switch errors; click the same mode again to retry. There is no separate apply button. Startup and list refresh only query status.

Aria mode selection changes the probe pins only. Configure the target board's
UART/SWD routing separately before RTT. This UI does not send target mux commands,
flash, reset or resume the CPU. Close the UART/RTT owner before switching; Hush
checks its probe reservations, outstanding loans and external CDC owners.

RTT configuration offers automatic address discovery, a manual address / ELF
symbol mode, and a 1–1000 ms idle polling interval. Automatic discovery tries the
selected ELF symbol first and then RAM regions in the selected target description.
**Discover address** displays the validated address and its source; Connect can
perform the same discovery. It requires reachable SWD, an initialized RTT header,
and an accurate target memory map. Discovery alone does not consume RTT channel
bytes or change channel modes. Capture retains existing per-channel raw logs and
Agent observation / loan support.

CLI RTT supports `--auto-rtt` and `--poll-ms N` in addition to `--rtt-address`.
When an explicit address is supplied, that address takes precedence over ELF.
