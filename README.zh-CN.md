# hush

[English](README.md) | [中文](README.zh-CN.md)

`hush` 是一个面向 `tio` 风格 UART 调试流程的 prompt-aware 包装层，适合设备 UART 一直刷后台日志、但你又需要输入 shell 命令的调试场景。

它的核心目标是：在看到设备 prompt 后暂停后台刷屏，让你稳定输入命令；发送命令前先把暂停期间缓存的旧日志刷出来，再把命令发给设备，避免旧日志混到命令响应后面。

仓库还包含一个 macOS 优先的 Tauri GUI，提供 UART、USB HID、RTT 三种控制台视图。接收区和手动发送栏保持可见，预设命令集按需展开。

## 共享 RTT

GUI 顶部可在 UART、USB HID、RTT 之间切换。RTT 的探针、芯片和匹配 ELF（或明确的 RTT 控制块地址）只在点击 **Configure RTT** 后的小窗口中配置；连接成功后窗口关闭，日志占满接收区。Hush 持有一次探针，用户在 GUI 查看，Agent 通过同一会话只读订阅；切回 UART/HID 时 RTT 仍在后台采集。默认显示通道 0，目标提供其他 RTT 上行通道时可以切换。各通道原始字节保存在私有目录 `/tmp/hush-rtt-UID/`。

RTT（包括 Aria RTT）提供底部 shell 输入栏和 **Commands** 侧栏。选择目标实际提供的 **Down** 下行通道和换行符（默认 LF）；Enter 发送命令，空 Enter 只发送换行符。手动输入沿用 ↑/↓ 历史，预设 Text/HEX 命令通过所选 RTT 下行通道发送。暂停显示不影响输入；采集暂停、探针借出或没有下行通道时禁用发送。目标固件还需把该通道接入 shell。发送成功只确认字节写入 RTT，不代表命令执行完成；部分写入失败会报告进度，不自动重发。

Agent 旁观 GUI 会话时不再打开探针：

```bash
hush rtt sessions
hush rtt status dut-rtt
hush rtt observe dut-rtt --channel 0
```

AI 也能通过 GUI 已持有的 RTT 会话发送，无需再打开探针：

```bash
hush rtt status aria-rtt
hush rtt observe aria-rtt --channel 0
hush rtt send aria-rtt --channel 0 --text "help" --newline lf
hush rtt send aria-rtt --channel 0 --hex "68 65 6c 70 0a"
```

会话名以 RTT 设置为准，下行通道以 `status` 公布的 `downChannels` 为准。发送成功返回包含 `written`、`channel` 和 `instanceId` 的 JSON，失败退出码非零；可用 `--instance-id` 拒绝写入已更换的会话。AI 发送会出现在 GUI 和共享观察事件中。观察订阅仍只读，发送是独立操作。若本机旧 CLI 没有 RTT 命令，先执行 `cargo build --release --locked`，再执行 `python3 scripts/install-local-rtt-cli.py`；安装器保留旧 UART CLI 和原有节奏控制参数，只把 RTT 子命令转给新版。

`observe` 输出逐行 JSON 事件，RTT 原始数据放在 `dataBase64` 字段。也可以由 CLI 创建会话：

```bash
hush rtt probes
hush rtt start --session dut-rtt --probe VID:PID:SERIAL --chip CHIP --elf firmware.elf
```

GUI 勾选 **Allow local Agent probe loans** 后，Agent 可以临时借用探针：

```bash
hush rtt exec dut-rtt --owner agent --reason inspect -- probe-rs info --chip CHIP --probe VID:PID:SERIAL
hush rtt exec dut-rtt --owner agent --reason flash --next-elf new-firmware.elf -- probe-rs download --verify --chip CHIP --probe VID:PID:SERIAL new-firmware.elf
```

Hush 在外部命令启动前停止 RTT 并关闭探针句柄。检查命令完成后恢复采集。刷写必须成功且提供有效的新 ELF 才会重连；否则保持 `needsImage`，需要在 GUI 中提供已核实的 ELF。借用期间，旁观者仍能看到会话状态。

如果 Hush 在探针借用期间退出，本机借用记录会阻止新 RTT 会话重连。先确认外部烧录命令或调试服务器已经彻底退出，再明确执行 `hush rtt resolve-loan --probe VID:PID:SERIAL --confirm-idle` 清除记录。

RTT 输出向上滚动会暂停显示，采集、原始日志和 Agent 观察继续。滚回底部或点击 **Resume display** 显示缓存。**Pause display** 手动暂停后需手动恢复；原有 **Pause capture** 单独控制探针采集。**Clear** 清除屏幕和待显示缓存，不修改原始日志；显示缓存最多保留最近 150,000 个字符。这些操作同样适用于 Aria RTT。

## macOS GUI

