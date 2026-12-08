import { Channel, invoke } from "@tauri-apps/api/core";
import { CommandHistory } from "./command-history";
import { getVersion } from "@tauri-apps/api/app";
import packageInfo from "../package.json";
import { AnsiRenderer } from "./ansi";
import { formatHexBytes } from "./hex-display";
import "./style.css";

type PayloadMode = "text" | "hex";
type LineEnding = "cr" | "lf" | "crlf" | "none";
type Transport = "uart" | "hid";
type ConsoleMode = Transport | "rtt" | "aria";
type PauseReason = "manual" | "scroll" | null;

interface PortInfo {
  portName: string;
  kind: string;
  displayName: string;
  probeLabel?: string;
  vid: number | null;
  pid: number | null;
  serialNumber: string | null;
  manufacturer: string | null;
  product: string | null;
}

interface HidDeviceInfo {
  path: string;
  displayName: string;
  vendorId: number;
  productId: number;
  serialNumber: string | null;
  manufacturer: string | null;
  product: string | null;
  usagePage: number;
  usage: number;
  interfaceNumber: number;
}

interface CommandSlot {
  id: string;
  name: string;
  mode: PayloadMode;
  value: string;
}

interface AppConfig {
  version: number;
  consoleMode?: ConsoleMode;
  commandBankName: string;
  transport: Transport;
  serial: {
    portName: string;
    baudRate: number;
    lineEnding: LineEnding;
  };
  hid: {
    path: string;
  };
  rtt: RttSettings;
  aria: { serial: string; mode: "uart" | "rtt"; uart: AppConfig["serial"]; rtt: RttSettings };
  ui: {
    terminalDark: boolean;
    receiveFormat: "text" | "hex";
    splitPercent: number;
    dm30GainMid: number;
    dm30GainDb: number;
    dm30AlgorithmMid: number;
  };
  slots: CommandSlot[];
}

interface RttSettings {
  sessionName: string;
  probe: string;
  chip: string;
  targetYaml: string;
  elf: string;
  scanAddress: string;
  autoScan: boolean;
  pollMs: number;
  protocol: "swd" | "jtag";
  speedKhz: number;
  allowBorrow: boolean;
  displayChannel: number;
  displayFormat: "text" | "bytes";
  inputChannel: number;
  lineEnding: LineEnding;
}

interface RttStatus {
  protocolVersion: number;
  instanceId: string;
  sessionName: string;
  probe: string;
  probeLabel?: string;
  state: string;
  desired: boolean;
  borrower: string | null;
  reason: string | null;
  observers: number;
  lastSeq: number;
  logPrefix: string;
  socketPath: string;
  address: number | null;
  addressSource: string | null;
  downChannels?: Array<{ number: number; name: string | null }>;
}

interface RttEvent {
  protocolVersion: number;
  instanceId: string;
  source: string;
  seq: number;
  epoch: number;
  timeMs: number;
  kind: string;
  channel: number | null;
  dataBase64: string | null;
  message: string | null;
}

interface AriaProbe { serial: string; displayName: string; probeLabel?: string; selector: string; ports: PortInfo[]; }
interface AriaStatus { mode: "uart" | "swd" | "off"; result: string; pending: boolean; dtr: boolean; baudApplied: number; firmware: string; }
interface RttDiscovery { address: number; source: string; channels: number[]; }

interface RttProbe { selector: string; displayName: string; }

interface ConnectionInfo {
  transport: Transport;
  displayName: string;
  probeSerial?: string;
  probeLabel?: string;
  detail: string;
  logPath: string;
}

interface CommandBank {
  format: "hush-command-bank";
  version: 1;
  name: string;
  slots: CommandSlot[];
}

interface BatchSendResult {
  commandCount: number;
  byteCount: number;
}

type SerialUiEvent =
  | { kind: "rx"; bytes: number[] }
  | { kind: "error"; message: string }
  | { kind: "disconnected" };

const MAX_TERMINAL_CHARS = 400_000;
const DM30_GAIN_SLOT_NAMES: Record<number, string> = {
  8: "MIC0 gain / level · MID 8",
  18: "MIC1 gain / level · MID 18",
  47: "Accompaniment gain / level · MID 47",
  53: "Reverb wet gain / level · MID 53",
  101: "Digital master gain / level · MID 101",
  121: "Analog monitor gain / level · MID 121",
  102: "UAC record gain · MID 102",
  111: "OTG record gain · MID 111",
  122: "DAC4344 gain · MID 122",
  131: "Internal DAC gain · MID 131",
};
const DM30_ALGORITHM_GROUPS: Array<{
  label: string;
  modules: Array<[number, string]>;
}> = [
  {
    label: "MIC0 chain",
    modules: [
      [9, "Mic amp"], [10, "AFS"], [1, "Denoise"], [2, "Compressor"],
      [3, "EQ"], [4, "Exciter"], [5, "Sibilance EQ"], [6, "Autotune"],
      [7, "Limiter"], [61, "Ducker controller"], [8, "Gain / level"],
    ],
  },
  {
    label: "MIC1 chain",
    modules: [
      [19, "Mic amp"], [20, "AFS"], [11, "Denoise"], [12, "Compressor"],
      [13, "EQ"], [14, "Exciter"], [15, "Sibilance EQ"], [16, "Autotune"],
      [17, "Limiter"], [46, "Ducker actuator"], [18, "Gain / level"],
    ],
  },
  {
    label: "Accompaniment",
    modules: [
      [31, "SFX ducker actuator"], [41, "Input mixer"], [42, "Denoise"],
      [43, "Compressor"], [48, "Vocal removal"], [44, "EQ"], [45, "Pitch"],
      [47, "Gain / level"],
    ],
  },
  {
    label: "Reverb return",
    modules: [[51, "Reverb"], [52, "EQ"], [53, "Gain / level"]],
  },
  {
    label: "Mixers and outputs",
    modules: [
      [71, "MIC0 pan"], [81, "MIC1 pan"], [91, "Main mixer"],
      [101, "Digital master gain"], [111, "OTG record gain"],
      [123, "Monitor mixer"], [121, "Analog monitor gain"], [132, "Mono pan"],
      [131, "Internal DAC gain"], [122, "DAC4344 gain"], [102, "UAC record gain"],
      [161, "BT / AUX mixer"], [162, "BT / AUX ducker"],
      [171, "OTG / UAC mixer"], [172, "OTG / UAC ducker"],
    ],
  },
];

