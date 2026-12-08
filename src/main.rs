use hush::probe_labels::ProbeLabels;
use hush::{
    aria_serial_for_port, open_serial_port, FlowControlSetting, ParitySetting, SerialSettings,
};
use serialport::SerialPort;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::mem;
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(all(unix, test))]
use std::os::unix::fs::PermissionsExt;
#[cfg(unix)]
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};
#[cfg(windows)]
mod windows_terminal;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(windows)]
use windows_terminal::TtyGuard;

const DEFAULT_BAUD: u32 = 3_000_000;
const INPUT_MAX: usize = 4096;
const HISTORY_MAX: usize = 1000;

#[derive(Clone, Copy)]
enum NewlineMode {
    Cr,
    Lf,
    Crlf,
}

impl NewlineMode {
    fn bytes(self) -> &'static [u8] {
        match self {
            NewlineMode::Cr => b"\r",
            NewlineMode::Lf => b"\n",
            NewlineMode::Crlf => b"\r\n",
        }
    }
}

struct Config {
    device: String,
    baud: u32,
    log_path: String,
    newline: NewlineMode,
    monitor_name: String,
    monitor_socket_path: String,
}

struct MonitorConfig {
    socket_path: String,
    read_only: bool,
}

enum Command {
    Session(Config),
    Monitor(MonitorConfig),
    Sessions,
}

enum InteractiveMonitorExit {
    Detached,
    PrimaryClosed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum HistoryDirection {
    Previous,
    Next,
}

#[derive(Default)]
enum EscapeState {
    #[default]
    None,
    Escape,
    Csi,
    Ss3,
}

#[derive(Default)]
struct EscapeSequence {
    state: EscapeState,
}

impl EscapeSequence {
    fn consume(&mut self, ch: u8) -> (bool, Option<HistoryDirection>) {
        match self.state {
            EscapeState::None if ch == 0x1b => {
                self.state = EscapeState::Escape;
                (true, None)
            }
            EscapeState::None => (false, None),
            EscapeState::Escape if ch == b'[' => {
                self.state = EscapeState::Csi;
                (true, None)
            }
            EscapeState::Escape if ch == b'O' => {
                self.state = EscapeState::Ss3;
                (true, None)
            }
            EscapeState::Escape => {
                self.state = if ch == 0x1b {
                    EscapeState::Escape
                } else {
                    EscapeState::None
                };
                (true, None)
            }
            EscapeState::Csi => {
                if (0x40..=0x7e).contains(&ch) {
                    self.state = EscapeState::None;
                    let direction = match ch {
                        b'A' => Some(HistoryDirection::Previous),
                        b'B' => Some(HistoryDirection::Next),
                        _ => None,
                    };
                    (true, direction)
                } else {
                    (true, None)
                }
            }
            EscapeState::Ss3 => {
                self.state = EscapeState::None;
                let direction = match ch {
                    b'A' => Some(HistoryDirection::Previous),
                    b'B' => Some(HistoryDirection::Next),
                    _ => None,
                };
                (true, direction)
            }
        }
    }
}

#[derive(Default)]
struct CommandHistory {
    entries: Vec<Vec<u8>>,
    position: Option<usize>,
    draft: Vec<u8>,
}

impl CommandHistory {
    fn from_bytes(bytes: &[u8]) -> Self {
        let entries: Vec<Vec<u8>> = bytes
            .split(|byte| *byte == b'\n')
            .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
            .filter(|line| !line.is_empty() && line.len() < INPUT_MAX)
            .map(|line| line.to_vec())
            .collect();
        let start = entries.len().saturating_sub(HISTORY_MAX);

        Self {
            entries: entries[start..].to_vec(),
            position: None,
            draft: Vec::new(),
        }
    }

    fn record(&mut self, command: &[u8]) -> bool {
        if !command.is_empty() {
            if self.entries.len() == HISTORY_MAX {
                self.entries.remove(0);
            }
            self.entries.push(command.to_vec());
        }
        self.reset_navigation();
        !command.is_empty()
    }

    fn navigate(&mut self, direction: HistoryDirection, current: &[u8]) -> Option<Vec<u8>> {
        match direction {
            HistoryDirection::Previous => {
                if self.entries.is_empty() {
                    return None;
                }

                let position = match self.position {
                    Some(0) => 0,
                    Some(position) => position - 1,
                    None => {
                        self.draft = current.to_vec();
                        self.entries.len() - 1
                    }
                };
                self.position = Some(position);
                Some(self.entries[position].clone())
            }
            HistoryDirection::Next => {
                let position = self.position?;
                if position + 1 < self.entries.len() {
                    let position = position + 1;
                    self.position = Some(position);
                    Some(self.entries[position].clone())
                } else {
                    self.position = None;
                    Some(mem::take(&mut self.draft))
                }
            }
        }
    }

    fn reset_navigation(&mut self) {
        self.position = None;
        self.draft.clear();
    }
}

#[derive(Default)]
struct OutputState {
    paused: bool,
    wait_for_prompt: bool,
    hidden: Vec<u8>,
}

#[cfg(unix)]
struct TtyGuard {
    saved: libc::termios,
}

#[cfg(unix)]
impl TtyGuard {
    fn enter_raw() -> io::Result<Self> {
        unsafe {
            let mut saved: libc::termios = mem::zeroed();
            if libc::tcgetattr(libc::STDIN_FILENO, &mut saved) != 0 {
                return Err(io::Error::last_os_error());
            }

            let mut raw = saved;
            raw.c_lflag &= !(libc::ECHO | libc::ICANON | libc::IEXTEN | libc::ISIG);
            raw.c_iflag &= !(libc::IXON | libc::IXOFF | libc::ICRNL);
            raw.c_cc[libc::VMIN] = 1;
            raw.c_cc[libc::VTIME] = 0;

            if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw) != 0 {
                return Err(io::Error::last_os_error());
            }

            Ok(Self { saved })
        }
    }
}

#[cfg(unix)]
impl Drop for TtyGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &self.saved);
        }
    }
}

fn default_log_path() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    hush::runtime_directory()
        .join(format!("hush-{secs}.log"))
        .to_string_lossy()
        .into_owned()
}