GUI 的 UART / HID 设备所有权和字节处理都在 Rust 中完成。WebView 只负责显示，UART 直接调用共享的 `hush` library，不会启动或解析 CLI 子进程。

```bash
cd apps/hush-gui
npm install
npm run tauri dev
```

构建本机 macOS `.app`：

```bash
npm run tauri build -- --bundles app
open src-tauri/target/release/bundle/macos/Hush.app
```

GUI 顶部 Hush 标识旁直接显示版本号。启动时会读取应用包中的版本，以便确认当前运行的是哪个版本。

命令框支持 **↑ / ↓** 调取成功发送过的手动命令。浏览到最新一条后再按 ↓，会恢复浏览前尚未发送的草稿。GUI 使用本地 WebView 存储保留最近 1000 条，重启应用后仍可使用；与 CLI 的历史记录分别保存。发送失败的命令不会加入历史。

当前开发包是 ad-hoc 签名；如果要发给其他 Mac 使用，仍需 Apple Developer 签名和公证。

### DM30 缺省配置

第一次运行会加载 `DM30` 命令集：

- UART1：115200 波特率、8 数据位、无校验、1 停止位
- 顶部可切换 `UART` / `USB HID`；HID 只列出旧版 DM30 `1ACC:1A61` 和新版 `1ACC:1AEC`，使用 Report ID 1，每条命令（含结束符）最多 63 字节
- 文本行结束符：CR
- 14 条可编辑命令：上电、上报全部配置、DM30 独立调试增益/关闭电平上报，以及两条带警告标识的 IN1 32.0→31.9 dB 问题复现命令
- `Silence UART reports` 一键依次发送 6 条模块级 `rpsw=off`，不会修改增益
- `-200..0 dB` 安全增益测试滑块可以选择 10 个增益模块之一，并同步修改对应的可编辑命令；点击 `Apply` 才真正发送
- Algorithm 下拉按音频链路分组列出当前启用且真实支持 `sw=on/off` 的模块实例，可直接发送 ON/OFF
- macOS 只列出 `/dev/cu.*` callout 设备；旧配置中的 `/dev/tty.*` 会在存在对应 callout 设备时自动迁移

所有槽位都能修改，也可以新增、删除、排序并切换 Text/HEX。`Load` 和 `Export` 使用带版本号的 JSON 命令集文件，只保存命令集名称和槽位，不携带本机容易变化的串口路径。

`examples/dm30-three-task-hil.hush-commands.json` 是用于验收 DM30 `1ACC:1AEC`、`mid=-2,dsp` 和 `mid=51,g=-280..0` 的 12 槽命令集，集中保存合法边界与应当拒绝的反例，可直接通过 `Load` 加载。

接收数据每隔几毫秒从 Rust 转发，并在下一显示帧追加，视觉上与 CLI 一样连续刷屏。GUI 会显示 UART、HID 和 RTT 输出中的 ANSI SGR 颜色，包括 16 色、256 色和真彩色。UART 原始字节保存到 `/tmp/hush-gui-*.log`，HID 输入报告保存到 `/tmp/hush-gui-hid-*.log`；暂停显示或清屏不会修改原始日志。

DM30 当前固件中的 `set mid=-2,power=on` 只能从 UART / shell 进入，而且设备上电后才会枚举 USB HID。因此 HID 模式会禁用该槽位；其他 DSP 命令仍使用同一批可编辑槽位发送。

一个串口同一时间只能由一个程序持有。连接 GUI 前，需要先关闭已经占用该端口的 CLI 串口终端。

普通串口接收区标题栏提供 **Text / Hex** 显示选择。Hex 按原始字节显示大写十六进制，每行最多 16 字节，保留 NUL、控制字节和非法 UTF-8。切换格式会清除当前显示及待显示缓存，新收到的数据按新格式显示；原始日志和连接继续，显示选项会在重启后保留。手动和预设命令的 Text/HEX 发送模式保持独立；Aria UART 同样支持。

接收区向上滚动、离开底部时会在新数据抢回滚动位置之前自动进入 Smart Pause。滚回底部只会解除滚动触发的暂停；手动暂停仍需手动恢复。

## 和 tio 的关系

这个工具的定位是对 `tio` 常见使用流程做一层小包装，不是要替代 `tio` 的完整能力。

普通串口会话直接用 `tio` 就很好；当设备持续刷后台日志、你又需要围绕 shell prompt 输入命令时，用 `hush` 在熟悉的串口终端流程上补一层 prompt-aware 的交互状态机。快捷键也刻意保留了 `tio` 用户熟悉的 `Ctrl-T` 前缀风格。

## 安装

```bash
cargo install --path .
```

或者只构建 release 版本：

```bash
cargo build --release
```

安装随仓库分发的 Codex skill：