function defaultConfig(): AppConfig {
  return {
    version: 2,
    commandBankName: "DM30",
    transport: "uart",
    serial: {
      portName: "",
      baudRate: 115_200,
      lineEnding: "cr",
    },
    hid: {
      path: "",
    },
    rtt: {
      sessionName: "dut-rtt", probe: "", chip: "", targetYaml: "", elf: "",
      scanAddress: "", autoScan: false, pollMs: 20, protocol: "swd", speedKhz: 1000, allowBorrow: true,
      displayChannel: 0, displayFormat: "text", inputChannel: 0, lineEnding: "lf",
    },
    aria: {
      serial: "", mode: "uart", uart: { portName: "", baudRate: 3_000_000, lineEnding: "cr" },
      rtt: { sessionName: "aria-rtt", probe: "", chip: "", targetYaml: "", elf: "",
        scanAddress: "", autoScan: true, pollMs: 20, protocol: "swd", speedKhz: 100,
        allowBorrow: true, displayChannel: 0, displayFormat: "text", inputChannel: 0, lineEnding: "lf" },
    },
    ui: {
      terminalDark: true,
      receiveFormat: "text",
      splitPercent: 64,
      dm30GainMid: 8,
      dm30GainDb: 0,
      dm30AlgorithmMid: 1,
    },
    slots: [
      ["Power on", "set mid=-2,power=on"],
      ["Report all config", "set mid=-1"],
      [DM30_GAIN_SLOT_NAMES[8], "set mid=8,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[18], "set mid=18,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[47], "set mid=47,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[53], "set mid=53,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[101], "set mid=101,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[121], "set mid=121,rpsw=off,g=0"],
      [DM30_GAIN_SLOT_NAMES[102], "set mid=102,g=0"],
      [DM30_GAIN_SLOT_NAMES[111], "set mid=111,g=0"],
      [DM30_GAIN_SLOT_NAMES[122], "set mid=122,g=0"],
      [DM30_GAIN_SLOT_NAMES[131], "set mid=131,g=0"],
      ["⚠ IN1 32.0 dB setup · MID 9", "set mid=9,sw=on,ch=1,g=0.08,bst=1"],
      ["⚠ IN1 31.9 dB transition · MID 9", "set mid=9,sw=on,ch=1,g=15.87,bst=2"],
    ].map(([name, value], index) => ({
      id: `dm30-slot-${String(index + 1).padStart(2, "0")}`,
      name,
      mode: "text" as const,
      value,
    })),
  };
}

function isTauriRuntime(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

class HushApp {
  private readonly root: HTMLElement;
  private readonly commandHistory = new CommandHistory();
  private config: AppConfig = defaultConfig();
  private activeMode: ConsoleMode = "uart";
  private commandsVisible = false;
  private ariaProbes: AriaProbe[] = [];
  private ariaStatus: AriaStatus | null = null;
  private ariaStatusEpoch = 0;
  private ariaScanEpoch = 0;
  private rttScanEpoch = 0;
  private portScanEpoch = 0;
  private operationBusy = false;
  private sendBusy = false;
  private rttOwner: "aria" | "rtt" | null = null;
  private discovered: RttDiscovery | null = null;

  private get isAria(): boolean { return this.activeMode === "aria"; }
  private get isRttMode(): boolean { return this.activeMode === "rtt" || (this.isAria && this.config.aria.mode === "rtt"); }
  private get serialSettings(): AppConfig["serial"] { return this.isAria ? this.config.aria.uart : this.config.serial; }
  private get rttSettings(): RttSettings { return this.isAria ? this.config.aria.rtt : this.config.rtt; }
  private set rttSettings(value: RttSettings) { if (this.isAria) this.config.aria.rtt = value; else this.config.rtt = value; }
  private get captureSettings(): RttSettings { return this.rttOwner === "aria" ? this.config.aria.rtt : this.config.rtt; }

  private ports: PortInfo[] = [];
  private hidDevices: HidDeviceInfo[] = [];
  private connected = false;
  private serialOwner: "aria" | Transport | null = null;
  private connectionInfo: ConnectionInfo | null = null;
  private transportChannel: Channel<SerialUiEvent> | null = null;
  private receivePaused = false;
  private pauseReason: PauseReason = null;
  private programmaticTerminalScroll = false;
  private pausedText = "";
  private terminalText = "";
  private terminalPendingText = "";
  private terminalNeedsFullRender = false;
  private readonly terminalAnsi = new AnsiRenderer();
  private rxBytes = 0;
  private txBytes = 0;
  private saveTimer: number | undefined;
  private terminalRenderTimer: number | undefined;
  private draggedSlotId: string | null = null;
  private decoder = new TextDecoder("utf-8", { fatal: false });
  private rttConnected = false;
  private rttStatus: RttStatus | null = null;
  private rttChannel: Channel<RttEvent> | null = null;
  private rttProbes: RttProbe[] = [];
  private rttText = "";
  private rttPending = "";
  private rttDisplayPaused = false;
  private rttPauseReason: PauseReason = null;
  private rttRenderTimer: number | undefined;
  private readonly rttAnsi = new AnsiRenderer();
  private readonly rttDecoders = new Map<number, TextDecoder>();

  constructor(root: HTMLElement) {
    this.root = root;
    this.renderShell();
    this.populateDm30AlgorithmOptions();
    this.bindShellEvents();
    this.renderSlots();
    this.applyConfigToControls();
    void this.initialize();
  }

  private element<T extends HTMLElement>(selector: string): T {
    const element = this.root.querySelector<T>(selector);
    if (!element) {
      throw new Error(`Missing UI element: ${selector}`);
    }
    return element;
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <main class="app-shell">
        <header class="connection-toolbar" aria-label="Device connection">
          <div class="brand-lockup" aria-label="Hush">
            <span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i></span>
            <strong>Hush</strong>
            <span id="app-version" class="app-version" title="Hush GUI version">v${packageInfo.version}</span>
          </div>

          <div class="transport-switch" role="group" aria-label="Console mode">
            <button id="transport-uart" class="transport-option active" type="button" data-transport="uart">UART</button>
            <button id="transport-hid" class="transport-option" type="button" data-transport="hid" title="DM30 USB HID · 64-byte reports">USB HID</button>
            <button id="transport-aria" class="transport-option" type="button" data-transport="aria">Aria</button>
            <button id="transport-rtt" class="transport-option" type="button" data-transport="rtt">RTT<span id="rtt-tab-indicator" class="source-indicator" aria-hidden="true"></span></button>
          </div>

          <div class="device-picker">
          <label class="compact-field port-field">
            <span id="device-field-label">Port</span>
            <select id="port-select" aria-label="Device"></select>
          </label>
          <button id="refresh-ports" class="icon-button" type="button" title="Refresh devices" aria-label="Refresh devices">↻</button>

          </div>
          <div class="device-toolbar">
          <label class="compact-field baud-field">
            <span>Baud</span>
            <input id="baud-rate" type="number" min="1" step="1" inputmode="numeric" aria-label="Baud rate" />
          </label>

          <span class="framing-badge" title="8 data bits, no parity, 1 stop bit">8-N-1</span>
          <button id="connect-button" class="primary-button" type="button">Connect</button>

          <div class="toolbar-spacer"></div>
          <div id="connection-status" class="connection-status disconnected" role="status">
            <span class="status-dot" aria-hidden="true"></span>
            <span class="status-label">Disconnected</span>
          </div>
          </div>
          <div class="rtt-toolbar" hidden>
            <span class="rtt-toolbar-label">Shared probe session</span>
            <span class="toolbar-spacer"></span>
            <span class="rtt-connection-status"><span class="status-dot" aria-hidden="true"></span><span id="rtt-status" role="status">Disconnected</span></span>
          </div>
        </header>

        <section class="aria-toolbar" aria-label="Aria connection" hidden>
          <div class="aria-mode-switch" role="group" aria-label="Aria console mode">
            <button id="aria-uart" class="quiet-button" type="button" data-aria-mode="uart">UART</button>
            <button id="aria-rtt" class="quiet-button" type="button" data-aria-mode="rtt">RTT</button>
          </div>
          <span class="aria-toolbar-divider"></span>
          <span id="aria-status" class="aria-status" role="status">Probe not selected</span>
          <span class="aria-route-note">Target pin routing is configured on the board.</span>
        </section>

        <section class="workspace" aria-label="Command workspace">
          <section class="terminal-pane" aria-label="Receive terminal">
            <header class="pane-header">
              <div>
                <h1>Receive</h1>
                <span id="port-detail" class="pane-detail">No device session</span>
              </div>
              <div class="header-actions">
                <label id="receive-format-field" class="receive-format-field" title="Receive display format; changing it clears the display only">
                  <span class="sr-only">UART receive display format</span>
                  <select id="receive-format" aria-label="UART receive display format"><option value="text">Text</option><option value="hex">Hex</option></select>
                </label>
                <button id="toggle-commands" class="quiet-button" type="button" aria-expanded="false" aria-controls="command-pane">Commands</button>
                <button id="pause-receive" class="quiet-button" type="button">Pause display</button>
                <button id="clear-terminal" class="quiet-button" type="button">Clear</button>
                <button id="terminal-theme" class="icon-button" type="button" title="Toggle terminal theme" aria-label="Toggle terminal theme">◐</button>
              </div>
            </header>

            <div id="pause-banner" class="pause-banner" hidden>
              <span id="pause-reason">Display paused</span> · device reads and raw logging continue
              <span id="paused-size"></span>
            </div>

            <pre id="terminal-output" class="terminal-output dark" tabindex="0" aria-label="Device receive output"><span class="terminal-placeholder">Connect a device to begin receiving data.</span></pre>

            <footer class="manual-send-bar">
              <label class="manual-input-wrap">
                <span class="sr-only">Manual command</span>
                <input id="manual-input" type="text" autocomplete="off" spellcheck="false" placeholder="Type a command… (↑/↓ history)" aria-label="Command input; Up and Down browse history" />
              </label>
              <label id="rtt-input-channel-field" hidden>
                <span class="sr-only">RTT input channel</span>
                <select id="rtt-input-channel" aria-label="RTT input channel" title="RTT down channel"></select>
              </label>
              <label class="line-ending-field">
                <span class="sr-only">Line ending</span>
                <select id="line-ending" title="Text line ending" aria-label="Text line ending">
                  <option value="cr">CR</option>
                  <option value="lf">LF</option>
                  <option value="crlf">CRLF</option>
                  <option value="none">None</option>
                </select>
              </label>
              <button id="manual-send" class="send-button" type="button" disabled>Send</button>
            </footer>
          </section>

          <aside id="command-pane" class="command-pane" aria-label="Reusable commands" hidden>
            <header class="pane-header command-header">
              <div class="command-title-block">
                <h1>Commands</h1>
                <div class="bank-meta">
                  <input id="bank-name" class="bank-name" value="DM30" aria-label="Command bank name" />
                  <span aria-hidden="true">·</span>
                  <span id="slot-count" class="pane-detail">12 slots</span>
                </div>
              </div>
              <div class="command-bank-actions">
                <button id="load-bank" class="quiet-button" type="button">Load</button>
                <button id="export-bank" class="quiet-button" type="button">Export</button>
                <button id="add-slot" class="quiet-button add-slot" type="button"><span aria-hidden="true">＋</span> Add</button>
                <button id="close-commands" class="icon-button close-pane" type="button" title="Hide commands" aria-label="Hide commands">×</button>
              </div>
            </header>
            <details id="dm30-quick-controls" class="quick-control-panel">
              <summary>DM30 quick controls</summary>
              <div class="quick-control-bar">
              <button id="silence-uart-reports" class="quick-action-button" type="button" disabled>
                Silence reports
              </button>
              <span class="quick-divider" aria-hidden="true"></span>
              <label class="gain-target">
                <span>Gain</span>
                <select id="gain-mid" aria-label="DM30 gain module">
                  <option value="8">MIC0 · MID 8</option>
                  <option value="18">MIC1 · MID 18</option>
                  <option value="47">Accompaniment · MID 47</option>
                  <option value="53">Reverb wet · MID 53</option>
                  <option value="101">Digital master · MID 101</option>
                  <option value="121">Analog monitor · MID 121</option>
                  <option value="102">UAC record · MID 102</option>
                  <option value="111">OTG record · MID 111</option>
                  <option value="122">DAC4344 · MID 122</option>
                  <option value="131">Internal DAC · MID 131</option>
                </select>
              </label>
              <input id="gain-slider" class="gain-slider" type="range" min="-200" max="0" step="1" value="0" aria-label="DM30 gain in dB" />
              <output id="gain-value" class="gain-value" for="gain-slider">0 dB</output>
              <button id="apply-gain" class="quick-apply-button" type="button" disabled>Apply</button>
              <div class="algorithm-control-row">
                <label class="algorithm-target">
                  <span>Algorithm</span>
                  <select id="algorithm-mid" aria-label="DM30 algorithm module"></select>
                </label>
                <button id="algorithm-off" class="algorithm-toggle off" type="button" disabled>OFF</button>
                <button id="algorithm-on" class="algorithm-toggle on" type="button" disabled>ON</button>
              </div>
              </div>
            </details>
            <div class="slot-column-labels" aria-hidden="true">
              <span></span><span>Mode</span><span>Name & command</span><span></span><span></span>
            </div>
            <div id="command-list" class="command-list"></div>
          </aside>

          <section class="rtt-workspace" aria-label="RTT console" hidden>
            <section class="rtt-console" aria-label="RTT output panel">
              <header class="pane-header rtt-console-header">
                <div><h1>RTT console</h1><span id="rtt-input-hint" class="pane-detail">Connect RTT to use shell input</span></div>
                <div class="header-actions">
                  <button id="rtt-toggle-commands" class="quiet-button" type="button" aria-expanded="false" aria-controls="command-pane">Commands</button>
                  <button id="rtt-open-settings" class="quiet-button" type="button">Configure RTT</button>
                  <button id="rtt-pause-display" class="quiet-button" type="button">Pause display</button>
                  <button id="rtt-clear" class="quiet-button" type="button">Clear</button>
                  <button id="rtt-pause" class="quiet-button" type="button" disabled>Pause capture</button>
                  <button id="rtt-disconnect" class="quiet-button" type="button" hidden>Disconnect</button>
                </div>
              </header>
              <div id="rtt-pause-banner" class="pause-banner" role="status" hidden>
                <span id="rtt-pause-reason">Display paused</span> · RTT capture and raw logging continue
                <span id="rtt-paused-size"></span>
              </div>
              <pre id="rtt-output" class="rtt-output" tabindex="0" aria-label="RTT output"></pre>
              <div id="rtt-empty-state" class="rtt-empty-state">
                <strong>No RTT session</strong>
                <span>Choose a probe and target, then discover RTT automatically or supply an address.</span>
                <button id="rtt-empty-configure" class="primary-button" type="button">Configure RTT</button>
              </div>
              <div class="rtt-share-bar">
                <div class="rtt-share-intro"><strong>Agent access</strong><span>Read-only viewers · loans pause capture</span></div>
                <button id="rtt-copy-agent" class="quiet-button" type="button" disabled title="Copy Agent observation command">Copy observe command</button>
                <label class="rtt-borrow" title="A loan pauses RTT and releases the probe for flashing or debugging. Capture resumes after the loan ends."><input id="rtt-allow-borrow" type="checkbox" /><span>Allow probe loans</span></label>
              </div>
            </section>
            <div id="rtt-dialog-shade" class="rtt-dialog-shade" hidden></div>
            <div id="rtt-settings-dialog" class="rtt-settings-dialog" role="dialog" aria-labelledby="rtt-settings-title">
              <header class="rtt-dialog-header">
                <div><h2 id="rtt-settings-title">RTT connection</h2><span>Choose the target, then connect</span></div>
                <button id="rtt-close-settings" class="icon-button" type="button" aria-label="Close RTT settings">×</button>
              </header>
              <div class="rtt-config">
                <section class="rtt-settings-group">
                  <h2>Target</h2>
                  <label>Probe
                    <span class="rtt-probe-row"><select id="rtt-probe" aria-label="RTT probe"><option value="">Select a probe</option></select><button id="rtt-refresh" class="icon-button" type="button" title="Refresh probes" aria-label="Refresh RTT probes">↻</button></span>
                  </label>
                  <label>Chip<input id="rtt-chip" type="text" spellcheck="false" placeholder="e.g. STAR-MC1" /></label>
                  <label>Firmware ELF
                    <span class="rtt-elf-row"><input id="rtt-elf" type="text" spellcheck="false" placeholder="Matching firmware.elf" /><button id="rtt-browse-elf" class="quiet-button" type="button">Browse…</button></span>
                  </label>
                  <p class="rtt-field-help">Optional for automatic RAM discovery. If provided, use the running firmware's ELF.</p>
                  <label>RTT address mode<select id="rtt-address-mode"><option value="auto">Automatic · ELF, then target RAM</option><option value="manual">Manual address / ELF symbol</option></select></label>
                  <label id="rtt-manual-address">Control block address<input id="rtt-address" type="text" spellcheck="false" placeholder="0x… or use ELF symbol" /></label>
                  <div class="rtt-discovery-row"><button id="rtt-discover" class="quiet-button" type="button">Discover address</button><output id="rtt-discovery" role="status">No address discovered</output></div>
                  <details id="rtt-advanced" class="rtt-advanced"><summary>Advanced target options</summary>
                    <div class="rtt-advanced-fields">
                      <label>Target YAML<input id="rtt-yaml" type="text" spellcheck="false" placeholder="Optional target description" /></label>

                      <div class="rtt-field-pair">
                        <label>Protocol<select id="rtt-protocol"><option value="swd">SWD</option><option value="jtag">JTAG</option></select></label>
                        <label>Speed kHz<input id="rtt-speed" type="number" min="1" /></label>
                      </div>
                    </div>
                  </details>
                </section>
                <section class="rtt-settings-group">
                  <h2>Session</h2>
                  <label>Polling interval ms<input id="rtt-poll" type="number" min="1" max="1000" /></label>
                  <label>Name<input id="rtt-session" type="text" spellcheck="false" /></label>
                  <div class="rtt-field-pair">
                    <label>Channel<select id="rtt-channel"><option value="0">0</option></select></label>
                    <label>Display<select id="rtt-format"><option value="text">Text</option><option value="bytes">Byte count</option></select></label>
                  </div>
                </section>
              </div>
              <footer class="rtt-connect-bar">
                <button id="rtt-connect" class="primary-button" type="button">Connect RTT</button>
                <span id="rtt-connect-hint">Select a probe, chip, and matching ELF.</span>
                <span id="rtt-connect-error" role="alert" hidden></span>
              </footer>
            </div>
          </section>
        </section>

        <footer class="status-bar">
          <div class="traffic-stats">
            <span>RX <strong id="rx-count">0 B</strong></span>
            <span>TX <strong id="tx-count">0 B</strong></span>
          </div>
          <div id="activity-message" class="activity-message" role="status">Ready</div>
          <button id="log-path" class="log-path" type="button" title="Raw receive log path">Raw log starts when connected</button>
          <span id="rtt-log-note" hidden>RTT raw bytes saved per channel</span>
        </footer>
      </main>
    `;
  }

  private bindShellEvents(): void {
    this.element<HTMLButtonElement>("#toggle-commands").addEventListener("click", () => {
      this.setCommandsVisible(!this.commandsVisible);
    });
    this.element<HTMLButtonElement>("#rtt-toggle-commands").addEventListener("click", () => {
      this.setCommandsVisible(!this.commandsVisible);
    });
    this.element<HTMLSelectElement>("#rtt-input-channel").addEventListener("change", (event) => {
      this.rttSettings.inputChannel = Number((event.currentTarget as HTMLSelectElement).value);
      this.updateSendControls();
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#close-commands").addEventListener("click", () => {
      this.setCommandsVisible(false);
    });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".transport-option")) {
      button.addEventListener("click", () => { void this.selectMode(button.dataset.transport as ConsoleMode); });
    }
    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-aria-mode]")) {
      button.addEventListener("click", () => {
        if (this.operationBusy || this.connected || (this.rttConnected && this.rttOwner === "aria")) return;
        this.config.aria.mode = button.dataset.ariaMode as "uart" | "rtt";
        this.discovered = null;
        this.applyConfigToControls(); this.updateAriaControls(); this.scheduleSave();
        void this.switchAriaPins();
      });
    }
    this.element<HTMLButtonElement>("#rtt-discover").addEventListener("click", () => { void this.discoverRtt(); });
    this.element<HTMLButtonElement>("#refresh-ports").addEventListener("click", () => {
      void this.refreshPorts();
    });
    this.element<HTMLButtonElement>("#connect-button").addEventListener("click", () => {
      void (this.connected ? this.disconnect() : this.connect());
    });
    this.element<HTMLButtonElement>("#rtt-refresh").addEventListener("click", () => { void this.refreshRttProbes(); });
    this.element<HTMLButtonElement>("#rtt-browse-elf").addEventListener("click", async () => {
      if (!isTauriRuntime()) return;
      try {
        const path = await invoke<string | null>("choose_rtt_elf");
        if (!path) return;
        this.element<HTMLInputElement>("#rtt-elf").value = path;
        this.discovered = null;
        this.readRttConfig();
        this.scheduleSave();
        if (this.rttStatus?.state === "needsImage") {
          await invoke("set_rtt_elf", { path });
          await this.refreshRttStatus();
        }
      } catch (error) {
        const message = this.element<HTMLElement>("#rtt-connect-error");
        message.textContent = `Could not select ELF: ${String(error)}`;
        message.hidden = false;
      }
    });
    this.element<HTMLButtonElement>("#rtt-open-settings").addEventListener("click", () => this.openRttDialog());
    this.element<HTMLButtonElement>("#rtt-empty-configure").addEventListener("click", () => this.openRttDialog());
    this.element<HTMLButtonElement>("#rtt-close-settings").addEventListener("click", () => this.closeRttDialog());
    this.element<HTMLElement>("#rtt-dialog-shade").addEventListener("click", () => this.closeRttDialog());
    this.element<HTMLElement>("#rtt-settings-dialog").addEventListener("keydown", (event) => {
      const dialog = event.currentTarget as HTMLElement;
      if (!dialog.hasAttribute("data-fallback")) return;
      if (event.key === "Escape") {
        event.preventDefault();
        this.closeRttDialog();
      } else if (event.key === "Tab") {
        const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), summary")]
          .filter((element) => element.getClientRects().length > 0);
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (first && last && event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (first && last && !event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });
    this.element<HTMLButtonElement>("#rtt-connect").addEventListener("click", () => {
      void (this.rttConnected ? this.disconnectRtt() : this.connectRtt());
    });
    this.element<HTMLButtonElement>("#rtt-disconnect").addEventListener("click", () => { void this.disconnectRtt(); });
    this.element<HTMLButtonElement>("#rtt-pause").addEventListener("click", () => { void this.toggleRttCapture(); });
    this.element<HTMLButtonElement>("#rtt-pause-display").addEventListener("click", () => {
      this.setRttDisplayPaused(!this.rttDisplayPaused, "manual");
    });
    this.element<HTMLButtonElement>("#rtt-clear").addEventListener("click", () => {
      this.clearRttDisplay();
      this.showActivity("RTT display cleared. Raw logs were not changed.");
    });
    const rttOutput = this.element<HTMLElement>("#rtt-output");
    rttOutput.addEventListener("wheel", (event) => {
      if (event.deltaY < 0 && !this.rttDisplayPaused) this.setRttDisplayPaused(true, "scroll");
    }, { passive: true });
    rttOutput.addEventListener("scroll", () => {
      const distance = rttOutput.scrollHeight - rttOutput.scrollTop - rttOutput.clientHeight;
      if (distance > 24 && !this.rttDisplayPaused) this.setRttDisplayPaused(true, "scroll");
      else if (distance <= 24 && this.rttPauseReason === "scroll") this.setRttDisplayPaused(false, null);
    });
    this.element<HTMLButtonElement>("#rtt-copy-agent").addEventListener("click", () => {
      const cmd = `hush rtt observe ${this.rttSettings.sessionName} --channel ${this.rttSettings.displayChannel}`;
      void navigator.clipboard.writeText(cmd).then(() => this.showActivity("Agent RTT command copied."));
    });
    for (const field of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(".rtt-config input, .rtt-config select, #rtt-allow-borrow")) {
      field.addEventListener("input", () => {
        this.element<HTMLElement>("#rtt-connect-error").hidden = true;
        this.discovered = null;
        this.readRttConfig();
        this.scheduleSave();
      });
      field.addEventListener("change", () => {
        this.element<HTMLElement>("#rtt-connect-error").hidden = true;
        this.discovered = null;
        this.readRttConfig();
        this.scheduleSave();
        if (field.id === "rtt-channel") {
          this.clearRttDisplay();
        }
        if (field.id === "rtt-elf" && this.rttStatus?.state === "needsImage") {
          void invoke("set_rtt_elf", { path: this.rttSettings.elf })
            .catch((e) => this.showActivity(`RTT ELF update failed: ${String(e)}`, true));
        }
      });
    }
    this.element<HTMLInputElement>("#baud-rate").addEventListener("change", (event) => {
      const value = Number((event.currentTarget as HTMLInputElement).value);
      if (Number.isFinite(value) && value > 0) {
        this.serialSettings.baudRate = Math.floor(value);
        this.scheduleSave();
      }
    });
    this.element<HTMLSelectElement>("#port-select").addEventListener("change", (event) => {
      const value = (event.currentTarget as HTMLSelectElement).value;
      if (this.operationBusy || this.connected || this.rttConnected) return;
      if (this.isAria) {
        this.config.aria.serial = value;
        this.bindAriaSelection();
        void this.switchAriaPins();
      } else if (this.config.transport === "uart") {
        this.serialSettings.portName = value;
      } else {
        this.config.hid.path = value;
      }
      this.scheduleSave();
      this.updateConnectionControls();
    });
    this.element<HTMLSelectElement>("#line-ending").addEventListener("change", (event) => {
      const value = (event.currentTarget as HTMLSelectElement).value as LineEnding;
      if (this.isRttMode) this.rttSettings.lineEnding = value;
      else this.serialSettings.lineEnding = value;
      this.updateSendControls();
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#pause-receive").addEventListener("click", () => {
      this.toggleReceivePause();
    });
    const terminalOutput = this.element<HTMLElement>("#terminal-output");
    terminalOutput.addEventListener(
      "wheel",
      (event) => {
        if (event.deltaY < 0 && !this.receivePaused) {
          this.setReceivePaused(true, "scroll");
        }
      },
      { passive: true },
    );
    terminalOutput.addEventListener("scroll", () => {
      if (this.programmaticTerminalScroll) return;
      const distanceFromBottom =
        terminalOutput.scrollHeight - terminalOutput.scrollTop - terminalOutput.clientHeight;
      if (distanceFromBottom > 24 && !this.receivePaused) {
        this.setReceivePaused(true, "scroll");
      } else if (distanceFromBottom <= 24 && this.pauseReason === "scroll") {
        this.setReceivePaused(false, null);
      }
    });
    this.element<HTMLSelectElement>("#receive-format").addEventListener("change", (event) => {
      this.config.ui.receiveFormat = (event.currentTarget as HTMLSelectElement).value === "hex" ? "hex" : "text";
      this.decoder = new TextDecoder("utf-8", { fatal: false });
      this.clearTerminalDisplay();
      this.scheduleSave();
      this.showActivity(`UART display set to ${this.config.ui.receiveFormat === "hex" ? "Hex" : "Text"}. Display cleared; raw log was not changed.`);
    });
    this.element<HTMLButtonElement>("#clear-terminal").addEventListener("click", () => {
      this.clearTerminalDisplay();
      this.showActivity("Display cleared. Raw log was not changed.");
    });
    this.element<HTMLButtonElement>("#terminal-theme").addEventListener("click", () => {
      this.config.ui.terminalDark = !this.config.ui.terminalDark;
      this.applyTerminalTheme();
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#manual-send").addEventListener("click", () => {
      void this.sendManual();
    });
    this.element<HTMLInputElement>("#manual-input").addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
        event.preventDefault();
        const input = event.currentTarget as HTMLInputElement;
        const recalled = this.commandHistory.navigate(
          event.key === "ArrowUp" ? "previous" : "next", input.value,
        );
        if (recalled !== null) {
          input.value = recalled;
          input.setSelectionRange(recalled.length, recalled.length);
          this.updateConnectionControls();
        }
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        void this.sendManual();
      }
    });
    this.element<HTMLInputElement>("#manual-input").addEventListener("input", () => {
      this.updateConnectionControls();
    });
    this.element<HTMLButtonElement>("#add-slot").addEventListener("click", () => {
      this.addSlot();
    });
    this.element<HTMLInputElement>("#bank-name").addEventListener("input", (event) => {
      this.config.commandBankName = (event.currentTarget as HTMLInputElement).value;
      this.updateDm30QuickControls();
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#load-bank").addEventListener("click", () => {
      void this.loadCommandBank();
    });
    this.element<HTMLButtonElement>("#export-bank").addEventListener("click", () => {
      void this.exportCommandBank();
    });
    this.element<HTMLButtonElement>("#silence-uart-reports").addEventListener("click", () => {
      void this.silenceDm30UartReports();
    });
    this.element<HTMLSelectElement>("#gain-mid").addEventListener("change", (event) => {
      this.config.ui.dm30GainMid = Number((event.currentTarget as HTMLSelectElement).value);
      this.syncGainSliderFromSlot();
      this.scheduleSave();
    });
    this.element<HTMLInputElement>("#gain-slider").addEventListener("input", (event) => {
      this.config.ui.dm30GainDb = Number((event.currentTarget as HTMLInputElement).value);
      this.updateGainControl();
      this.updateSelectedGainSlot();
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#apply-gain").addEventListener("click", () => {
      void this.applyDm30Gain();
    });
    this.element<HTMLSelectElement>("#algorithm-mid").addEventListener("change", (event) => {
      this.config.ui.dm30AlgorithmMid = Number((event.currentTarget as HTMLSelectElement).value);
      this.scheduleSave();
    });
    this.element<HTMLButtonElement>("#algorithm-off").addEventListener("click", () => {
      void this.setDm30Algorithm(false);
    });
    this.element<HTMLButtonElement>("#algorithm-on").addEventListener("click", () => {
      void this.setDm30Algorithm(true);
    });
    this.element<HTMLButtonElement>("#log-path").addEventListener("click", () => {
      if (this.connectionInfo?.logPath) {
        void navigator.clipboard.writeText(this.connectionInfo.logPath);
        this.showActivity("Raw log path copied.");
      }
    });
  }

  private setCommandsVisible(visible: boolean): void {
    this.commandsVisible = visible;
    this.element<HTMLElement>("#command-pane").hidden = !visible;
    this.element<HTMLElement>(".workspace").classList.toggle("commands-open", visible);
    for (const id of ["#toggle-commands", "#rtt-toggle-commands"]) {
      const toggle = this.element<HTMLButtonElement>(id);
      toggle.classList.toggle("active", visible);
      toggle.setAttribute("aria-expanded", String(visible));
      toggle.textContent = visible ? "Hide commands" : "Commands";
    }
  }

  private openRttDialog(): void {
    const dialog = this.element<HTMLElement>("#rtt-settings-dialog");
    if (dialog.hasAttribute("open")) return;
    // Use an ARIA dialog with a keyboard focus trap and a pointer shade.
    dialog.setAttribute("open", "");
    dialog.setAttribute("data-fallback", "");
    this.element<HTMLElement>("#rtt-dialog-shade").hidden = false;
    this.element<HTMLButtonElement>("#rtt-close-settings").focus();
  }

  private closeRttDialog(): void {
    const dialog = this.element<HTMLElement>("#rtt-settings-dialog");
    if (!dialog.hasAttribute("open")) return;
    dialog.removeAttribute("open");
    dialog.removeAttribute("data-fallback");
    this.element<HTMLElement>("#rtt-dialog-shade").hidden = true;
    this.element<HTMLButtonElement>("#rtt-open-settings").focus();
  }

  private async initialize(): Promise<void> {
    if (!isTauriRuntime()) {
      this.showActivity("Browser preview · device backend unavailable");
      this.renderPortOptions();
      return;
    }

    try {
      const version = await getVersion();
      this.element<HTMLElement>("#app-version").textContent = `v${version}`;
    } catch (error) {
      console.warn("Could not read installed Hush version", error);
    }

    try {
      this.config = await invoke<AppConfig>("load_app_config");
      this.config.transport ??= "uart";
      this.activeMode = this.config.consoleMode ?? this.config.transport;
      this.config.hid ??= { path: "" };
      this.config.ui.receiveFormat = this.config.ui.receiveFormat === "hex" ? "hex" : "text";
      this.config.rtt = { ...defaultConfig().rtt, ...this.config.rtt };
      this.config.aria = { ...defaultConfig().aria, ...this.config.aria };
      this.config.aria.uart = { ...defaultConfig().aria.uart, ...this.config.aria.uart };
      this.config.aria.rtt = { ...defaultConfig().aria.rtt, ...this.config.aria.rtt };
      if (!Array.isArray(this.config.slots) || this.config.slots.length === 0) {
        this.config.slots = defaultConfig().slots;
      }
      const migratedNames = this.migrateDm30FriendlyNames();
      const addedReproCommands = this.ensureDm30ReproCommands();
      this.renderSlots();
      this.applyConfigToControls();
      if (migratedNames || addedReproCommands) this.scheduleSave();
    } catch (error) {
      this.showActivity(String(error), true);
    }
    await this.refreshPorts();
    await this.refreshRttProbes();
    if (!this.isAria) await this.refreshAriaProbes();
    window.setInterval(() => { if (this.rttConnected) void this.refreshRttStatus(); }, 2000);
  }


  private async selectMode(mode: ConsoleMode): Promise<void> {
    if (this.operationBusy) return;
    if (this.connected && mode !== this.serialOwner && mode !== "rtt") return;
    if (this.rttConnected && ((mode === "aria" && this.rttOwner !== "aria") || (mode === "rtt" && this.rttOwner === "aria"))) return;
    this.closeRttDialog();
    this.activeMode = mode;
    this.config.consoleMode = mode;
    if (mode === "uart" || mode === "hid") this.config.transport = mode;
    if (mode === "aria") { this.config.transport = "uart"; this.bindAriaSelection(); }
    this.discovered = null;
    this.applyConfigToControls(); this.scheduleSave();
    await this.refreshPorts();
    if (mode === "aria") await this.switchAriaPins();
  }

  private selectedAria(): AriaProbe | undefined { return this.ariaProbes.find((p) => p.serial === this.config.aria.serial); }

  private bindAriaSelection(): void {
    const probe = this.selectedAria();
    this.config.aria.rtt.probe = probe?.selector ?? "";
    if (probe && !probe.ports.some((p) => p.portName === this.config.aria.uart.portName)) this.config.aria.uart.portName = probe.ports.length === 1 ? probe.ports[0].portName : "";
    if (!probe) this.config.aria.uart.portName = "";
    this.ariaStatusEpoch++;
    this.ariaStatus = null; this.discovered = null;
    if (this.isAria) this.applyConfigToControls();
    this.updateAriaControls();
  }

  private async refreshAriaProbes(): Promise<void> {
    if (!isTauriRuntime()) { this.updateAriaControls(); return; }
    const epoch = ++this.ariaScanEpoch;
    try {
      const probes = await invoke<AriaProbe[]>("aria_probes");
      if (epoch !== this.ariaScanEpoch) return;
      this.ariaProbes = probes;
      const connection = this.connectionInfo;
      if (this.serialOwner === "aria" && connection?.probeSerial) {
        const connectedProbe = probes.find(p => p.serial === connection.probeSerial);
        this.refreshSerialProbeLabel(connectedProbe?.probeLabel);
      }
      if (!this.config.aria.serial && this.ariaProbes.length === 1) this.config.aria.serial = this.ariaProbes[0].serial;
      this.bindAriaSelection(); await this.refreshAriaStatus(); this.scheduleSave();
    } catch (error) {
      if (epoch !== this.ariaScanEpoch) return;
      this.ariaProbes = [];
      this.bindAriaSelection();
      this.showActivity(`Aria discovery failed: ${String(error)}`, true);
    }
  }

  private async refreshAriaStatus(): Promise<void> {
    const serial = this.config.aria.serial;
    const epoch = this.ariaStatusEpoch;
    if (!isTauriRuntime() || !serial) return;
    try {
      const status = await invoke<AriaStatus>("aria_status", { serial });
      if (this.config.aria.serial !== serial || this.ariaStatusEpoch !== epoch) return;
      this.ariaStatus = status;
    } catch (error) {
      if (this.config.aria.serial !== serial || this.ariaStatusEpoch !== epoch) return;
      this.ariaStatus = null; if (this.isAria) this.showActivity(`Aria status failed: ${String(error)}`, true);
    }
    this.updateAriaControls();
  }

  private updateAriaControls(): void {
    if (this.isAria) this.renderPortOptions();
    for (const button of this.root.querySelectorAll<HTMLButtonElement>("[data-aria-mode]")) {
      const active = button.dataset.ariaMode === this.config.aria.mode;
      button.classList.toggle("active", active); button.setAttribute("aria-pressed", String(active));
      button.disabled = this.operationBusy || this.connected || (this.rttConnected && this.rttOwner === "aria");
    }
    const label = this.element<HTMLElement>("#aria-status");
    const probe = this.selectedAria();
    const status = this.operationBusy ? "Connecting / switching…" : this.ariaStatus
      ? `Probe ${this.ariaStatus.mode.toUpperCase()} · ${this.ariaStatus.firmware}${this.ariaStatus.pending || this.ariaStatus.dtr ? " · in use" : ""}`
      : this.config.aria.serial ? "Probe state unknown" : "Probe not selected";
    label.textContent = probe?.probeLabel ? `${probe.probeLabel} · ${status}` : status;
    label.title = probe?.serial ?? "";
    if (this.isAria) this.element<HTMLButtonElement>("#refresh-ports").disabled = this.operationBusy;
    this.element<HTMLSelectElement>("#rtt-probe").disabled = this.isAria || this.rttConnected || this.operationBusy;
    this.element<HTMLSelectElement>("#rtt-protocol").disabled = this.isAria || this.rttConnected || this.operationBusy;
  }

  private async switchAriaPins(): Promise<void> {
    if (!this.isAria || this.operationBusy || this.connected || this.rttConnected || !isTauriRuntime() || !this.selectedAria()) return;
    const serial = this.config.aria.serial;
    const mode = this.config.aria.mode === "uart" ? "uart" : "swd";
    this.ariaStatusEpoch++;
    this.operationBusy = true; this.applyTransportControls(); this.updateConnectionControls();
    try {
      this.ariaStatus = await invoke<AriaStatus>("aria_set_mode", { serial, mode });
      if (this.ariaStatus.mode !== mode || this.ariaStatus.pending || this.ariaStatus.result !== "ok") throw new Error("Probe mode readback mismatch");
      const probe = this.selectedAria();
      const name = probe?.probeLabel ? `Aria ${probe.probeLabel}` : "Aria";
      this.showActivity(`${name} ${this.ariaStatus.mode.toUpperCase()} verified. Target pin routing is configured on the board.`);
    } catch (error) { this.ariaStatus = null; this.showActivity(`Aria switch failed: ${String(error)}`, true); }
    finally { this.operationBusy = false; this.applyTransportControls(); this.updateConnectionControls(); }
  }

  private buildRttConfig(): Record<string, unknown> {
    const r = this.rttSettings;
    const scanStart = !r.autoScan && r.scanAddress ? Number(r.scanAddress) : null;
    if (scanStart !== null && (!Number.isSafeInteger(scanStart) || scanStart < 0)) throw new Error("RTT address must be a valid integer");
    if (!Number.isInteger(r.pollMs) || r.pollMs < 1 || r.pollMs > 1000) throw new Error("Polling interval must be 1 to 1000 ms");
    return { sessionName: r.sessionName, probe: r.probe, chip: r.chip,
      targetYaml: r.targetYaml || null, elf: r.elf || null, scanStart, autoScan: r.autoScan,
      pollMs: r.pollMs, protocol: this.isAria ? "swd" : r.protocol, speedKhz: r.speedKhz, allowBorrow: r.allowBorrow };
  }

  private async discoverRtt(): Promise<void> {
    if (this.operationBusy || this.rttConnected) return;
    this.readRttConfig(); this.operationBusy = true; this.updateRttControls(); this.applyTransportControls();
    this.element<HTMLElement>("#rtt-discovery").textContent = "Discovering…";
    try {
      this.discovered = await invoke<RttDiscovery>("discover_rtt", { config: this.buildRttConfig(), ariaSerial: this.isAria ? this.config.aria.serial : null });
      this.showActivity(`RTT found at 0x${this.discovered.address.toString(16)} · ${this.discovered.source}`);
    } catch (error) {
      this.discovered = null;
      const message = this.element<HTMLElement>("#rtt-connect-error"); message.hidden = false;
      message.textContent = `Discovery failed: ${String(error)}. Check SWD wiring and target pin routing.`;
    } finally { this.operationBusy = false; this.updateRttControls(); this.applyTransportControls(); void this.refreshAriaStatus(); }
  }

  private applyConfigToControls(): void {
    this.element<HTMLSelectElement>("#receive-format").value = this.config.ui.receiveFormat;
    this.applyRttConfig();
    this.element<HTMLInputElement>("#baud-rate").value = String(this.serialSettings.baudRate);
    this.element<HTMLSelectElement>("#line-ending").value = this.serialSettings.lineEnding;
    this.element<HTMLInputElement>("#bank-name").value = this.config.commandBankName;
    this.element<HTMLSelectElement>("#gain-mid").value = String(this.config.ui.dm30GainMid);
    this.element<HTMLInputElement>("#gain-slider").value = String(this.config.ui.dm30GainDb);
    this.element<HTMLSelectElement>("#algorithm-mid").value = String(
      this.config.ui.dm30AlgorithmMid,
    );
    this.updateGainControl();
    this.updateDm30QuickControls();
    this.applyTerminalTheme();
    this.applyTransportControls();
    this.renderPortOptions();
    this.updateConnectionControls();
  }

  private applyRttConfig(): void {
    const rtt = this.rttSettings;
    const values: Record<string, string> = {
      "rtt-session": rtt.sessionName, "rtt-chip": rtt.chip,
      "rtt-yaml": rtt.targetYaml, "rtt-elf": rtt.elf,
      "rtt-address": rtt.scanAddress, "rtt-address-mode": rtt.autoScan ? "auto" : "manual", "rtt-poll": String(rtt.pollMs), "rtt-speed": String(rtt.speedKhz),
      "rtt-protocol": rtt.protocol, "rtt-channel": String(rtt.displayChannel),
      "rtt-format": rtt.displayFormat,
    };
    for (const [id, value] of Object.entries(values)) {
      const field = this.element<HTMLInputElement | HTMLSelectElement>(`#${id}`);
      field.value = value;
    }
    this.element<HTMLInputElement>("#rtt-allow-borrow").checked = rtt.allowBorrow;
    this.element<HTMLDetailsElement>("#rtt-advanced").open =
      !!(rtt.targetYaml || rtt.scanAddress || rtt.protocol === "jtag");
    this.renderRttProbes();
    this.updateRttControls();
  }

  private readRttConfig(): void {
    const val = (id: string) => this.element<HTMLInputElement | HTMLSelectElement>(`#${id}`).value.trim();
    this.rttSettings = {
      sessionName: val("rtt-session"), probe: val("rtt-probe"), chip: val("rtt-chip"),
      targetYaml: val("rtt-yaml"), elf: val("rtt-elf"), scanAddress: val("rtt-address"),
      autoScan: val("rtt-address-mode") === "auto", pollMs: Number(val("rtt-poll")),
      protocol: val("rtt-protocol") as "swd" | "jtag",
      speedKhz: Number(val("rtt-speed")) || 1000,
      allowBorrow: this.element<HTMLInputElement>("#rtt-allow-borrow").checked,
      displayChannel: Number(val("rtt-channel")) || 0,
      displayFormat: val("rtt-format") as "text" | "bytes",
      inputChannel: this.rttSettings.inputChannel,
      lineEnding: this.rttSettings.lineEnding,
    };
    this.updateRttControls();
  }

  private async refreshRttProbes(): Promise<void> {
    if (!isTauriRuntime()) return;
    const epoch = ++this.rttScanEpoch;
    try {
      const probes = await invoke<RttProbe[]>("rtt_probes");
      if (epoch !== this.rttScanEpoch) return;
      this.rttProbes = probes;
      this.renderRttProbes();
    } catch (error) {
      if (epoch === this.rttScanEpoch) this.showActivity(`RTT probe scan failed: ${String(error)}`, true);
    }
  }

  private renderRttProbes(): void {
    const select = this.element<HTMLSelectElement>("#rtt-probe");
    select.replaceChildren();
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = isTauriRuntime() && this.rttProbes.length === 0
      ? "No probes found"
      : "Select a probe";
    select.append(empty);
    if (this.rttSettings.probe && !this.rttProbes.some((p) => p.selector === this.rttSettings.probe)) {
      const stale = document.createElement("option");
      stale.value = this.rttSettings.probe;
      stale.textContent = `${this.rttSettings.probe} · unavailable`;
      select.append(stale);
    }
    for (const probe of this.rttProbes) {
      const option = document.createElement("option");
      option.value = probe.selector;
      option.textContent = probe.displayName;
      option.title = `${probe.displayName} · ${probe.selector}`;
      select.append(option);
    }
    select.value = this.rttSettings.probe;
  }

  private updateRttControls(): void {
    const state = this.rttStatus?.state ?? "stopped";
    const hasTarget = !!(this.rttSettings.autoScan || this.rttSettings.elf || this.rttSettings.scanAddress);
    const ready = !!(this.rttSettings.sessionName && this.rttSettings.probe && this.rttSettings.chip && hasTarget);
    this.element<HTMLElement>("#rtt-manual-address").hidden = this.rttSettings.autoScan;
    this.element<HTMLButtonElement>("#rtt-discover").disabled = !ready || this.rttConnected || this.operationBusy || !isTauriRuntime();
    this.element<HTMLElement>("#rtt-discovery").textContent = this.discovered ? `0x${this.discovered.address.toString(16)} · ${this.discovered.source}` : "No address discovered";
    const connect = this.element<HTMLButtonElement>("#rtt-connect");
    connect.textContent = this.rttConnected ? "Disconnect RTT" : "Connect RTT";
    connect.disabled = this.rttConnected
      ? state === "leased" || state === "releasing"
      : !ready || !isTauriRuntime();
    connect.disabled ||= this.operationBusy;
    connect.classList.toggle("disconnect-button", this.rttConnected);
    const hint = this.element<HTMLElement>("#rtt-connect-hint");
    hint.textContent = !isTauriRuntime()
      ? "Open the desktop app to connect a probe."
      : this.rttConnected
        ? state === "leased" || state === "releasing"
          ? "Probe is on loan. Disconnect after it is returned."
          : "RTT keeps capturing when another console mode is selected."
        : !this.rttSettings.probe
          ? "Select a probe to continue."
          : !this.rttSettings.chip
            ? "Enter the target chip to continue."
            : !hasTarget
              ? "Choose an ELF, enable automatic discovery, or enter an address."
              : !this.rttSettings.sessionName
                ? "Name the session to continue."
                : "Ready to connect. Agents can observe this session.";
    this.element<HTMLButtonElement>("#rtt-copy-agent").disabled = !this.rttConnected;
    this.element<HTMLButtonElement>("#rtt-browse-elf").disabled = !isTauriRuntime();
    const pause = this.element<HTMLButtonElement>("#rtt-pause");
    pause.textContent = this.rttConnected && state === "stopped" ? "Resume capture" : "Pause capture";
    pause.disabled = !this.rttConnected || state === "leased" || state === "releasing" || state === "needsImage";
    for (const field of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement>(".rtt-config input, .rtt-config select, #rtt-allow-borrow")) {
      if (field.id !== "rtt-channel" && field.id !== "rtt-format" && field.id !== "rtt-elf") {
        field.disabled = this.rttConnected || this.operationBusy || (this.isAria && (field.id === "rtt-probe" || field.id === "rtt-protocol"));
      }
    }
  }

  private async connectRtt(): Promise<void> {
    if (!isTauriRuntime()) return;
    if (this.operationBusy) return;
    this.readRttConfig();
    const r = this.rttSettings;
    this.operationBusy = true; this.applyTransportControls();
    const channel = new Channel<RttEvent>();
    channel.onmessage = (event) => this.handleRttEvent(event);
    this.rttChannel = channel;
    const button = this.element<HTMLButtonElement>("#rtt-connect");
    button.disabled = true;
    try {
      this.rttOwner = this.isAria ? "aria" : "rtt";
      this.rttStatus = await invoke<RttStatus>("connect_rtt", {
        config: this.buildRttConfig(), ariaSerial: this.isAria ? this.config.aria.serial : null, onEvent: channel,
      });
      this.rttConnected = true;
      this.clearRttDisplay();
      this.setRttDisplayPaused(false, null);
      this.updateRttStatus();
      this.closeRttDialog();
      this.element<HTMLElement>("#rtt-connect-error").hidden = true;
      const probeLabel = this.rttStatus.probeLabel;
      const sessionLabel = probeLabel ? `${r.sessionName} (${probeLabel})` : r.sessionName;
      this.showActivity(`RTT session ${sessionLabel} opened. Agent observation is available.`);
      this.scheduleSave();
    } catch (error) {
      this.rttChannel = null;
      this.showActivity(`RTT connect failed: ${String(error)}`, true);
      const message = this.element<HTMLElement>("#rtt-connect-error");
      message.textContent = `Connection failed: ${String(error)}`;
      message.hidden = false;
    } finally { this.operationBusy = false; this.updateRttControls(); this.updateAriaControls(); this.applyTransportControls(); void this.refreshAriaStatus(); }
  }

  private async disconnectRtt(): Promise<void> {
    try {
      await invoke("disconnect_rtt");
      this.rttConnected = false;
      this.rttOwner = null;
      this.rttStatus = null;
      if (this.rttChannel) this.rttChannel.onmessage = () => undefined;
      this.rttChannel = null;
      this.updateRttStatus();
    } catch (error) { this.showActivity(`RTT disconnect failed: ${String(error)}`, true); }
    this.updateRttControls(); this.updateAriaControls(); this.applyTransportControls();
  }

  private async toggleRttCapture(): Promise<void> {
    try {
      this.rttStatus = await invoke<RttStatus>(this.rttStatus?.state === "stopped" ? "resume_rtt" : "pause_rtt");
      this.updateRttStatus();
    } catch (error) { this.showActivity(`RTT control failed: ${String(error)}`, true); }
  }

  private async refreshRttStatus(): Promise<void> {
    try {
      this.rttStatus = await invoke<RttStatus | null>("rtt_status");
      this.updateRttStatus();
    } catch { /* Window may be closing. */ }
  }

  private updateRttStatus(): void {
    const status = this.rttStatus;
    if (status?.address !== null && status?.address !== undefined) this.discovered = { address: status.address, source: status.addressSource ?? "RTT", channels: [] };
    const label = this.element<HTMLElement>("#rtt-status");
    const state = status
      ? status.borrower
        ? `${status.state} · ${status.borrower} · ${status.reason ?? "probe operation"}`
        : `${status.state} · ${status.observers} Agent viewer${status.observers === 1 ? "" : "s"}`
      : "Disconnected";
    label.textContent = status?.probeLabel ? `${status.probeLabel} · ${state}` : state;
    label.title = status?.probeLabel ? `${label.textContent} · ${status.probe}` : label.textContent;
    this.element<HTMLElement>("#rtt-empty-state").hidden =
      this.rttConnected || this.rttText.length > 0;
    const loaned = status?.state === "leased" || status?.state === "releasing";
    const rttConnection = this.element<HTMLElement>(".rtt-connection-status");
    rttConnection.classList.toggle("connected", this.rttConnected && status?.state === "live");
    rttConnection.classList.toggle("loaned", loaned);
    const indicator = this.element<HTMLElement>("#rtt-tab-indicator");
    indicator.classList.toggle("active", this.rttConnected && !loaned);
    indicator.classList.toggle("loaned", loaned);
    indicator.title = status?.probeLabel ? label.title : "";
    const disconnect = this.element<HTMLButtonElement>("#rtt-disconnect");
    disconnect.hidden = !this.rttConnected;
    disconnect.disabled = loaned;
    this.updateRttControls();
    this.updateSendControls();
  }

  private handleRttEvent(event: RttEvent): void {
    if (event.kind === "tx") {
      if (event.message === "agent" && event.dataBase64) {
        const bytes = Uint8Array.from(atob(event.dataBase64), c => c.charCodeAt(0));
        this.appendRttText(`\n[TX · Agent · RTT down ${event.channel}] ${new TextDecoder().decode(bytes)}\n`);
      }
      return;
    }
    if (event.kind === "channel" && event.channel !== null) {
      const select = this.element<HTMLSelectElement>("#rtt-channel");
      if (![...select.options].some((o) => o.value === String(event.channel))) {
        const option = document.createElement("option");
        option.value = String(event.channel);
        option.textContent = `${event.channel}${event.message ? ` · ${event.message}` : ""}`;
        select.append(option);
      }
      select.value = String(this.captureSettings.displayChannel);
      return;
    }
    if (event.kind === "data" && event.channel === this.captureSettings.displayChannel && event.dataBase64) {
      const binary = atob(event.dataBase64);
      if (this.captureSettings.displayFormat === "bytes") {
        this.appendRttText(`[${new Date(event.timeMs).toLocaleTimeString()}] ${binary.length} bytes · channel ${event.channel}\n`);
      } else {
        let decoder = this.rttDecoders.get(event.channel);
        if (!decoder) { decoder = new TextDecoder(); this.rttDecoders.set(event.channel, decoder); }
        const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
        this.appendRttText(decoder.decode(bytes, { stream: true }));
      }
      return;
    }
    if (event.kind !== "data") {
      this.appendRttText(`\n[Hush RTT] ${event.kind}${event.message ? ` · ${event.message}` : ""}\n`);
      void this.refreshRttStatus();
    }
  }

  private appendRttText(text: string): void {
    this.rttPending += text;
    if (this.rttDisplayPaused) {
      this.rttPending = this.rttPending.slice(-150_000);
      this.updateRttPauseBanner();
      return;
    }
    this.scheduleRttRender();
  }

  private setRttDisplayPaused(paused: boolean, reason: PauseReason): void {
    this.rttDisplayPaused = paused;
    this.rttPauseReason = paused ? reason : null;
    if (paused && this.rttRenderTimer !== undefined) {
      window.clearTimeout(this.rttRenderTimer);
      this.rttRenderTimer = undefined;
    }
    const button = this.element<HTMLButtonElement>("#rtt-pause-display");
    button.textContent = paused ? "Resume display" : "Pause display";
    button.classList.toggle("active", paused);
    this.updateRttPauseBanner();
    if (!paused) this.scheduleRttRender();
  }

  private updateRttPauseBanner(): void {
    this.element<HTMLElement>("#rtt-pause-banner").hidden = !this.rttDisplayPaused;
    this.element<HTMLElement>("#rtt-pause-reason").textContent =
      this.rttPauseReason === "scroll" ? "Scrolled up · display paused" : "Display paused";
    this.element<HTMLElement>("#rtt-paused-size").textContent = this.rttDisplayPaused
      ? `· ${this.formatBytes(new Blob([this.rttPending]).size)} buffered for display (latest 150k characters)`
      : "";
  }

  private clearRttDisplay(): void {
    if (this.rttRenderTimer !== undefined) window.clearTimeout(this.rttRenderTimer);
    this.rttRenderTimer = undefined;
    this.rttText = "";
    this.rttPending = "";
    this.rttAnsi.reset();
    this.element<HTMLElement>("#rtt-output").replaceChildren();
    // Clearing removes the scrollback; manual pauses remain under user control.
    if (this.rttPauseReason === "scroll") this.setRttDisplayPaused(false, null);
    this.updateRttPauseBanner();
    this.updateRttStatus();
  }

  private scheduleRttRender(): void {
    if (this.rttDisplayPaused) return;
    if (this.rttRenderTimer !== undefined) return;
    this.rttRenderTimer = window.setTimeout(() => {
      this.rttRenderTimer = undefined;
      const fullText = this.rttText + this.rttPending;
      const trimmed = fullText.length > 150_000;
      this.rttText = fullText.slice(-150_000);
      const pending = this.rttPending;
      this.rttPending = "";
      const output = this.element<HTMLElement>("#rtt-output");
      if (trimmed) {
        output.replaceChildren();
        this.rttAnsi.reset();
        this.rttAnsi.append(output, this.rttText);
      } else {
        this.rttAnsi.append(output, pending);
      }
      output.scrollTop = output.scrollHeight;
      this.element<HTMLElement>("#rtt-empty-state").hidden = this.rttConnected || this.rttText.length > 0;
    }, 100);
  }

  private applyTransportControls(): void {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".transport-option")) {
      const mode = button.dataset.transport as ConsoleMode;
      const active = mode === this.activeMode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
      button.disabled = this.operationBusy || (this.connected && mode !== this.serialOwner && mode !== "rtt") ||
        (this.rttConnected && ((mode === "aria" && this.rttOwner !== "aria") || (mode === "rtt" && this.rttOwner === "aria")));
    }
    const rttMode = this.isRttMode;
    this.element<HTMLElement>(".aria-toolbar").hidden = !this.isAria;
    this.element<HTMLElement>(".device-toolbar").hidden = rttMode;
    this.element<HTMLElement>(".device-picker").hidden = rttMode && !this.isAria;
    this.element<HTMLElement>(".rtt-toolbar").hidden = !rttMode;
    this.element<HTMLElement>(".rtt-workspace").hidden = !rttMode;
    this.element<HTMLElement>(".workspace").classList.toggle("rtt-mode", rttMode);
    const sendBar = this.element<HTMLElement>(".manual-send-bar");
    const sendParent = this.element<HTMLElement>(rttMode ? ".rtt-console" : ".terminal-pane");
    if (sendBar.parentElement !== sendParent) {
      if (rttMode) sendParent.insertBefore(sendBar, this.element<HTMLElement>(".rtt-share-bar"));
      else sendParent.append(sendBar);
    }
    this.element<HTMLElement>("#rtt-input-channel-field").hidden = !rttMode;
    this.element<HTMLSelectElement>("#line-ending").value = rttMode ? this.rttSettings.lineEnding : this.serialSettings.lineEnding;
    this.updateDm30QuickControls();
    this.updateSendControls();
    this.element<HTMLElement>(".app-shell").classList.toggle("rtt-active", rttMode);
    this.element<HTMLElement>(".app-shell").classList.toggle("aria-active", this.isAria);
    this.element<HTMLElement>("#rtt-log-note").hidden = !rttMode;
    const isUart = this.config.transport === "uart";
    this.element<HTMLElement>("#receive-format-field").hidden = !isUart;
    this.element<HTMLElement>("#device-field-label").textContent = this.isAria ? "Aria" : isUart ? "Port" : "HID";
    this.element<HTMLElement>(".baud-field").hidden = !isUart;
    this.element<HTMLElement>(".framing-badge").hidden = !isUart;
    this.updateAriaControls();
  }

  private migrateDm30FriendlyNames(): boolean {
    if (this.config.commandBankName.trim().toUpperCase() !== "DM30") return false;
    let changed = false;
    for (const slot of this.config.slots) {
      if (!slot.id.startsWith("dm30-slot-") || !/^MID \d+ · gain/i.test(slot.name)) continue;
      const match = slot.value.match(/^set\s+mid=(\d+)(?:,|$)/i);
      const friendlyName = match ? DM30_GAIN_SLOT_NAMES[Number(match[1])] : undefined;
      if (friendlyName && friendlyName !== slot.name) {
        slot.name = friendlyName;
        changed = true;
      }
    }
    return changed;
  }

  private ensureDm30ReproCommands(): boolean {
    if (this.config.commandBankName.trim().toUpperCase() !== "DM30") return false;
    const required: Array<[string, string, string]> = [
      [
        "dm30-repro-in1-32",
        "⚠ IN1 32.0 dB setup · MID 9",
        "set mid=9,sw=on,ch=1,g=0.08,bst=1",
      ],
      [
        "dm30-repro-in1-31-9",
        "⚠ IN1 31.9 dB transition · MID 9",
        "set mid=9,sw=on,ch=1,g=15.87,bst=2",
      ],
    ];
    let changed = false;
    for (const [id, name, value] of required) {
      if (this.config.slots.some((slot) => slot.value.trim().toLowerCase() === value.toLowerCase())) {
        continue;
      }
      this.config.slots.push({ id, name, mode: "text", value });
      changed = true;
    }
    return changed;
  }

  private applyTerminalTheme(): void {
    this.element<HTMLElement>("#terminal-output").classList.toggle(
      "dark",
      this.config.ui.terminalDark,
    );
  }

  private async refreshPorts(): Promise<void> {
    if (!isTauriRuntime()) {
      this.renderPortOptions();
      return;
    }
    const refresh = this.element<HTMLButtonElement>("#refresh-ports");
    const epoch = ++this.portScanEpoch;
    refresh.classList.add("spinning");
    try {
      if (this.isAria) {
        await this.refreshAriaProbes();
        return;
      }
      if (this.config.transport === "uart") {
        const ports = await invoke<PortInfo[]>("serial_ports");
        if (epoch !== this.portScanEpoch) return;
        this.ports = ports;
        const connection = this.connectionInfo;
        if (this.serialOwner === "uart" && connection?.probeSerial) {
          const connectedPort = ports.find(p =>
            p.portName === connection.displayName && p.serialNumber === connection.probeSerial,
          );
          this.refreshSerialProbeLabel(connectedPort?.probeLabel);
        }
        const saved = this.serialSettings.portName;
        if (saved.startsWith("/dev/tty.")) {
          const callout = saved.replace("/dev/tty.", "/dev/cu.");
          if (this.ports.some((port) => port.portName === callout)) {
            this.serialSettings.portName = callout;
            this.scheduleSave();
          }
        }
        if (saved && !this.ports.some((port) => port.portName === saved)) {
          if (!this.serialSettings.portName.startsWith("/dev/cu.")) {
            this.serialSettings.portName = "";
          }
        }
        if (!this.isAria && !this.serialSettings.portName && this.ports.length === 1) {
          this.serialSettings.portName = this.ports[0].portName;
        }
        this.showActivity(
          this.ports.length === 0
            ? "No serial devices found."
            : `${this.ports.length} serial ${this.ports.length === 1 ? "device" : "devices"} found.`,
        );
      } else {
        const devices = await invoke<HidDeviceInfo[]>("hid_devices");
        if (epoch !== this.portScanEpoch) return;
        this.hidDevices = devices;
        if (
          this.config.hid.path &&
          !this.hidDevices.some((device) => device.path === this.config.hid.path)
        ) {
          this.config.hid.path = "";
        }
        if (!this.config.hid.path && this.hidDevices.length === 1) {
          this.config.hid.path = this.hidDevices[0].path;
          this.scheduleSave();
        }
        this.showActivity(
          this.hidDevices.length === 0
            ? "No DM30 USB HID found. The unit must already be powered and enumerated."
            : `${this.hidDevices.length} DM30 USB HID ${this.hidDevices.length === 1 ? "interface" : "interfaces"} found.`,
        );
      }
      this.renderPortOptions();
      this.updateConnectionControls();
    } catch (error) {
      if (epoch === this.portScanEpoch) this.showActivity(`Device scan failed: ${String(error)}`, true);
    } finally {
      if (epoch === this.portScanEpoch) refresh.classList.remove("spinning");
    }
  }

  private renderPortOptions(): void {
    const select = this.element<HTMLSelectElement>("#port-select");
    select.replaceChildren();
    if (this.isAria) {
      select.append(new Option(this.ariaProbes.length ? "Select Aria probe" : "No Aria probes found", ""));
      for (const probe of this.ariaProbes) {
        const ports = probe.ports.map((p) => p.portName).join(", ");
        const label = `${probe.displayName} · ${ports || "No UART port"}`;
        const option = new Option(label, probe.serial);
        option.title = label;
        select.add(option);
      }
      select.value = this.config.aria.serial;
      select.disabled = this.operationBusy || this.connected || this.rttConnected;
      return;
    }
    const placeholder = document.createElement("option");
    placeholder.value = "";
    const isUart = this.config.transport === "uart";
    const devices = isUart ? this.ports : this.hidDevices;
    placeholder.textContent = isTauriRuntime()
      ? devices.length === 0
        ? isUart ? "No serial devices" : "No DM30 USB HID"
        : isUart ? "Select a serial port" : "Select DM30 USB HID"
      : "Tauri runtime required";
    select.append(placeholder);

    for (const device of devices) {
      const option = document.createElement("option");
      option.value = isUart
        ? (device as PortInfo).portName
        : (device as HidDeviceInfo).path;
      option.textContent = device.displayName;
      option.title = device.displayName;
      select.append(option);
    }
    select.value = isUart ? this.serialSettings.portName : this.config.hid.path;
    select.disabled = this.connected;
  }

  private async connect(): Promise<void> {
    if (!isTauriRuntime()) {
      this.showActivity("Run the Tauri app to connect a device.", true);
      return;
    }
    const selectedPath = this.config.transport === "uart"
      ? this.serialSettings.portName
      : this.config.hid.path;
    if (!selectedPath) {
      this.showActivity(
        this.config.transport === "uart"
          ? "Select a serial port before connecting."
          : "Select the DM30 USB HID interface before connecting.",
        true,
      );
      return;
    }

    const channel = new Channel<SerialUiEvent>();
    channel.onmessage = (event) => this.handleSerialEvent(event);
    this.transportChannel = channel;
    if (this.operationBusy) return;
    this.operationBusy = true;
    this.setConnectingState(true); this.applyTransportControls();
    try {
      this.connectionInfo = this.config.transport === "uart"
        ? await invoke<ConnectionInfo>("connect_serial", {
            settings: {
              portName: this.serialSettings.portName,
              baudRate: this.serialSettings.baudRate,
              dataBits: 8,
              stopBits: 1,
              parity: "none",
              flowControl: "none",
            },
            ariaSerial: this.isAria ? this.config.aria.serial : null,
            onEvent: channel,
          })
        : await invoke<ConnectionInfo>("connect_hid", {
            path: this.config.hid.path,
            onEvent: channel,
          });
      this.connected = true;
      this.serialOwner = this.isAria ? "aria" : this.config.transport;
      this.updateConnectionControls();
      this.updateConnectionStatus();
      this.element<HTMLElement>("#port-detail").textContent = this.serialConnectionLabel(this.connectionInfo.detail);
      this.element<HTMLButtonElement>("#log-path").textContent = this.connectionInfo.logPath;
      this.appendTerminal(
        `[Hush] Connected via ${this.connectionInfo.transport.toUpperCase()} · ${this.serialConnectionLabel(this.connectionInfo.displayName)}\n`,
      );
      this.showActivity(
        this.connectionInfo.transport === "uart"
          ? this.connectionInfo.probeLabel
            ? `Serial port connected · ${this.connectionInfo.probeLabel}.`
            : "Serial port connected."
          : "DM30 USB HID connected · commands use report ID 1.",
      );
      this.scheduleSave();
    } catch (error) {
      this.transportChannel = null;
      this.showActivity(`Connect failed: ${String(error)}`, true);
    } finally {
      this.operationBusy = false; this.updateConnectionControls(); this.updateAriaControls(); void this.refreshAriaStatus();
      this.setConnectingState(false);
    }
  }

  private async disconnect(): Promise<void> {
    if (!isTauriRuntime()) return;
    this.setConnectingState(true);
    try {
      await invoke(this.config.transport === "uart" ? "disconnect_serial" : "disconnect_hid");
    } catch (error) {
      this.showActivity(`Disconnect failed: ${String(error)}`, true);
    } finally {
      this.markDisconnected(
        this.config.transport === "uart" ? "Serial port disconnected." : "USB HID disconnected.",
      );
      this.setConnectingState(false);
    }
  }

  private handleSerialEvent(event: SerialUiEvent): void {
    switch (event.kind) {
      case "rx": {
        const bytes = new Uint8Array(event.bytes);
        this.rxBytes += bytes.byteLength;
        const text = this.config.transport === "uart" && this.config.ui.receiveFormat === "hex"
          ? formatHexBytes(bytes)
          : this.decoder.decode(bytes, { stream: true });
        this.appendTerminal(text);
        this.updateTrafficStats();
        break;
      }
      case "error":
        this.showActivity(`${this.transportLabel()} read error: ${event.message}`, true);
        break;
      case "disconnected":
        if (this.connected) {
          this.markDisconnected(`The ${this.transportLabel()} session ended.`);
        }
        break;
    }
  }

  private markDisconnected(message: string): void {
    this.connected = false;
    this.serialOwner = null;
    if (this.transportChannel) {
      this.transportChannel.onmessage = () => undefined;
    }
    this.transportChannel = null;
    this.connectionInfo = null;
    this.updateConnectionControls();
    this.updateConnectionStatus();
    this.element<HTMLElement>("#port-detail").textContent = "No device session";
    this.appendTerminal(`\n[Hush] ${message}\n`);
    this.showActivity(message);
  }

  private transportLabel(): string {
    return this.config.transport === "uart" ? "UART" : "USB HID";
  }

  private setConnectingState(connecting: boolean): void {
    const button = this.element<HTMLButtonElement>("#connect-button");
    button.disabled = connecting;
    button.textContent = connecting ? "Working…" : this.connected ? "Disconnect" : "Connect";
  }

  private serialConnectionLabel(detail: string): string {
    const info = this.connectionInfo;
    return info?.probeLabel && info.probeSerial ? `${info.probeLabel} · ${info.probeSerial} · ${detail}` : detail;
  }

  private refreshSerialProbeLabel(label?: string): void {
    const info = this.connectionInfo;
    if (!info || info.probeLabel === label) return;
    info.probeLabel = label;
    this.updateConnectionStatus();
    this.element<HTMLElement>("#port-detail").textContent = this.serialConnectionLabel(info.detail);
  }

  private updateConnectionStatus(): void {
    const status = this.element<HTMLElement>("#connection-status");
    status.classList.toggle("connected", this.connected);
    status.classList.toggle("disconnected", !this.connected);
    const label = this.connectionInfo?.probeLabel;
    status.querySelector<HTMLElement>(".status-label")!.textContent = this.connected
      ? label ? `Connected · ${label}` : "Connected"
      : "Disconnected";
  }

  private updateConnectionControls(): void {
    this.applyTransportControls();
    this.renderPortOptions();
    const connect = this.element<HTMLButtonElement>("#connect-button");
    connect.textContent = this.connected ? "Disconnect" : "Connect";
    connect.classList.toggle("disconnect-button", this.connected);
    const selectedDevice = this.config.transport === "uart"
      ? this.serialSettings.portName
      : this.config.hid.path;
    connect.disabled = this.operationBusy || (!this.connected && (!selectedDevice || (this.isAria && !this.config.aria.serial)));
    this.element<HTMLInputElement>("#baud-rate").disabled = this.connected || this.operationBusy;
    this.updateSendControls();
  }

  private rttInputUnavailable(): string | null {
    if (!this.rttConnected) return "Connect RTT to use shell input";
    if (this.rttStatus?.state !== "live" || this.rttStatus.borrower) return `Shell input unavailable · RTT ${this.rttStatus?.state ?? "disconnected"}`;
    if (!(this.rttStatus.downChannels ?? []).some(ch => ch.number === this.rttSettings.inputChannel)) return "Target has no selected RTT down channel";
    return null;
  }

  private updateSendControls(): void {
    const rtt = this.isRttMode;
    const channels = this.rttStatus?.downChannels ?? [];
    const channelSelect = this.element<HTMLSelectElement>("#rtt-input-channel");
    channelSelect.replaceChildren();
    for (const channel of channels) {
      const option = document.createElement("option");
      option.value = String(channel.number);
      option.textContent = `Down ${channel.number}${channel.name ? ` · ${channel.name}` : ""}`;
      channelSelect.append(option);
    }
    if (rtt && channels.length && !channels.some(ch => ch.number === this.rttSettings.inputChannel)) {
      this.rttSettings.inputChannel = channels[0].number;
    }
    channelSelect.value = String(this.rttSettings.inputChannel);
    channelSelect.disabled = this.sendBusy || this.rttStatus?.state !== "live" || !channels.length;
    const unavailable = rtt ? this.rttInputUnavailable() : this.connected ? null : `Connect ${this.transportLabel()} to send`;
    const ready = !unavailable && !this.sendBusy;
    this.element<HTMLElement>("#rtt-input-hint").textContent = unavailable ?? `Shell input · RTT down channel ${this.rttSettings.inputChannel}`;
    const manualInput = this.element<HTMLInputElement>("#manual-input");
    manualInput.placeholder = rtt ? "RTT shell command… (↑/↓ history)" : "Type a command… (↑/↓ history)";
    manualInput.title = unavailable ?? "Enter to send; Up and Down browse history";
    this.element<HTMLButtonElement>("#manual-send").disabled =
      !ready || (!manualInput.value.trim() && !(rtt && this.rttSettings.lineEnding !== "none"));
    for (const button of this.root.querySelectorAll<HTMLButtonElement>(".slot-send")) {
      const row = button.closest<HTMLElement>(".command-row");
      const value = row?.querySelector<HTMLInputElement>(".slot-value")?.value ?? "";
      const hidPowerUnsupported =
        !rtt && this.config.transport === "hid" && this.isDm30PowerCommand(value);
      button.disabled = !ready || value.trim().length === 0 || hidPowerUnsupported;
      button.title = hidPowerUnsupported
        ? "Power on is UART/shell only; USB HID exists after the unit is powered"
        : unavailable ?? (rtt ? `Send via RTT down channel ${this.rttSettings.inputChannel}` : `Send via ${this.transportLabel()}`);
      row?.classList.toggle("transport-unsupported", hidPowerUnsupported);
    }
    this.element<HTMLButtonElement>("#silence-uart-reports").disabled = !this.connected;
    this.element<HTMLButtonElement>("#apply-gain").disabled = !this.connected;
    this.element<HTMLButtonElement>("#algorithm-off").disabled = !this.connected;
    this.element<HTMLButtonElement>("#algorithm-on").disabled = !this.connected;
  }

  private isDm30PowerCommand(value: string): boolean {
    const normalized = value.toLowerCase();
    return normalized.includes("mid=-2") && normalized.includes("power=");
  }

  private renderSlots(): void {
    const list = this.element<HTMLElement>("#command-list");
    list.replaceChildren();

    for (const slot of this.config.slots) {
      const row = document.createElement("div");
      row.className = "command-row";
      row.dataset.slotId = slot.id;
      row.draggable = true;

      const handle = document.createElement("button");
      handle.type = "button";
      handle.className = "drag-handle";
      handle.textContent = "⠿";
      handle.title = "Drag to reorder";
      handle.setAttribute("aria-label", `Reorder ${slot.name}`);

      const mode = document.createElement("button");
      mode.type = "button";
      mode.className = `mode-toggle ${slot.mode}`;
      mode.textContent = slot.mode === "hex" ? "HEX" : "TXT";
      mode.title = slot.mode === "hex" ? "Send exact hexadecimal bytes" : "Send text with line ending";
      mode.addEventListener("click", () => {
        slot.mode = slot.mode === "text" ? "hex" : "text";
        mode.className = `mode-toggle ${slot.mode}`;
        mode.textContent = slot.mode === "hex" ? "HEX" : "TXT";
        mode.title = slot.mode === "hex" ? "Send exact hexadecimal bytes" : "Send text with line ending";
        value.placeholder = slot.mode === "hex" ? "13 00 FF 88" : "app info version";
        this.scheduleSave();
      });

      const fields = document.createElement("div");
      fields.className = "slot-fields";
      const name = document.createElement("input");
      name.className = "slot-name";
      name.value = slot.name;
      name.placeholder = "Command name";
      name.setAttribute("aria-label", "Command name");
      name.addEventListener("input", () => {
        slot.name = name.value;
        handle.setAttribute("aria-label", `Reorder ${slot.name || "command"}`);
        this.scheduleSave();
      });
      const value = document.createElement("input");
      value.className = "slot-value";
      value.value = slot.value;
      value.placeholder = slot.mode === "hex" ? "13 00 FF 88" : "app info version";
      value.spellcheck = false;
      value.autocomplete = "off";
      value.setAttribute("aria-label", `${slot.name} content`);
      value.addEventListener("input", () => {
        slot.value = value.value;
        row.classList.remove("invalid");
        this.updateConnectionControls();
        this.scheduleSave();
      });
      value.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          void this.sendSlot(slot, row);
        }
      });
      fields.append(name, value);

      const send = document.createElement("button");
      send.type = "button";
      send.className = "slot-send";
      send.textContent = "Send";
      send.addEventListener("click", () => void this.sendSlot(slot, row));

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-slot";
      remove.textContent = "×";
      remove.title = "Delete slot";
      remove.setAttribute("aria-label", `Delete ${slot.name}`);
      remove.addEventListener("click", () => this.removeSlot(slot.id));

      row.addEventListener("dragstart", (event) => {
        this.draggedSlotId = slot.id;
        row.classList.add("dragging");
        event.dataTransfer?.setData("text/plain", slot.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      });
      row.addEventListener("dragend", () => {
        this.draggedSlotId = null;
        row.classList.remove("dragging");
      });
      row.addEventListener("dragover", (event) => {
        event.preventDefault();
        row.classList.add("drop-target");
      });
      row.addEventListener("dragleave", () => row.classList.remove("drop-target"));
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        row.classList.remove("drop-target");
        const sourceId = this.draggedSlotId ?? event.dataTransfer?.getData("text/plain") ?? "";
        this.moveSlot(sourceId, slot.id);
      });

      row.append(handle, mode, fields, send, remove);
      list.append(row);
    }

    const count = this.config.slots.length;
    this.element<HTMLElement>("#slot-count").textContent = `${count} ${count === 1 ? "slot" : "slots"}`;
    this.updateConnectionControls();
  }

  private addSlot(): void {
    const index = this.config.slots.length + 1;
    this.config.slots.push({
      id: crypto.randomUUID(),
      name: `Command ${String(index).padStart(2, "0")}`,
      mode: "text",
      value: "",
    });
    this.renderSlots();
    this.scheduleSave();
    const rows = this.root.querySelectorAll<HTMLElement>(".command-row");
    rows[rows.length - 1]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  private removeSlot(id: string): void {
    const slot = this.config.slots.find((candidate) => candidate.id === id);
    if (!slot) return;
    if (slot.value.trim() && !window.confirm(`Delete “${slot.name}”?`)) return;
    this.config.slots = this.config.slots.filter((candidate) => candidate.id !== id);
    this.renderSlots();
    this.scheduleSave();
  }

  private moveSlot(sourceId: string, targetId: string): void {
    if (!sourceId || sourceId === targetId) return;
    const sourceIndex = this.config.slots.findIndex((slot) => slot.id === sourceId);
    const targetIndex = this.config.slots.findIndex((slot) => slot.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const [slot] = this.config.slots.splice(sourceIndex, 1);
    this.config.slots.splice(targetIndex, 0, slot);
    this.renderSlots();
    this.scheduleSave();
  }

  private async sendSlot(slot: CommandSlot, row: HTMLElement): Promise<void> {
    if (!slot.value.trim()) return;
    row.classList.remove("invalid");
    const rtt = this.isRttMode;
    try {
      const count = await this.send(slot.mode, slot.value);
      this.appendSentText(`\n[TX · ${slot.name || "Command"}] ${this.txPreview(slot.mode, slot.value)}\n`, rtt);
      row.classList.add("sent");
      window.setTimeout(() => row.classList.remove("sent"), 500);
      this.showActivity(`${slot.name || "Command"} sent · ${count} B`);
    } catch (error) {
      row.classList.add("invalid");
      this.showActivity(String(error), true);
    }
  }

  private async sendManual(): Promise<void> {
    const input = this.element<HTMLInputElement>("#manual-input");
    const command = input.value;
    const rtt = this.isRttMode;
    if (!command.trim() && !(rtt && this.rttSettings.lineEnding !== "none")) return;
    try {
      const count = await this.send("text", command);
      this.commandHistory.record(command);
      this.appendSentText(`\n[TX] ${command}\n`, rtt);
      if (input.value === command) input.value = "";
      this.updateConnectionControls();
      this.showActivity(`Manual command sent · ${count} B`);
    } catch (error) {
      this.showActivity(String(error), true);
    }
  }

  private async loadCommandBank(): Promise<void> {
    if (!isTauriRuntime()) {
      this.showActivity("Command bank dialogs require the Tauri app.", true);
      return;
    }
    try {
      const bank = await invoke<CommandBank | null>("import_command_bank");
      if (!bank) return;
      if (
        this.config.slots.some((slot) => slot.value.trim()) &&
        !window.confirm(
          `Replace the current “${this.config.commandBankName}” command bank with “${bank.name}”?`,
        )
      ) {
        return;
      }
      this.config.commandBankName = bank.name;
      this.config.slots = bank.slots;
      this.element<HTMLInputElement>("#bank-name").value = bank.name;
      this.renderSlots();
      this.updateDm30QuickControls();
      this.scheduleSave();
      this.showActivity(`Loaded “${bank.name}” · ${bank.slots.length} slots`);
    } catch (error) {
      this.showActivity(`Load failed: ${String(error)}`, true);
    }
  }

  private async exportCommandBank(): Promise<void> {
    if (!isTauriRuntime()) {
      this.showActivity("Command bank dialogs require the Tauri app.", true);
      return;
    }
    const name = this.config.commandBankName.trim();
    if (!name) {
      this.showActivity("Name the command bank before exporting it.", true);
      this.element<HTMLInputElement>("#bank-name").focus();
      return;
    }
    const bank: CommandBank = {
      format: "hush-command-bank",
      version: 1,
      name,
      slots: this.config.slots,
    };
    try {
      const path = await invoke<string | null>("export_command_bank", { bank });
      if (path) this.showActivity(`Exported “${name}” to ${path}`);
    } catch (error) {
      this.showActivity(`Export failed: ${String(error)}`, true);
    }
  }

  private updateDm30QuickControls(): void {
    const isDm30 = this.config.commandBankName.trim().toUpperCase() === "DM30";
    this.element<HTMLElement>("#dm30-quick-controls").hidden = !isDm30 || this.isRttMode;
  }

  private populateDm30AlgorithmOptions(): void {
    const select = this.element<HTMLSelectElement>("#algorithm-mid");
    select.replaceChildren();
    for (const group of DM30_ALGORITHM_GROUPS) {
      const optionGroup = document.createElement("optgroup");
      optionGroup.label = group.label;
      for (const [mid, name] of group.modules) {
        const option = document.createElement("option");
        option.value = String(mid);
        option.textContent = `${name} · MID ${mid}`;
        optionGroup.append(option);
      }
      select.append(optionGroup);
    }
  }

  private dm30AlgorithmName(mid: number): string {
    for (const group of DM30_ALGORITHM_GROUPS) {
      const module = group.modules.find(([candidate]) => candidate === mid);
      if (module) return module[1];
    }
    return `MID ${mid}`;
  }

  private updateGainControl(): void {
    const gain = Math.max(-200, Math.min(0, this.config.ui.dm30GainDb));
    this.config.ui.dm30GainDb = gain;
    this.element<HTMLInputElement>("#gain-slider").value = String(gain);
    this.element<HTMLOutputElement>("#gain-value").value = `${gain} dB`;
  }

  private syncGainSliderFromSlot(): void {
    const mid = this.config.ui.dm30GainMid;
    const slot = this.config.slots.find((candidate) =>
      new RegExp(`^set\\s+mid=${mid}(?:,|$)`, "i").test(candidate.value.trim()),
    );
    const match = slot?.value.match(/(?:^|,)g=(-?\d+)(?:,|$)/i);
    if (match) this.config.ui.dm30GainDb = Number(match[1]);
    this.updateGainControl();
  }

  private updateSelectedGainSlot(): void {
    const mid = this.config.ui.dm30GainMid;
    const gain = this.config.ui.dm30GainDb;
    const slot = this.config.slots.find((candidate) =>
      new RegExp(`^set\\s+mid=${mid}(?:,|$)`, "i").test(candidate.value.trim()),
    );
    if (!slot || !/(?:^|,)g=-?\d+(?:,|$)/i.test(slot.value)) return;
    slot.value = slot.value.replace(/((?:^|,)g=)-?\d+(?=,|$)/i, `$1${gain}`);
    const row = this.root.querySelector<HTMLElement>(`[data-slot-id="${CSS.escape(slot.id)}"]`);
    const input = row?.querySelector<HTMLInputElement>(".slot-value");
    if (input) input.value = slot.value;
  }

  private async silenceDm30UartReports(): Promise<void> {
    const commands = [8, 18, 47, 53, 101, 121].map((mid) => `set mid=${mid},rpsw=off`);
    const button = this.element<HTMLButtonElement>("#silence-uart-reports");
    button.disabled = true;
    try {
      const result = await invoke<BatchSendResult>("send_batch", {
        request: {
          transport: this.config.transport,
          commands,
          lineEnding: this.serialSettings.lineEnding,
          delayMs: 20,
        },
      });
      this.txBytes += result.byteCount;
      this.updateTrafficStats();
      this.appendTerminal(
        `\n[TX · Silence UART reports] ${result.commandCount} commands · ${result.byteCount} B\n`,
      );
      this.showActivity(`UART reports disabled · ${result.commandCount} commands sent`);
    } catch (error) {
      this.showActivity(`Silence reports failed: ${String(error)}`, true);
    } finally {
      button.disabled = !this.connected;
    }
  }

  private async applyDm30Gain(): Promise<void> {
    const mid = this.config.ui.dm30GainMid;
    const gain = this.config.ui.dm30GainDb;
    const button = this.element<HTMLButtonElement>("#apply-gain");
    button.disabled = true;
    try {
      const command = `set mid=${mid},g=${gain}`;
      const count = await this.send("text", command);
      this.appendTerminal(`\n[TX · Gain] ${command}\n`);
      this.showActivity(`MID ${mid} gain set to ${gain} dB · ${count} B`);
    } catch (error) {
      this.showActivity(`Gain send failed: ${String(error)}`, true);
    } finally {
      button.disabled = !this.connected;
    }
  }

  private async setDm30Algorithm(enabled: boolean): Promise<void> {
    const mid = this.config.ui.dm30AlgorithmMid;
    const state = enabled ? "on" : "off";
    const name = this.dm30AlgorithmName(mid);
    const offButton = this.element<HTMLButtonElement>("#algorithm-off");
    const onButton = this.element<HTMLButtonElement>("#algorithm-on");
    offButton.disabled = true;
    onButton.disabled = true;
    try {
      const command = `set mid=${mid},sw=${state}`;
      const count = await this.send("text", command);
      this.appendTerminal(`\n[TX · Algorithm] ${command}\n`);
      this.showActivity(`${name} · MID ${mid} switched ${state.toUpperCase()} · ${count} B`);
    } catch (error) {
      this.showActivity(`Algorithm switch failed: ${String(error)}`, true);
    } finally {
      offButton.disabled = !this.connected;
      onButton.disabled = !this.connected;
    }
  }

  private async send(mode: PayloadMode, value: string): Promise<number> {
    if (!isTauriRuntime()) throw new Error("Device backend is unavailable in browser preview.");
    if (this.sendBusy) throw new Error("A command is already being sent.");
    const rtt = this.isRttMode;
    if (rtt && this.rttInputUnavailable()) throw new Error(this.rttInputUnavailable()!);
    this.sendBusy = true;
    this.updateSendControls();
    try {
      const count = await invoke<number>(rtt ? "send_rtt_payload" : "send_payload", {
        request: {
          ...(rtt ? { channel: this.rttSettings.inputChannel } : { transport: this.config.transport }),
          mode,
          value,
          lineEnding: rtt ? this.rttSettings.lineEnding : this.serialSettings.lineEnding,
        },
      });
      this.txBytes += count;
      this.updateTrafficStats();
      return count;
    } finally { this.sendBusy = false; this.updateSendControls(); }
  }

  private appendSentText(text: string, rtt: boolean): void {
    if (rtt) this.appendRttText(text);
    else this.appendTerminal(text);
  }

  private txPreview(mode: PayloadMode, value: string): string {
    return mode === "hex" ? value.trim().toUpperCase() : value;
  }

  private clearTerminalDisplay(): void {
    this.terminalText = "";
    this.pausedText = "";
    this.terminalPendingText = "";
    this.terminalNeedsFullRender = true;
    this.terminalAnsi.reset();
    if (this.terminalRenderTimer !== undefined) {
      window.cancelAnimationFrame(this.terminalRenderTimer);
      this.terminalRenderTimer = undefined;
    }
    this.updateTerminal();
    this.updatePauseBanner();
  }

  private toggleReceivePause(): void {
    if (this.receivePaused) {
      this.setReceivePaused(false, null);
    } else {
      this.setReceivePaused(true, "manual");
    }
  }

  private setReceivePaused(paused: boolean, reason: PauseReason): void {
    if (paused === this.receivePaused && (!paused || reason === this.pauseReason)) return;

    if (paused) {
      if (this.terminalRenderTimer !== undefined) {
        window.cancelAnimationFrame(this.terminalRenderTimer);
        this.terminalRenderTimer = undefined;
        this.updateTerminal(false);
      }
      this.receivePaused = true;
      this.pauseReason = reason;
    } else {
      this.receivePaused = false;
      this.pauseReason = null;
      if (this.pausedText) {
        const pending = this.pausedText;
        this.pausedText = "";
        this.appendTerminal(pending);
      } else {
        this.scheduleTerminalRender();
      }
    }

    const button = this.element<HTMLButtonElement>("#pause-receive");
    button.textContent = this.receivePaused ? "Resume display" : "Pause display";
    button.classList.toggle("active", this.receivePaused);
    this.updatePauseBanner();
  }

  private updatePauseBanner(): void {
    const banner = this.element<HTMLElement>("#pause-banner");
    banner.hidden = !this.receivePaused;
    this.element<HTMLElement>("#pause-reason").textContent =
      this.pauseReason === "scroll" ? "Scrolled up · display paused" : "Display paused";
    this.element<HTMLElement>("#paused-size").textContent = this.receivePaused
      ? `· ${this.formatBytes(new Blob([this.pausedText]).size)} buffered for display`
      : "";
  }

  private appendTerminal(text: string): void {
    if (!text) return;
    if (this.receivePaused) {
      this.pausedText += text;
      if (this.pausedText.length > MAX_TERMINAL_CHARS) {
        this.pausedText = this.pausedText.slice(-MAX_TERMINAL_CHARS);
      }
      this.updatePauseBanner();
      return;
    }
    this.terminalText += text;
    this.terminalPendingText += text;
    if (this.terminalText.length > MAX_TERMINAL_CHARS) {
      this.terminalText = this.terminalText.slice(-MAX_TERMINAL_CHARS);
      this.terminalPendingText = "";
      this.terminalNeedsFullRender = true;
    }
    this.scheduleTerminalRender();
  }

  private scheduleTerminalRender(): void {
    if (this.terminalRenderTimer !== undefined) return;
    this.terminalRenderTimer = window.requestAnimationFrame(() => {
      this.terminalRenderTimer = undefined;
      this.updateTerminal(true);
    });
  }

  private updateTerminal(scrollToBottom = false): void {
    const output = this.element<HTMLElement>("#terminal-output");
    if (!this.terminalText) {
      output.replaceChildren();
      const placeholder = document.createElement("span");
      placeholder.className = "terminal-placeholder";
      placeholder.textContent = this.connected
        ? `Connected. Waiting for ${this.transportLabel()} data…`
        : "Connect a device to begin receiving data.";
      output.append(placeholder);
      this.terminalPendingText = "";
      this.terminalNeedsFullRender = false;
      this.terminalAnsi.reset();
    } else if (this.terminalNeedsFullRender) {
      output.replaceChildren();
      this.terminalAnsi.reset();
      this.terminalAnsi.append(output, this.terminalText);
      this.terminalPendingText = "";
      this.terminalNeedsFullRender = false;
    } else if (this.terminalPendingText) {
      if (output.querySelector(".terminal-placeholder")) {
        output.replaceChildren();
        this.terminalAnsi.reset();
        this.terminalAnsi.append(output, this.terminalText);
      } else {
        this.terminalAnsi.append(output, this.terminalPendingText);
      }
      this.terminalPendingText = "";
    }
    if (scrollToBottom) {
      this.programmaticTerminalScroll = true;
      output.scrollTop = output.scrollHeight;
      window.requestAnimationFrame(() => {
        this.programmaticTerminalScroll = false;
      });
    }
  }

  private updateTrafficStats(): void {
    this.element<HTMLElement>("#rx-count").textContent = this.formatBytes(this.rxBytes);
    this.element<HTMLElement>("#tx-count").textContent = this.formatBytes(this.txBytes);
  }

  private formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private showActivity(message: string, isError = false): void {
    const activity = this.element<HTMLElement>("#activity-message");
    activity.textContent = message;
    activity.classList.toggle("error", isError);
  }

  private scheduleSave(): void {
    if (!isTauriRuntime()) return;
    if (this.saveTimer !== undefined) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => void this.saveConfig(), 350);
  }

  private async saveConfig(): Promise<void> {
    try {
      await invoke("save_app_config", { config: this.config });
    } catch (error) {
      this.showActivity(`Settings were not saved: ${String(error)}`, true);
    }
  }
}

const root = document.querySelector<HTMLElement>("#app");
if (!root) throw new Error("Missing #app root");
new HushApp(root);