fn default_history_path() -> Option<PathBuf> {
    #[cfg(windows)]
    if let Some(local) = env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(local).join("hush/history"));
    }
    if let Some(state_home) = env::var_os("XDG_STATE_HOME").filter(|path| !path.is_empty()) {
        return Some(PathBuf::from(state_home).join("hush/history"));
    }

    env::var_os("HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .map(|home| home.join(".local/state/hush/history"))
}

fn open_history(path: &Path) -> io::Result<(CommandHistory, fs::File)> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }

    let history = match fs::read(path) {
        Ok(bytes) => CommandHistory::from_bytes(&bytes),
        Err(ref err) if err.kind() == io::ErrorKind::NotFound => CommandHistory::default(),
        Err(err) => return Err(err),
    };
    let file = hush::open_private_log(path)?;

    Ok((history, file))
}

fn persist_history(file: &mut fs::File, command: &[u8]) -> io::Result<()> {
    file.write_all(command)?;
    file.write_all(b"\n")?;
    file.flush()
}

fn sanitize_session_name(name: &str) -> String {
    let mut sanitized = String::with_capacity(name.len());
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            sanitized.push(ch);
        } else {
            sanitized.push('_');
        }
    }

    let sanitized = sanitized.trim_matches('_').to_string();
    if sanitized.is_empty() {
        "session".to_string()
    } else {
        sanitized
    }
}

fn default_session_name(device: &str) -> String {
    let name = Path::new(device)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(device);
    sanitize_session_name(name)
}

fn session_name_from_arg(arg: &str) -> String {
    if arg.contains('/') {
        default_session_name(arg)
    } else {
        sanitize_session_name(arg)
    }
}

fn socket_path_for_session(session_name: &str) -> String {
    hush::runtime_directory()
        .join(format!("hush-{session_name}.sock"))
        .to_string_lossy()
        .into_owned()
}

fn usage(program: &str) {
    eprintln!(
        "Usage:\n\
           {program} [options] <device>\n\
           {program} monitor [--read-only] <session>\n\
           {program} monitor [--read-only] --socket <path>\n\
           {program} monitor --list\n\
           {program} sessions\n\
         \n\
         Options:\n\
           -d <device>              Serial device. Also accepts positional <device>.\n\
           -b <baud>                Baud rate.\n\
           -l <logfile>             Log file path.\n\
           --session <name>         Monitor session name.\n\
           --newline cr|lf|crlf     Command line ending.\n\
         \n\
         Defaults:\n\
           baud:    {DEFAULT_BAUD}\n\
           newline: cr\n\
           logfile: /tmp/hush-<timestamp>.log\n\
           session: serial device basename\n\
         \n\
         Environment:\n\
           HUSH_DEVICE              Default device if -d/<device> is omitted.\n\
           XDG_STATE_HOME           Base directory for persistent command history.\n\
         \n\
         Keys:\n\
           Empty Enter    send newline, wait for '$', then pause at prompt\n\
           Enter          flush paused output, then send typed line\n\
           Up/Down        select an older/newer command from persistent history\n\
           Ctrl-U         clear current input line\n\
           Backspace      edit current input line\n\
           Ctrl-C         send Ctrl-C to device\n\
           Ctrl-T r       resume realtime output\n\
           Ctrl-T q       quit\n\
           Ctrl-T l       clear screen\n\
           Ctrl-T ?       show help\n\
           Ctrl-]         detach an interactive monitor"
    );
}

fn parse_args() -> Result<Command, i32> {
    let args: Vec<String> = env::args().collect();
    if args.get(1).map(|arg| arg.as_str()) == Some("monitor") {
        return parse_monitor_args(&args);
    }
    if matches!(args.get(1).map(|arg| arg.as_str()), Some("sessions" | "ls")) {
        return Ok(Command::Sessions);
    }

    parse_session_args(&args)
}

fn parse_monitor_args(args: &[String]) -> Result<Command, i32> {
    let mut session_name = None;
    let mut socket_path = None;
    let mut read_only = false;
    let mut list = false;
    let mut i = 2;

    while i < args.len() {
        match args[i].as_str() {
            "--read-only" => read_only = true,
            "--list" | "-l" => list = true,
            "--socket" if i + 1 < args.len() => {
                i += 1;
                socket_path = Some(args[i].clone());
            }
            "-h" | "--help" => {
                usage(&args[0]);
                return Err(0);
            }
            arg if !arg.starts_with('-') && session_name.is_none() => {
                session_name = Some(session_name_from_arg(arg));
            }
            _ => {
                usage(&args[0]);
                return Err(2);
            }
        }
        i += 1;
    }

    if list {
        return Ok(Command::Sessions);
    }

    let socket_path = match socket_path {
        Some(path) => path,
        None => {
            let Some(session_name) = session_name else {
                return Ok(Command::Sessions);
            };
            socket_path_for_session(&session_name)
        }
    };

    Ok(Command::Monitor(MonitorConfig {
        socket_path,
        read_only,
    }))
}

fn parse_session_args(args: &[String]) -> Result<Command, i32> {
    let mut device = env::var("HUSH_DEVICE").ok();
    let mut baud = DEFAULT_BAUD;
    let mut log_path = default_log_path();
    let mut newline = NewlineMode::Cr;
    let mut session_name = None;

    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "-d" if i + 1 < args.len() => {
                i += 1;
                device = Some(args[i].clone());
            }
            "-b" if i + 1 < args.len() => {
                i += 1;
                baud = args[i].parse().map_err(|_| 2)?;
            }
            "-l" if i + 1 < args.len() => {
                i += 1;
                log_path = args[i].clone();
            }
            "--session" if i + 1 < args.len() => {
                i += 1;
                session_name = Some(sanitize_session_name(&args[i]));
            }
            "--newline" if i + 1 < args.len() => {
                i += 1;
                newline = match args[i].as_str() {
                    "cr" => NewlineMode::Cr,
                    "lf" => NewlineMode::Lf,
                    "crlf" => NewlineMode::Crlf,
                    _ => return Err(2),
                };
            }
            "-h" | "--help" => {
                usage(&args[0]);
                return Err(0);
            }
            arg if !arg.starts_with('-') && device.is_none() => {
                device = Some(arg.to_string());
            }
            _ => {
                usage(&args[0]);
                return Err(2);
            }
        }
        i += 1;
    }

    let Some(device) = device else {
        usage(&args[0]);
        return Err(2);
    };

    let monitor_name = session_name.unwrap_or_else(|| default_session_name(&device));
    let monitor_socket_path = socket_path_for_session(&monitor_name);

    Ok(Command::Session(Config {
        device,
        baud,
        log_path,
        newline,
        monitor_name,
        monitor_socket_path,
    }))
}