```bash
scripts/install-codex-skill.sh
```

默认会安装到 `$CODEX_HOME/skills/hush-uart-console`；如果没有设置
`CODEX_HOME`，则安装到 `~/.codex/skills/hush-uart-console`。也可以指定其他位置：

```bash
scripts/install-codex-skill.sh --dest /path/to/skills
scripts/install-codex-skill.sh --target /path/to/hush-uart-console --force
```

## 使用

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000
```

也可以通过环境变量指定默认串口设备：

```bash
export HUSH_DEVICE=/dev/cu.usbmodem01234567895
hush -b 3000000
```

默认日志会写到 `/tmp` 下，例如：

```text
/tmp/hush-1779081234.log
```

日志文件保存 UART 原始字节。屏幕显示层做的换行整理不会改动日志内容。

主会话还会基于串口设备名打开一个本地 monitor socket。以上面的命令为例，另一个终端可以这样接入：

```bash
hush monitor usbmodem01234567895
```

monitor 窗口会镜像主 `hush` 屏幕，并把自己的键盘输入转发给主会话。它不会自己打开串口设备。

## 交互模型

正常模式：

```text
设备日志实时刷屏
```

按一次空 `Enter`：

```text
给设备发送一个行结束符
等待看到 '$' prompt
显示 prompt
暂停后续设备输出
```

输入命令后再按 `Enter`：

```text
清掉本地输入行
先把暂停期间缓存的设备输出刷到屏幕
再把你的命令发送给设备
恢复实时输出
```

这样旧的后台日志不会出现在命令响应后面。

## 快捷键

```text
空 Enter     发送换行，等待 '$'，然后停在 prompt
Enter        刷出暂停输出，然后发送当前输入行
方向键 ↑ / ↓  选择持久化历史中更旧 / 更新的命令
Ctrl-U       清空当前输入
Backspace    删除一个输入字符
Ctrl-C       向设备发送 Ctrl-C
Ctrl-T r     恢复实时输出
Ctrl-T q     退出
Ctrl-T l     清屏
Ctrl-T ?     显示帮助
```

## 监控窗口

先在拥有串口设备的终端里正常启动 `hush`：

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000
```

然后在另一个终端接入：

```bash
hush monitor usbmodem01234567895
```

在 monitor 窗口里输入的内容会转发到主 `hush` 会话，并走主会话同一套 prompt-aware 状态机。`Ctrl-T` 组合键也会转发，所以 `Ctrl-T r`、`Ctrl-T l`、`Ctrl-T ?`、`Ctrl-T q` 都是在控制主 `hush` 会话。

如果只想退出当前 monitor 窗口，按 `Ctrl-]`。

如果主 `hush` 会话退出，或者主终端被关掉，已接入的 monitor 窗口会在 monitor socket 断开后自动退出。

只读监控可以这样打开：

```bash
hush monitor --read-only usbmodem01234567895
```

列出当前可 monitor 的 session：

```bash
hush sessions
hush monitor --list
```

启动主会话时也可以指定稳定的 session 名：

```bash
hush /dev/cu.usbmodem01234567895 -b 3000000 --session dut-a
hush monitor dut-a
```

## Agent 协作流程

AI 辅助调试时，推荐由用户自己的真实终端持有串口，Agent 只通过 monitor 接入：

```bash
# 用户终端
hush /dev/cu.usbmodem01234567895 -b 3000000 --session dut-c

# Agent 终端
hush sessions
hush monitor dut-c
```

Agent 可以在 monitor 窗口输入命令，命令会经由主 `hush` 会话发送到设备；用户在主终端里能看到 Agent 输入了什么、设备返回了什么。因为两个窗口共享同一条输入流，不要两边同时打字。

如果只想让 Agent 旁观、不允许输入，用：

```bash
hush monitor --read-only dut-c
```

## 参数

```text
-d <device>              串口设备。也可以作为位置参数传入。
-b <baud>                波特率。默认：3000000。
-l <logfile>             日志文件路径。默认：/tmp/hush-*.log。
--session <name>         monitor session 名。默认：串口设备 basename。
--newline cr|lf|crlf     命令行结束符。默认：cr。
```

## 说明

- 当前 prompt 检测使用 `$` 字符。
- 命令历史会跨 `hush` 会话持久化保存：设置了 `XDG_STATE_HOME` 时使用 `$XDG_STATE_HOME/hush/history`，否则使用 `~/.local/state/hush/history`。每次启动会载入最近 1000 条命令。浏览到最新命令后继续按 ↓，会恢复开始浏览历史前尚未发送的输入草稿。
- 默认命令行结束符是 carriage return，也就是 `cr` / `\r`，这是很多嵌入式 UART shell 的常见输入方式。
- 如果你的 shell 需要 LF 或 CRLF，可以使用 `--newline lf` 或 `--newline crlf`。