fn open_serial(config: &Config) -> Result<Box<dyn SerialPort>, serialport::Error> {
    open_serial_port(&SerialSettings {
        port_name: config.device.clone(),
        baud_rate: config.baud,
        data_bits: 8,
        stop_bits: 1,
        parity: ParitySetting::None,
        flow_control: FlowControlSetting::None,
    })
}

#[derive(Default)]
struct MonitorHub {
    clients: Mutex<Vec<UnixStream>>,
}

impl MonitorHub {
    fn add_client(&self, stream: UnixStream) {
        self.clients.lock().unwrap().push(stream);
    }

    fn broadcast(&self, bytes: &[u8]) {
        let mut clients = self.clients.lock().unwrap();
        let mut index = 0;
        while index < clients.len() {
            match clients[index].write_all(bytes) {
                Ok(()) => index += 1,
                Err(ref err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::WouldBlock
                            | io::ErrorKind::BrokenPipe
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::NotConnected
                    ) =>
                {
                    let _ = clients.remove(index);
                }
                Err(_) => {
                    let _ = clients.remove(index);
                }
            }
        }
    }
}

#[derive(Clone)]
struct Screen {
    lock: Arc<Mutex<()>>,
    monitor: Arc<MonitorHub>,
}

impl Screen {
    fn new(monitor: Arc<MonitorHub>) -> Self {
        Self {
            lock: Arc::new(Mutex::new(())),
            monitor,
        }
    }
}

fn write_screen_bytes(stdout: &mut io::StdoutLock<'_>, monitor: &MonitorHub, bytes: &[u8]) {
    let _ = stdout.write_all(bytes);
    monitor.broadcast(bytes);
}

fn print_locked(screen: &Screen, bytes: &[u8]) {
    let _guard = screen.lock.lock().unwrap();
    let mut stdout = io::stdout().lock();
    write_screen_bytes(&mut stdout, &screen.monitor, bytes);
    let _ = stdout.flush();
}

fn is_background_log_prefix(bytes: &[u8], index: usize) -> bool {
    let tail = &bytes[index..];
    tail.starts_with(b"[sr]")
        || tail.starts_with(b"[general]")
        || tail.starts_with(b"[audio]")
        || tail.starts_with(b"[dsp]")
}

fn prompt_display_end(bytes: &[u8]) -> Option<usize> {
    let mut index = bytes.iter().position(|byte| *byte == b'$')? + 1;

    loop {
        while matches!(bytes.get(index), Some(b' ' | b'\t')) {
            index += 1;
        }

        if bytes.get(index) == Some(&0x1b) && bytes.get(index + 1) == Some(&b'[') {
            index += 2;
            while let Some(byte) = bytes.get(index) {
                index += 1;
                if byte.is_ascii_alphabetic() {
                    break;
                }
            }
            continue;
        }

        break;
    }

    Some(index)
}

fn print_serial_locked(screen: &Screen, bytes: &[u8], line_has_prompt: &mut bool) {
    let _guard = screen.lock.lock().unwrap();
    let mut stdout = io::stdout().lock();

    let mut start = 0;
    for (index, byte) in bytes.iter().enumerate() {
        if *line_has_prompt && is_background_log_prefix(bytes, index) {
            write_screen_bytes(&mut stdout, &screen.monitor, &bytes[start..index]);
            write_screen_bytes(&mut stdout, &screen.monitor, b"\r\n");
            start = index;
            *line_has_prompt = false;
        }

        match *byte {
            b'\r' | b'\n' => *line_has_prompt = false,
            b'$' => *line_has_prompt = true,
            _ => {}
        }
    }

    write_screen_bytes(&mut stdout, &screen.monitor, &bytes[start..]);
    let _ = stdout.flush();
}

fn redraw_input(screen: &Screen, input: &[u8]) {
    let _guard = screen.lock.lock().unwrap();
    let mut stdout = io::stdout().lock();
    write_screen_bytes(&mut stdout, &screen.monitor, b"\r\x1b[K> ");
    write_screen_bytes(&mut stdout, &screen.monitor, input);
    let _ = stdout.flush();
}

fn show_help(screen: &Screen, input: &[u8], paused: bool) {
    print_locked(
        screen,
        b"\r\nhush keys:\r\n\
          Empty Enter send newline, wait for '$', then pause at prompt\r\n\
          Enter       flush paused output, then send typed line\r\n\
          Up/Down     select older/newer command from persistent history\r\n\
          Ctrl-U      clear input\r\n\
          Backspace   delete input char\r\n\
          Ctrl-C      send Ctrl-C to device\r\n\
          Ctrl-T r    resume realtime output\r\n\
          Ctrl-T q    quit\r\n\
          Ctrl-T l    clear screen\r\n\
          Ctrl-T ?    show this help\r\n\r\n",
    );
    if paused {
        redraw_input(screen, input);
    }
}

fn spawn_reader(
    mut serial: Box<dyn SerialPort>,
    stop: Arc<AtomicBool>,
    output_state: Arc<Mutex<OutputState>>,
    screen: Screen,
    log_path: String,
) -> io::Result<thread::JoinHandle<()>> {
    let mut log = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;

    Ok(thread::spawn(move || {
        let mut buf = [0_u8; 8192];
        let mut line_has_prompt = false;
        while !stop.load(Ordering::Relaxed) {
            match serial.read(&mut buf) {
                Ok(n) if n > 0 => {
                    let data = &buf[..n];
                    let _ = log.write_all(data);
                    let _ = log.flush();

                    let mut state = output_state.lock().unwrap();
                    if state.paused {
                        state.hidden.extend_from_slice(data);
                    } else if state.wait_for_prompt {
                        if let Some(prompt_end) = prompt_display_end(data) {
                            state.wait_for_prompt = false;
                            state.paused = true;
                            state.hidden.extend_from_slice(&data[prompt_end..]);
                            drop(state);
                            print_serial_locked(&screen, &data[..prompt_end], &mut line_has_prompt);
                        } else {
                            drop(state);
                            print_serial_locked(&screen, data, &mut line_has_prompt);
                        }
                    } else {
                        drop(state);
                        print_serial_locked(&screen, data, &mut line_has_prompt);
                    }
                }
                Ok(_) => {}
                Err(ref err) if err.kind() == io::ErrorKind::TimedOut => {}
                Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(err) => {
                    let msg = format!("\r\nserial read error: {err}\r\n");
                    print_locked(&screen, msg.as_bytes());
                    break;
                }
            }
        }
    }))
}

fn bind_monitor_listener(socket_path: &str) -> io::Result<UnixListener> {
    if Path::new(socket_path).exists() {
        match UnixStream::connect(socket_path) {
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    format!("monitor socket already in use: {socket_path}"),
                ));
            }
            Err(_) => fs::remove_file(socket_path)?,
        }
    }

    let listener = UnixListener::bind(socket_path)?;
    listener.set_nonblocking(true)?;
    Ok(listener)
}

fn spawn_monitor_acceptor(
    socket_path: &str,
    stop: Arc<AtomicBool>,
    monitor: Arc<MonitorHub>,
    input_tx: mpsc::Sender<u8>,
) -> io::Result<thread::JoinHandle<()>> {
    let listener = bind_monitor_listener(socket_path)?;

    Ok(thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _addr)) => {
                    if stream.set_nonblocking(true).is_ok() {
                        match stream.try_clone() {
                            Ok(input_stream) => {
                                monitor.add_client(stream);
                                spawn_monitor_input_reader(
                                    input_stream,
                                    stop.clone(),
                                    input_tx.clone(),
                                );
                            }
                            Err(_) => {
                                let _ = stream.shutdown(std::net::Shutdown::Both);
                            }
                        }
                    }
                }
                Err(ref err) if err.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(100));
                }
                Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    }))
}

fn spawn_monitor_input_reader(
    mut stream: UnixStream,
    stop: Arc<AtomicBool>,
    input_tx: mpsc::Sender<u8>,
) {
    thread::spawn(move || {
        let mut buf = [0_u8; 256];
        while !stop.load(Ordering::Relaxed) {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    for byte in &buf[..n] {
                        if input_tx.send(*byte).is_err() {
                            return;
                        }
                    }
                }
                Err(ref err) if err.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    });
}

fn spawn_stdin_reader(input_tx: mpsc::Sender<u8>) {
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut stdin = stdin.lock();
        let mut one = [0_u8; 1];

        while let Ok(()) = stdin.read_exact(&mut one) {
            if input_tx.send(one[0]).is_err() {
                break;
            }
        }
    });
}

fn run_monitor(config: MonitorConfig) -> io::Result<()> {
    let mut stream = UnixStream::connect(&config.socket_path)?;

    eprintln!("monitoring: {}", config.socket_path);
    #[cfg(unix)]
    if let Some(display) = monitor_probe_display(&config.socket_path, &ProbeLabels::load()) {
        eprintln!("probe: {display}");
    }
    if config.read_only {
        eprintln!("mode: read-only");
        stream_to_stdout(&mut stream)?;
        eprintln!("\nmonitor ended");
        return Ok(());
    }

    eprintln!("mode: interactive; Ctrl-] detaches; Ctrl-T keys control hush");

    match run_interactive_monitor(stream)? {
        InteractiveMonitorExit::Detached => eprintln!("\nmonitor detached"),
        InteractiveMonitorExit::PrimaryClosed => eprintln!("\nmonitor ended: primary hush exited"),
    }

    Ok(())
}

fn active_sessions() -> io::Result<Vec<(String, String)>> {
    let mut sessions = Vec::new();

    for entry in fs::read_dir(hush::runtime_directory())? {
        let entry = entry?;
        let file_name = entry.file_name();
        let Some(file_name) = file_name.to_str() else {
            continue;
        };
        let Some(name) = file_name
            .strip_prefix("hush-")
            .and_then(|name| name.strip_suffix(".sock"))
        else {
            continue;
        };

        let path = entry.path();
        let socket_path = path.to_string_lossy().to_string();
        if UnixStream::connect(&path).is_ok() {
            sessions.push((name.to_string(), socket_path));
        }
    }

    sessions.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(sessions)
}

fn run_sessions() -> io::Result<()> {
    let sessions = active_sessions()?;

    if sessions.is_empty() {
        println!("no active hush monitor sessions");
        return Ok(());
    }

    println!("active hush monitor sessions:");
    #[cfg(unix)]
    let labels = ProbeLabels::load();
    for (name, socket_path) in sessions {
        #[cfg(unix)]
        if let Some(display) = monitor_probe_display(&socket_path, &labels) {
            println!("  {name}\t{socket_path}\t{display}");
            continue;
        }
        println!("  {name}\t{socket_path}");
    }

    Ok(())
}

#[cfg(unix)]
fn monitor_probe_path(socket_path: &str) -> io::Result<(PathBuf, u32)> {
    let socket = fs::symlink_metadata(socket_path)?;
    if !socket.file_type().is_socket() {
        return Err(io::Error::other("monitor path is not a socket"));
    }
    // Bind metadata to this socket instance, even if a different session reuses the name.
    let identity = PathBuf::from(format!(
        "{socket_path}.probe-{}-{}-{}-{}",
        socket.dev(),
        socket.ino(),
        socket.ctime(),
        socket.ctime_nsec()
    ));
    Ok((identity, socket.uid()))
}

#[cfg(unix)]
struct MonitorProbeFile(PathBuf);

#[cfg(unix)]
impl MonitorProbeFile {
    fn write(socket_path: &str, serial: &str, port: &str) -> io::Result<Self> {
        let (path, _) = monitor_probe_path(socket_path)?;
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        let metadata = Self(path);
        writeln!(file, "{serial}\n{port}")?;
        Ok(metadata)
    }
}