## Mac / Windows 统一终端

CLI在macOS和Windows使用同一套命令及快捷键。Windows原生串口示例：

```sh
hush COM56 --session dut
hush monitor dut
hush monitor --read-only dut
hush sessions
```

默认3,000,000 baud；Mac只需把COM56换成对应的`/dev/cu.*`路径。空Enter等待设备`$`并暂停显示，输入shell命令后Enter发送，↑/↓选择本机历史。Ctrl-T r恢复实时显示，Ctrl-T q退出主窗口；互动monitor用Ctrl-]单独退出。所有互动窗口共享一个设备输入流，不要同时输入。只读monitor不发送键盘输入。

Windows CLI要求支持AF_UNIX的Windows 10/11和原生控制台（Windows Terminal或`ssh -t`）；与Mac一样使用本机socket，无TCP监听。实现参考[uds_windows](https://docs.rs/uds_windows/1.2.1/uds_windows/)及[Windows console modes](https://learn.microsoft.com/en-us/windows/console/setconsolemode)。日志和socket在Mac `/tmp`、Windows `%TEMP%`；历史在Mac XDG/HOME、Windows `%LOCALAPPDATA%/hush/history`。Windows文件继承用户目录ACL，不套用Unix chmod。端口baud/8N1/flow设置共享同一serialport核心。

使用仓库固定Rust 1.98.1构建：`cargo build --release --locked`。Windows将hush.exe安装到用户`.local/bin`并登记用户PATH：

```powershell
pwsh -File scripts/windows/install.ps1 -Source target/release/hush.exe -Sha256 <SHA256>
```

普通终端执行`hush`，无需Python或tio。现有窗口可能需要重开才看到PATH。串口验证记录见[Windows console验收](docs/verification/windows-console/README.md)。此次统一的是CLI和串口核心；未构建/发布Windows Tauri GUI。


### Aria 探针连接（GUI 0.5.0）

主连接类型增加 **Aria**，选定探针后选择 **UART / RTT**。两种模式独立保存配置，
也与通用 UART / RTT 配置分开。UART 只列出同一 VID/PID、序列号的 CDC 端口；
连接时先选择探针 UART，再打开串口。RTT 连接时先选择探针 SWD。断开状态下也可
选择 **UART / RTT** 时自动切换探针为 UART / SWD，并读回确认，不再需要单独点击切换。

这里切换的是 Aria 探针引脚功能。目标板 UART / SWD 路由需在板子上另行配置；
Hush 不会发送目标切脚命令、烧录、复位或恢复 CPU。串口/RTT 会话、未归还的探针
借用或外部 CDC 占用会阻止切换，必须先释放对应会话。

RTT 提供自动发现、手动地址 / ELF 符号两种地址方式，以及 1–1000 ms 空闲轮询间隔。
自动方式先读取所选 ELF 的符号，并验证实际 RTT 控制块；必要时扫描目标描述中的 RAM。
**Discover address** 显示找到的地址及来源；连接时也会执行相同发现逻辑。需要可达的
SWD、已初始化的 RTT 控制块和正确内存映射。单独发现不读取通道数据、不修改通道模式；
正式捕获继续使用已有的逐通道原始日志和 Agent 观察 / 借用能力。

CLI RTT 新增 `--auto-rtt` 和 `--poll-ms N`。显式 `--rtt-address` 优先于 ELF 符号。

### Aria 单一设备选择（GUI 0.5.7）

Aria 模式只在顶部保留一个设备选择框，列出各探针的 SN 与 CDC 串口路径。选择一次即同时绑定 UART 串口与 RTT 探针身份；切换 UART/RTT 时仍使用同一探针。顶部刷新按钮扫描全部 Aria。下方只保留 UART/RTT 模式与状态。选择设备或点击模式即自动切换探针引脚并读回确认；失败时显示错误，可再次点击同一模式重试。启动与刷新列表只读取状态，选择 RTT 不会自动连接目标。普通 UART 模式仍直接列出串口，配置与 Aria 独立；已有连接时禁止更换设备。

在 `~/.config/aria/probes.toml` 按完整 USB 序列号配置编号。刷新设备列表即可应用修改。

```toml
version = 1

[probes]
"ARIA-000000000000001A" = "27a"
"ARIA-000000000000001B" = { label = "27b", note = "B 工位" }
```

设置 `ARIA_PROBES_FILE` 后，Hush 只读该变量指定的 TOML。未设置变量且默认 TOML 不存在时，
才读取 `~/.codex/AGENTS.md` 的 `## 本机 ARIA Probe 代号` 表。TOML 无法读取、格式有误或探针无编号时，
界面仍显示原有硬件信息。UART、Aria、RTT 界面和 CLI 共用该配置。