#[cfg(unix)]
impl Drop for MonitorProbeFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[cfg(unix)]
fn monitor_probe_display(socket_path: &str, labels: &ProbeLabels) -> Option<String> {
    let (path, owner) = monitor_probe_path(socket_path).ok()?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.uid() != owner {
        return None;
    }
    let mut data = String::new();
    file.take(1024).read_to_string(&mut data).ok()?;
    let mut lines = data.lines();
    let serial = lines.next()?;
    let label = labels.for_serial(serial)?;
    let port = lines.next()?;
    if port.is_empty() || port.chars().any(char::is_control) {
        return None;
    }
    Some(format!("{label} · {serial} · {port}"))
}

#[cfg(unix)]
fn run_interactive_monitor(mut stream: UnixStream) -> io::Result<InteractiveMonitorExit> {
    let _tty = TtyGuard::enter_raw()?;
    let stream_fd = stream.as_raw_fd();

    let stdin = io::stdin();
    let mut stdin = stdin.lock();
    let mut stdout = io::stdout().lock();
    let mut input = [0_u8; 256];
    let mut output = [0_u8; 8192];

    loop {
        let mut fds = [
            libc::pollfd {
                fd: libc::STDIN_FILENO,
                events: libc::POLLIN,
                revents: 0,
            },
            libc::pollfd {
                fd: stream_fd,
                events: libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL,
                revents: 0,
            },
        ];

        let rc = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) };
        if rc < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }

        let stream_revents = fds[1].revents;
        if stream_revents & libc::POLLIN != 0 {
            match stream.read(&mut output) {
                Ok(0) => return Ok(InteractiveMonitorExit::PrimaryClosed),
                Ok(n) => {
                    stdout.write_all(&output[..n])?;
                    stdout.flush()?;
                }
                Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(err) => return Err(err),
            }
        }

        if stream_revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            return Ok(InteractiveMonitorExit::PrimaryClosed);
        }

        let stdin_revents = fds[0].revents;
        if stdin_revents & libc::POLLIN != 0 {
            match stdin.read(&mut input) {
                Ok(0) => return Ok(InteractiveMonitorExit::Detached),
                Ok(n) => {
                    let start = 0;
                    for (index, byte) in input[..n].iter().enumerate() {
                        if *byte == 0x1d {
                            if start < index {
                                stream.write_all(&input[start..index])?;
                                stream.flush()?;
                            }
                            return Ok(InteractiveMonitorExit::Detached);
                        }
                    }

                    stream.write_all(&input[..n])?;
                    stream.flush()?;
                }
                Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
                Err(err) => return Err(err),
            }
        }
    }
}

fn stream_to_stdout(stream: &mut UnixStream) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    let mut buf = [0_u8; 8192];

    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                stdout.write_all(&buf[..n])?;
                stdout.flush()?;
            }
            Err(ref err) if err.kind() == io::ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }

    Ok(())
}

fn run_session(config: Config) -> Result<(), Box<dyn std::error::Error>> {
    let mut writer = open_serial(&config)?;
    let reader = writer.try_clone()?;

    let serial = aria_serial_for_port(&config.device);
    let labels = ProbeLabels::load();
    let display = match serial
        .as_deref()
        .and_then(|serial| labels.for_serial(serial).map(|label| (label, serial)))
    {
        Some((label, serial)) => format!("{label} · {serial} · {}", config.device),
        None => config.device.clone(),
    };
    eprintln!("connected: {display} @ {} baud", config.baud);
    eprintln!("log: {}", config.log_path);
    eprintln!("monitor: hush monitor {}", config.monitor_name);
    eprintln!("monitor socket: {}", config.monitor_socket_path);
    let history_path = default_history_path();
    let (mut history, mut history_file) = match history_path.as_deref() {
        Some(path) => match open_history(path) {
            Ok((history, file)) => {
                eprintln!("history: {}", path.display());
                (history, Some(file))
            }
            Err(err) => {
                eprintln!("history disabled: {}: {err}", path.display());
                (CommandHistory::default(), None)
            }
        },
        None => {
            eprintln!("history disabled: HOME and XDG_STATE_HOME are not set");
            (CommandHistory::default(), None)
        }
    };
    eprintln!("empty Enter waits for '$' and pauses; Ctrl-T q quits");

    let stop = Arc::new(AtomicBool::new(false));
    let monitor = Arc::new(MonitorHub::default());
    let screen = Screen::new(monitor.clone());
    let (input_tx, input_rx) = mpsc::channel();
    let monitor_handle = spawn_monitor_acceptor(
        &config.monitor_socket_path,
        stop.clone(),
        monitor,
        input_tx.clone(),
    )?;
    #[cfg(unix)]
    let _probe_file = serial.as_deref().and_then(|serial| {
        MonitorProbeFile::write(&config.monitor_socket_path, serial, &config.device).ok()
    });

    let _tty = TtyGuard::enter_raw()?;
    spawn_stdin_reader(input_tx);

    let output_state = Arc::new(Mutex::new(OutputState::default()));

    let reader_handle = spawn_reader(
        reader,
        stop.clone(),
        output_state.clone(),
        screen.clone(),
        config.log_path.clone(),
    )?;

    let mut input = Vec::with_capacity(INPUT_MAX);
    let mut prefix = false;
    let mut escape_sequence = EscapeSequence::default();

    while let Ok(ch) = input_rx.recv() {
        if prefix {
            prefix = false;
            match ch {
                b'q' => break,
                b'?' => {
                    let is_paused = output_state.lock().unwrap().paused;
                    show_help(&screen, &input, is_paused);
                }
                b'l' => {
                    print_locked(&screen, b"\x1b[2J\x1b[H");
                    if output_state.lock().unwrap().paused {
                        redraw_input(&screen, &input);
                    }
                }
                b'r' => {
                    let hidden = {
                        let mut state = output_state.lock().unwrap();
                        state.paused = false;
                        state.wait_for_prompt = false;
                        mem::take(&mut state.hidden)
                    };
                    if !hidden.is_empty() {
                        print_locked(&screen, b"\r\n");
                        print_locked(&screen, &hidden);
                    }
                }
                0x14 => writer.write_all(&[0x14])?,
                _ => {}
            }
            continue;
        }

        let (consumed, history_direction) = escape_sequence.consume(ch);
        if let Some(direction) = history_direction {
            if let Some(recalled) = history.navigate(direction, &input) {
                input = recalled;
                redraw_input(&screen, &input);
            }
        }
        if consumed {
            continue;
        }

        match ch {
            0x14 => prefix = true,
            b'\r' | b'\n' => {
                let was_paused = output_state.lock().unwrap().paused;
                if input.is_empty() && !was_paused {
                    {
                        let mut state = output_state.lock().unwrap();
                        state.paused = false;
                        state.wait_for_prompt = true;
                        state.hidden.clear();
                    }
                    writer.write_all(config.newline.bytes())?;
                    writer.flush()?;
                    continue;
                }

                if was_paused {
                    print_locked(&screen, b"\r\x1b[K");
                    let hidden = {
                        let mut state = output_state.lock().unwrap();
                        state.paused = false;
                        mem::take(&mut state.hidden)
                    };
                    if !hidden.is_empty() {
                        print_locked(&screen, &hidden);
                        if !matches!(hidden.last(), Some(b'\n' | b'\r')) {
                            print_locked(&screen, b"\r\n");
                        }
                    }
                }

                output_state.lock().unwrap().wait_for_prompt = false;
                writer.write_all(&input)?;
                writer.write_all(config.newline.bytes())?;
                writer.flush()?;

                if history.record(&input) {
                    if let Some(file) = history_file.as_mut() {
                        if let Err(err) = persist_history(file, &input) {
                            eprintln!("\r\nhistory write failed: {err}");
                            history_file = None;
                        }
                    }
                }
                input.clear();
            }
            0x15 if !input.is_empty() => {
                input.clear();
                redraw_input(&screen, &input);
            }
            0x7f | 0x08 if !input.is_empty() => {
                input.pop();
                redraw_input(&screen, &input);
            }
            0x03 => {
                writer.write_all(&[0x03])?;
                writer.flush()?;
            }
            0x20..=0x7e if input.len() + 1 < INPUT_MAX => {
                input.push(ch);
                print_locked(&screen, &[ch]);
            }
            _ => {}
        }
    }

    stop.store(true, Ordering::Relaxed);
    let _ = reader_handle.join();
    let _ = monitor_handle.join();
    let _ = fs::remove_file(&config.monitor_socket_path);
    eprintln!("\nbye");
    eprintln!("log: {}", config.log_path);
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(unix)]
    if env::args().nth(1).as_deref() == Some("rtt") {
        return run_rtt_cli(env::args().collect());
    }
    let command = match parse_args() {
        Ok(command) => command,
        Err(code) => std::process::exit(code),
    };

    match command {
        Command::Session(config) => run_session(config),
        Command::Monitor(config) => Ok(run_monitor(config)?),
        Command::Sessions => Ok(run_sessions()?),
    }
}

#[cfg(unix)]
fn run_rtt_cli(args: Vec<String>) -> Result<(), Box<dyn std::error::Error>> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use hush::rtt::{self, RttConfig, RttSession};
    use serde_json::json;
    let sub = args.get(2).map(String::as_str).unwrap_or("help");
    let option_end = args.iter().position(|a| a == "--").unwrap_or(args.len());
    let arg = |flag: &str| -> Option<String> {
        args[..option_end]
            .iter()
            .position(|a| a == flag)
            .and_then(|i| args.get(i + 1).filter(|_| i + 1 < option_end))
            .cloned()
    };
    let name = || -> Result<String, io::Error> {
        args.get(3)
            .filter(|s| !s.starts_with('-'))
            .cloned()
            .or_else(|| arg("--session"))
            .ok_or_else(|| io::Error::other("RTT session name required"))
    };
    match sub {
        "probes" => println!("{}", serde_json::to_string_pretty(&rtt::list_probes())?),
        "sessions" => println!("{}", serde_json::to_string_pretty(&rtt::sessions()?)?),
        "resolve-loan" => {
            let probe = arg("--probe").ok_or_else(|| io::Error::other("--probe required"))?;
            let confirm_idle = args[..option_end].iter().any(|a| a == "--confirm-idle");
            rtt::resolve_loan(&probe, confirm_idle).map_err(io::Error::other)?;
            println!("probe loan record cleared for {probe}");
        }
        "start" => {
            let session_name = arg("--session").ok_or_else(|| io::Error::other("--session required"))?;
            let config = RttConfig {
                session_name,
                probe: arg("--probe").ok_or_else(|| io::Error::other("--probe required"))?,
                chip: arg("--chip").ok_or_else(|| io::Error::other("--chip required"))?,
                target_yaml: arg("--target-yaml").map(PathBuf::from),
                elf: arg("--elf").map(PathBuf::from),
                scan_start: arg("--rtt-address").map(|s| parse_address(&s)).transpose()?,
                auto_scan: args.iter().any(|a| a == "--auto-rtt"),
                poll_ms: arg("--poll-ms").map(|s| s.parse()).transpose()?.unwrap_or(20),
                protocol: arg("--protocol").unwrap_or_else(|| "swd".into()),
                speed_khz: arg("--speed").map(|s| s.parse()).transpose()?.unwrap_or(1000),
                allow_borrow: !args.iter().any(|a| a == "--deny-borrow"),
            };
            let session = RttSession::start(config).map_err(io::Error::other)?;
            let status = session.display_status();
            if let Some(label) = &status.probe_label {
                eprintln!("RTT session: {label} · {} · {}", status.probe, status.socket_path);
            } else {
                eprintln!("RTT session: {}", status.socket_path);
            }
            let mut seq = 0;
            loop {
                let (events, stopped) = session.events_since(seq, Duration::from_secs(1));
                for event in events {
                    seq = event.seq;
                    println!("{}", serde_json::to_string(&event)?);
                }
                if stopped { break; }
            }
        }
        "observe" => {
            let channel = arg("--channel").map(|s| s.parse()).transpose()?;
            let since = arg("--since").map(|s| s.parse()).transpose()?.unwrap_or(0);
            rtt::observe(&name()?, channel, since, arg("--instance-id").as_deref())
                .map_err(io::Error::other)?;
        }
        "status" => println!("{}", rtt::request(&name()?, json!({"op":"status"})).map_err(io::Error::other)?),
        "send" | "write" => {
            let channel: usize = arg("--channel").ok_or_else(|| io::Error::other("--channel required; select a down channel from rtt status"))?.parse()?;
            let bytes = match (arg("--text"), arg("--hex")) {
                (Some(text), None) => {
                    let ending = match arg("--newline").as_deref().unwrap_or("lf") {
                        "lf" => hush::LineEnding::Lf,
                        "cr" => hush::LineEnding::Cr,
                        "crlf" => hush::LineEnding::Crlf,
                        "none" => hush::LineEnding::None,
                        _ => return Err(io::Error::other("--newline must be lf, cr, crlf or none").into()),
                    };
                    hush::encode_payload(hush::PayloadMode::Text, &text, ending)?
                }
                (None, Some(hex)) => hush::parse_hex(&hex)?,
                _ => return Err(io::Error::other("Specify exactly one of --text or --hex").into()),
            };
            if bytes.is_empty() || bytes.len() > 16_384 {
                return Err(io::Error::other("RTT payload must contain 1 to 16384 bytes").into());
            }
            let result = rtt::request(&name()?, json!({"op":"write","channel":channel,"dataBase64":STANDARD.encode(bytes),"instanceId":arg("--instance-id")})).map_err(io::Error::other)?;
            println!("{}", result);
        }
        "acquire" => println!("{}", rtt::request(&name()?, json!({
            "op":"acquire", "owner":arg("--owner").unwrap_or_else(|| "agent".into()),
            "reason":arg("--reason").unwrap_or_else(|| "inspect".into()),
            "requestId":arg("--request-id")
        })).map_err(io::Error::other)?),
        "release" => println!("{}", rtt::request(&name()?, json!({
            "op":"release", "lease":arg("--lease").ok_or_else(|| io::Error::other("--lease required"))?,
            "outcome":arg("--outcome").unwrap_or_else(|| "success".into()),
            "nextElf":arg("--next-elf")
        })).map_err(io::Error::other)?),
        "exec" => {
            let session_name = name()?;
            let command_at = args.iter().position(|a| a == "--")
                .ok_or_else(|| io::Error::other("use -- before the external command"))?;
            let program = args.get(command_at + 1).ok_or_else(|| io::Error::other("command required"))?;
            let reason = arg("--reason").unwrap_or_else(|| "inspect".into());
            let loan = rtt::request(&session_name, json!({
                "op":"acquire", "owner":arg("--owner").unwrap_or_else(|| "agent".into()), "reason":reason
            })).map_err(io::Error::other)?;
            let token = loan["lease"].as_str().ok_or_else(|| io::Error::other("missing lease token"))?;
            let result = std::process::Command::new(program).args(&args[command_at+2..]).status();
            let success = result.as_ref().is_ok_and(|s| s.success());
            let released = rtt::request(&session_name, json!({
                "op":"release", "lease":token, "outcome":if success {"success"} else {"failed"},
                "nextElf":if success {arg("--next-elf")} else {None}
            }));
            if let Err(e) = released { return Err(io::Error::other(format!("probe not returned: {e}")).into()); }
            let status = result?;
            if !status.success() { std::process::exit(status.code().unwrap_or(1)); }
        }
        _ => eprintln!("Usage: hush rtt probes|sessions|start|observe|status|send|acquire|release|exec|resolve-loan\n\
            start: --session NAME --probe VID:PID:SERIAL --chip CHIP [--target-yaml FILE] [--elf FILE|--rtt-address HEX] [--speed KHZ]\n\
            observe: SESSION [--channel N] [--since SEQ] [--instance-id ID]\n\
            send: SESSION --channel N (--text TEXT [--newline lf|cr|crlf|none] | --hex HEX) [--instance-id ID]\n\
            acquire: SESSION --owner NAME --reason inspect|flash [--request-id ID]\n\
            release: SESSION --lease TOKEN [--outcome success|failed] [--next-elf FILE]\n\
            exec: SESSION --owner NAME --reason inspect|flash [--next-elf FILE] -- COMMAND ARGS...\n\
            resolve-loan: --probe VID:PID:SERIAL --confirm-idle"),
    }
    Ok(())
}

#[cfg(unix)]
fn parse_address(value: &str) -> Result<u64, std::num::ParseIntError> {
    if let Some(hex) = value.strip_prefix("0x") {
        u64::from_str_radix(hex, 16)
    } else {
        value.parse()
    }
}

#[cfg(windows)]
fn run_interactive_monitor(mut stream: UnixStream) -> io::Result<InteractiveMonitorExit> {
    let _tty = TtyGuard::enter_raw()?;
    let (tx, rx) = mpsc::sync_channel::<io::Result<Vec<u8>>>(64);
    let (input_tx, input_rx) = mpsc::channel();
    spawn_stdin_reader(input_tx);
    let mut reader = stream.try_clone()?;
    thread::spawn(move || {
        let mut buf = [0_u8; 8192];
        loop {
            let event = reader.read(&mut buf).map(|n| buf[..n].to_vec());
            let done = event.as_ref().map_or(true, |data| data.is_empty());
            if tx.send(event).is_err() || done {
                break;
            }
        }
    });
    let result = (|| {
        let mut stdout = io::stdout().lock();
        loop {
            // Limit input per iteration so a busy keyboard cannot starve output.
            for _ in 0..256 {
                match input_rx.try_recv() {
                    Ok(0x1d) => return Ok(InteractiveMonitorExit::Detached),
                    Ok(byte) => stream.write_all(&[byte])?,
                    Err(mpsc::TryRecvError::Empty) => break,
                    Err(mpsc::TryRecvError::Disconnected) => {
                        return Ok(InteractiveMonitorExit::Detached)
                    }
                }
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(Ok(data)) if data.is_empty() => {
                    return Ok(InteractiveMonitorExit::PrimaryClosed)
                }
                Ok(Ok(data)) => {
                    stdout.write_all(&data)?;
                    stdout.flush()?;
                }
                Ok(Err(error)) => return Err(error),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Ok(InteractiveMonitorExit::PrimaryClosed)
                }
            }
        }
    })();
    let _ = stream.shutdown(std::net::Shutdown::Both);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn uart_monitor_metadata_does_not_follow_a_reused_socket_name() {
        let dir =
            hush::runtime_directory().join(format!("hush-monitor-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let socket = dir.join("monitor.sock");
        let socket_path = socket.to_str().unwrap();
        let first = UnixListener::bind(&socket).unwrap();
        let identity =
            MonitorProbeFile::write(socket_path, "ARIA-000000000000001A", "/dev/cu.test").unwrap();
        assert_eq!(
            fs::read_to_string(&identity.0).unwrap(),
            "ARIA-000000000000001A\n/dev/cu.test\n"
        );
        fs::remove_file(&socket).unwrap();
        let second = UnixListener::bind(&socket).unwrap();
        assert_ne!(monitor_probe_path(socket_path).unwrap().0, identity.0);
        drop(identity);
        drop((first, second));
        fs::remove_file(socket).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn parses_up_and_down_arrow_sequences() {
        let mut sequence = EscapeSequence::default();

        assert_eq!(sequence.consume(0x1b), (true, None));
        assert_eq!(sequence.consume(b'['), (true, None));
        assert_eq!(
            sequence.consume(b'A'),
            (true, Some(HistoryDirection::Previous))
        );
        assert_eq!(sequence.consume(b'x'), (false, None));

        assert_eq!(sequence.consume(0x1b), (true, None));
        assert_eq!(sequence.consume(b'['), (true, None));
        assert_eq!(sequence.consume(b'B'), (true, Some(HistoryDirection::Next)));

        assert_eq!(sequence.consume(0x1b), (true, None));
        assert_eq!(sequence.consume(b'O'), (true, None));
        assert_eq!(
            sequence.consume(b'A'),
            (true, Some(HistoryDirection::Previous))
        );
    }

    #[test]
    fn consumes_a_complete_non_history_csi_sequence() {
        let mut sequence = EscapeSequence::default();

        assert_eq!(sequence.consume(0x1b), (true, None));
        assert_eq!(sequence.consume(b'['), (true, None));
        assert_eq!(sequence.consume(b'3'), (true, None));
        assert_eq!(sequence.consume(b'~'), (true, None));
        assert_eq!(sequence.consume(b'x'), (false, None));
    }

    #[test]
    fn navigates_history_and_restores_the_draft() {
        let mut history = CommandHistory::default();
        history.record(b"first");
        history.record(b"second");

        assert_eq!(
            history.navigate(HistoryDirection::Previous, b"draft"),
            Some(b"second".to_vec())
        );
        assert_eq!(
            history.navigate(HistoryDirection::Previous, b"second"),
            Some(b"first".to_vec())
        );
        assert_eq!(
            history.navigate(HistoryDirection::Previous, b"first"),
            Some(b"first".to_vec())
        );
        assert_eq!(
            history.navigate(HistoryDirection::Next, b"first"),
            Some(b"second".to_vec())
        );
        assert_eq!(
            history.navigate(HistoryDirection::Next, b"second"),
            Some(b"draft".to_vec())
        );
        assert_eq!(history.navigate(HistoryDirection::Next, b"draft"), None);
    }

    #[test]
    fn records_only_non_empty_commands_and_resets_navigation() {
        let mut history = CommandHistory::default();
        history.record(b"");
        assert_eq!(history.navigate(HistoryDirection::Previous, b""), None);

        history.record(b"one");
        assert_eq!(
            history.navigate(HistoryDirection::Previous, b"draft"),
            Some(b"one".to_vec())
        );
        history.record(b"two");
        assert_eq!(
            history.navigate(HistoryDirection::Previous, b""),
            Some(b"two".to_vec())
        );
    }

    #[test]
    fn loads_only_the_most_recent_valid_history_entries() {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"\n");
        for index in 0..=HISTORY_MAX {
            bytes.extend_from_slice(format!("command-{index}\r\n").as_bytes());
        }

        let history = CommandHistory::from_bytes(&bytes);
        assert_eq!(history.entries.len(), HISTORY_MAX);
        assert_eq!(history.entries.first().unwrap(), b"command-1");
        assert_eq!(
            history.entries.last().unwrap(),
            format!("command-{HISTORY_MAX}").as_bytes()
        );
    }

    #[test]
    fn monitor_socket_roundtrip_duplicate_owner_and_cleanup() {
        let path = socket_path_for_session(&format!("test-{}", std::process::id()));
        let listener = bind_monitor_listener(&path).unwrap();
        assert_eq!(
            bind_monitor_listener(&path).unwrap_err().kind(),
            io::ErrorKind::AddrInUse
        );
        // The duplicate-owner liveness probe connected without sending input.
        let (probe, _) = listener.accept().unwrap();
        drop(probe);
        let mut client = UnixStream::connect(&path).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        client.write_all(b"help\r").unwrap();
        let mut input = [0; 5];
        server.read_exact(&mut input).unwrap();
        assert_eq!(&input, b"help\r");
        server.write_all(b"uart:~$ ").unwrap();
        let mut output = [0; 8];
        client.read_exact(&mut output).unwrap();
        assert_eq!(&output, b"uart:~$ ");
        drop(client);
        drop(server);
        drop(listener);
        fs::remove_file(&path).unwrap();
        assert!(!Path::new(&path).exists());
    }

    #[test]
    fn persists_history_and_loads_it_after_reopen() {
        let directory = env::temp_dir().join(format!(
            "hush-history-test-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = directory.join("history");

        let (mut history, mut file) = open_history(&path).unwrap();
        assert!(history.record(b"persisted command"));
        persist_history(&mut file, b"persisted command").unwrap();
        drop(file);

        let (mut reopened, file) = open_history(&path).unwrap();
        assert_eq!(
            reopened.navigate(HistoryDirection::Previous, b""),
            Some(b"persisted command".to_vec())
        );
        #[cfg(unix)]
        assert_eq!(file.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        drop(file);

        fs::remove_file(&path).unwrap();
        fs::remove_dir(&directory).unwrap();
    }
}
