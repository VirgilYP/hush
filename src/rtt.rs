//! One RTT probe owner with local, read-only subscribers and explicit probe loans.
use crate::probe_labels::{with_label, ProbeLabels};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use probe_rs::config::Registry;
use probe_rs::probe::{list::Lister, WireProtocol};
use probe_rs::rtt::{find_rtt_control_block_in_raw_file, ChannelMode, Rtt, ScanRegion};
use probe_rs::Permissions;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const HISTORY_EVENTS: usize = 4096;
const RELEASE_TIMEOUT: Duration = Duration::from_secs(8);
const WRITE_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_WRITE_BYTES: usize = 16_384;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RttConfig {
    pub session_name: String,
    pub probe: String,
    pub chip: String,
    pub target_yaml: Option<PathBuf>,
    pub elf: Option<PathBuf>,
    pub scan_start: Option<u64>,
    #[serde(default)]
    pub auto_scan: bool,
    #[serde(default = "default_poll_ms")]
    pub poll_ms: u64,
    pub protocol: String,
    pub speed_khz: u32,
    pub allow_borrow: bool,
}

fn default_poll_ms() -> u64 {
    20
}

impl RttConfig {
    fn validate(&self) -> Result<(), String> {
        if self.session_name.is_empty()
            || !self
                .session_name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err("session name must use letters, numbers, - or _".into());
        }
        if self.chip.trim().is_empty() || self.probe.trim().is_empty() {
            return Err("select a chip and a specific probe".into());
        }
        if self.elf.is_none() && self.scan_start.is_none() && !self.auto_scan {
            return Err("supply a matching ELF or an explicit RTT control block address".into());
        }
        if !(1..=1000).contains(&self.poll_ms) {
            return Err("RTT polling interval must be 1 to 1000 ms".into());
        }
        if self.speed_khz == 0 {
            return Err("SWD/JTAG speed must be positive".into());
        }
        if !matches!(self.protocol.as_str(), "swd" | "jtag") {
            return Err("protocol must be swd or jtag".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeInfo {
    pub selector: String,
    pub display_name: String,
}

pub fn list_probes() -> Vec<ProbeInfo> {
    list_probes_with_labels(&ProbeLabels::load())
}

pub fn list_probes_with_labels(labels: &ProbeLabels) -> Vec<ProbeInfo> {
    Lister::new()
        .list_all()
        .into_iter()
        .map(|p| {
            let interface = p.interface.map(|n| format!("-{n}")).unwrap_or_default();
            let serial = p
                .serial_number
                .as_ref()
                .map(|s| format!(":{s}"))
                .unwrap_or_default();
            ProbeInfo {
                selector: format!(
                    "{:04x}:{:04x}{interface}{serial}",
                    p.vendor_id, p.product_id
                ),
                display_name: with_label(
                    labels.for_usb(p.vendor_id, p.product_id, p.serial_number.as_deref()),
                    p.to_string(),
                ),
            }
        })
        .collect()
}

fn probe_lock_key(selector: &str) -> String {
    if let Ok(parsed) = selector.parse() {
        let probes = Lister::new().list(Some(&parsed));
        if probes.len() == 1 {
            let probe = &probes[0];
            let interface = probe.interface.map(|n| format!("-{n}")).unwrap_or_default();
            let serial = probe
                .serial_number
                .as_ref()
                .map(|s| format!(":{s}"))
                .unwrap_or_default();
            return format!(
                "{:04x}:{:04x}{interface}{serial}",
                probe.vendor_id, probe.product_id
            );
        }
    }
    selector.to_lowercase()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RttEvent {
    pub protocol_version: u8,
    pub instance_id: String,
    pub source: String,
    pub seq: u64,
    pub epoch: u64,
    pub time_ms: u128,
    pub kind: String,
    pub channel: Option<usize>,
    pub data_base64: Option<String>,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RttStatus {
    pub protocol_version: u8,
    pub instance_id: String,
    pub session_name: String,
    pub probe: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe_label: Option<String>,
    pub state: String,
    pub desired: bool,
    pub borrower: Option<String>,
    pub reason: Option<String>,
    pub observers: usize,
    pub last_seq: u64,
    pub log_prefix: String,
    pub socket_path: String,
    #[serde(default)]
    pub address: Option<u64>,
    #[serde(default)]
    pub address_source: Option<String>,
    #[serde(default)]
    pub down_channels: Vec<RttDownChannel>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RttDownChannel {
    pub number: usize,
    pub name: Option<String>,
}

struct Lease {
    token: String,
    request_id: Option<String>,
    owner: String,
    reason: String,
}

struct State {
    status: RttStatus,
    lease: Option<Lease>,
    last_released_token: Option<String>,
    events: VecDeque<RttEvent>,
    epoch: u64,
    stopped: bool,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

impl Shared {
    fn emit(
        &self,
        kind: &str,
        channel: Option<usize>,
        data: Option<&[u8]>,
        message: Option<String>,
    ) {
        let mut s = self.state.lock().unwrap();
        s.status.last_seq += 1;
        if matches!(kind, "attaching" | "waiting" | "needsImage" | "stopped") {
            s.status.address = None;
            s.status.address_source = None;
            s.status.down_channels.clear();
        }
        if kind == "live" {
            s.epoch += 1;
        }
        if matches!(
            kind,
            "live" | "waiting" | "leased" | "releasing" | "stopped" | "needsImage" | "attaching"
        ) {
            s.status.state = kind.to_string();
        }
        let event = RttEvent {
            protocol_version: 1,
            instance_id: s.status.instance_id.clone(),
            source: "rtt".into(),
            seq: s.status.last_seq,
            epoch: s.epoch,
            time_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis(),
            kind: kind.to_string(),
            channel,
            data_base64: data.map(|bytes| STANDARD.encode(bytes)),
            message,
        };
        s.events.push_back(event);
        if s.events.len() > HISTORY_EVENTS {
            s.events.pop_front();
        }
        self.changed.notify_all();
    }

    fn read_since(&self, after: u64, wait: Duration) -> (Vec<RttEvent>, bool) {
        let mut s = self.state.lock().unwrap();
        if s.status.last_seq <= after && !s.stopped {
            let result = self.changed.wait_timeout(s, wait).unwrap();
            s = result.0;
        }
        (
            s.events.iter().filter(|e| e.seq > after).cloned().collect(),
            s.stopped,
        )
    }
}

enum WorkerCommand {
    Pause(Sender<()>),
    Resume,
    Stop(Sender<()>),
    Write(PendingWrite),
}

struct PendingWrite {
    channel: usize,
    bytes: Vec<u8>,
    written: usize,
    deadline: Instant,
    cancelled: Arc<AtomicBool>,
    reply: Sender<Result<usize, String>>,
    origin: &'static str,
}

impl PendingWrite {
    fn step(
        &mut self,
        write: impl FnOnce(&[u8]) -> Result<usize, String>,
    ) -> Option<Result<usize, String>> {
        let failure = |message: String| {
            Err(format!(
                "{message}; {} of {} bytes sent. Do not automatically resend.",
                self.written,
                self.bytes.len()
            ))
        };
        if self.cancelled.load(Ordering::Acquire) || Instant::now() >= self.deadline {
            return Some(failure("RTT send timed out or was cancelled".into()));
        }
        match write(&self.bytes[self.written..]) {
            Ok(n) if n <= self.bytes.len() - self.written => {
                self.written += n;
                (self.written == self.bytes.len()).then_some(Ok(self.written))
            }
            Ok(_) => Some(failure("Invalid RTT write count".into())),
            Err(error) => Some(failure(error)),
        }
    }
}

pub struct RttSession {
    _probe_lock: File,
    lease_marker: PathBuf,
    operation: Mutex<()>,
    shared: Arc<Shared>,
    tx: Sender<WorkerCommand>,
    worker: Mutex<Option<JoinHandle<()>>>,
    server: Mutex<Option<JoinHandle<()>>>,
    config: Arc<Mutex<RttConfig>>,
}

pub fn runtime_dir() -> io::Result<PathBuf> {
    // macOS temp_dir() lives under /var/folders and can exceed the Unix socket path limit.
    let dir = PathBuf::from("/tmp").join(format!("hush-rtt-{}", unsafe { libc::geteuid() }));
    match fs::create_dir(&dir) {
        Ok(()) => fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))?,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::symlink_metadata(&dir)?;
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "unsafe RTT runtime directory",
        ));
    }
    Ok(dir)
}

pub fn session_socket(name: &str) -> io::Result<PathBuf> {
    if name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid RTT session name",
        ));
    }
    Ok(runtime_dir()?.join(format!("{name}.sock")))
}

impl RttSession {
    pub fn start(config: RttConfig) -> Result<Arc<Self>, String> {
        config.validate()?;
        let (probe_lock, lease_marker) = reserve_probe(&config.probe)?;
        let socket_path = session_socket(&config.session_name).map_err(|e| e.to_string())?;
        if socket_path.exists() {
            if UnixStream::connect(&socket_path).is_ok() {
                return Err(format!(
                    "RTT session already running: {}",
                    config.session_name
                ));
            }
            fs::remove_file(&socket_path).map_err(|e| e.to_string())?;
        }
        let listener = UnixListener::bind(&socket_path).map_err(|e| e.to_string())?;
        fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let prefix = runtime_dir().map_err(|e| e.to_string())?.join(format!(
            "{}-{}",
            config.session_name,
            Uuid::new_v4()
        ));
        let status = RttStatus {
            protocol_version: 1,
            instance_id: Uuid::new_v4().to_string(),
            session_name: config.session_name.clone(),
            probe: config.probe.clone(),
            probe_label: None,
            state: "attaching".into(),
            desired: true,
            borrower: None,
            reason: None,
            observers: 0,
            last_seq: 0,
            log_prefix: prefix.to_string_lossy().into_owned(),
            socket_path: socket_path.to_string_lossy().into_owned(),
            address: None,
            address_source: None,
            down_channels: Vec::new(),
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                status,
                lease: None,
                last_released_token: None,
                events: VecDeque::new(),
                epoch: 0,
                stopped: false,
            }),
            changed: Condvar::new(),
        });
        let config = Arc::new(Mutex::new(config));
        let (tx, rx) = mpsc::channel();
        let worker_shared = shared.clone();
        let worker_config = config.clone();
        let worker = thread::spawn(move || worker_loop(worker_config, prefix, worker_shared, rx));
        let session = Arc::new(Self {
            _probe_lock: probe_lock,
            lease_marker,
            operation: Mutex::new(()),
            shared,
            tx,
            worker: Mutex::new(Some(worker)),
            server: Mutex::new(None),
            config,
        });
        let server_session = Arc::downgrade(&session);
        let server = thread::spawn(move || accept_loop(listener, server_session));
        *session.server.lock().unwrap() = Some(server);
        Ok(session)
    }

    pub fn status(&self) -> RttStatus {
        self.shared.state.lock().unwrap().status.clone()
    }

    pub fn display_status(&self) -> RttStatus {
        let mut status = self.status();
        status.probe_label = ProbeLabels::load()
            .for_selector(&status.probe)
            .map(str::to_owned);
        status
    }
    pub fn events_since(&self, after: u64, wait: Duration) -> (Vec<RttEvent>, bool) {
        self.shared.read_since(after, wait)
    }

    pub fn acquire(
        &self,
        owner: &str,
        reason: &str,
        request_id: Option<&str>,
    ) -> Result<String, String> {
        let _operation = self.operation.lock().unwrap();
        if owner.trim().is_empty() || reason.trim().is_empty() {
            return Err("owner and reason required".into());
        }
        if !self.config.lock().unwrap().allow_borrow {
            return Err("probe borrowing disabled by user".into());
        }
        let token = Uuid::new_v4().to_string();
        {
            let mut s = self.shared.state.lock().unwrap();
            if let Some(lease) = &s.lease {
                if request_id.is_some()
                    && lease.request_id.as_deref() == request_id
                    && lease.owner == owner
                    && lease.reason == reason
                    && s.status.state == "leased"
                {
                    return Ok(lease.token.clone());
                }
                return Err("probe already borrowed or releasing".into());
            }
            if s.stopped {
                return Err("RTT session closed".into());
            }
            s.lease = Some(Lease {
                token: token.clone(),
                request_id: request_id.map(str::to_owned),
                owner: owner.into(),
                reason: reason.into(),
            });
            s.status.borrower = Some(owner.into());
            s.status.reason = Some(reason.into());
        }
        self.shared
            .emit("releasing", None, None, Some(format!("{owner}: {reason}")));
        let (ack_tx, ack_rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::Pause(ack_tx))
            .map_err(|e| e.to_string())?;
        ack_rx
            .recv_timeout(RELEASE_TIMEOUT)
            .map_err(|_| "probe release not confirmed; operation must not start".to_string())?;
        let marker = json!({
            "protocolVersion":1,
            "instanceId":self.status().instance_id,
            "owner":owner,
            "reason":reason,
            "lease":token.clone(),
            "timeMs":SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
        });
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&self.lease_marker)
            .map_err(|e| format!("probe released but loan record failed: {e}"))?;
        serde_json::to_writer(&mut file, &marker).map_err(|e| e.to_string())?;
        file.write_all(b"\n").map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        self.shared
            .emit("leased", None, None, Some(format!("{owner}: {reason}")));
        Ok(token)
    }

    pub fn release(
        &self,
        token: &str,
        outcome: &str,
        next_elf: Option<PathBuf>,
    ) -> Result<(), String> {
        let _operation = self.operation.lock().unwrap();
        let reason = {
            let s = self.shared.state.lock().unwrap();
            let Some(lease) = &s.lease else {
                if s.last_released_token.as_deref() == Some(token) {
                    return Ok(());
                }
                return Err("no active probe loan".into());
            };
            if lease.token != token {
                return Err("invalid probe loan token".into());
            }
            lease.reason.clone()
        };
        if let Err(error) = fs::remove_file(&self.lease_marker) {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(format!("could not clear probe loan record: {error}"));
            }
        }
        {
            let mut s = self.shared.state.lock().unwrap();
            s.lease = None;
            s.last_released_token = Some(token.to_owned());
            s.status.borrower = None;
            s.status.reason = None;
        }
        if reason == "flash" && (outcome != "success" || next_elf.is_none()) {
            self.shared.emit("needsImage", None, None,
                Some("flash result or new ELF unknown; supply the verified image before reconnecting".into()));
            return Ok(());
        }
        if let Some(path) = next_elf {
            let scan_fallback = if reason == "flash" {
                None
            } else {
                self.config.lock().unwrap().scan_start
            };
            if let Err(error) = validate_elf(&path, scan_fallback) {
                self.shared.emit("needsImage", None, None, Some(error));
                return Ok(());
            }
            self.config.lock().unwrap().elf = Some(path);
        }
        if self.status().desired {
            self.shared.emit("attaching", None, None, None);
            self.tx
                .send(WorkerCommand::Resume)
                .map_err(|e| e.to_string())?;
        } else {
            self.shared.emit("stopped", None, None, None);
        }
        Ok(())
    }

    /// Send through the existing probe worker; local observers remain read-only.
    pub fn write(&self, channel: usize, bytes: Vec<u8>) -> Result<usize, String> {
        self.write_from(channel, bytes, "local")
    }

    fn write_from(
        &self,
        channel: usize,
        bytes: Vec<u8>,
        origin: &'static str,
    ) -> Result<usize, String> {
        if bytes.is_empty() || bytes.len() > MAX_WRITE_BYTES {
            return Err(format!(
                "RTT payload must contain 1 to {MAX_WRITE_BYTES} bytes"
            ));
        }
        let _operation = self
            .operation
            .try_lock()
            .map_err(|_| "Another RTT operation is in progress")?;
        let status = self.status();
        if status.state != "live" || status.borrower.is_some() {
            return Err(format!(
                "RTT is {}; shell input requires live capture",
                status.state
            ));
        }
        if !status.down_channels.iter().any(|ch| ch.number == channel) {
            return Err(format!("Target has no RTT down channel {channel}"));
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let (reply, rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::Write(PendingWrite {
                channel,
                bytes,
                written: 0,
                deadline: Instant::now() + WRITE_TIMEOUT,
                cancelled: cancelled.clone(),
                reply,
                origin,
            }))
            .map_err(|e| e.to_string())?;
        let result = rx.recv_timeout(Duration::from_secs(5));
        cancelled.store(true, Ordering::Release);
        result.map_err(|_| "RTT send acknowledgement unavailable; data may have been partially sent. Do not automatically resend.".to_string())?
    }

    pub fn pause(&self) -> Result<(), String> {
        let _operation = self.operation.lock().unwrap();
        {
            self.shared.state.lock().unwrap().status.desired = false;
        }
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::Pause(tx))
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(RELEASE_TIMEOUT)
            .map_err(|_| "probe release not confirmed".to_string())?;
        if self.status().borrower.is_none() {
            self.shared.emit("stopped", None, None, None);
        }
        Ok(())
    }

    pub fn resume(&self) -> Result<(), String> {
        let _operation = self.operation.lock().unwrap();
        self.resume_inner()
    }

    fn resume_inner(&self) -> Result<(), String> {
        {
            let mut s = self.shared.state.lock().unwrap();
            if s.lease.is_some() {
                return Err("probe is borrowed".into());
            }
            if s.status.state == "needsImage" {
                return Err("set the verified ELF before reconnecting".into());
            }
            s.status.desired = true;
        }
        self.shared.emit("attaching", None, None, None);
        self.tx
            .send(WorkerCommand::Resume)
            .map_err(|e| e.to_string())
    }

    pub fn set_elf(&self, path: PathBuf) -> Result<(), String> {
        let _operation = self.operation.lock().unwrap();
        let status = self.status();
        let scan_fallback = if status.state == "needsImage" {
            None
        } else {
            self.config.lock().unwrap().scan_start
        };
        validate_elf(&path, scan_fallback)?;
        self.config.lock().unwrap().elf = Some(path);
        if status.state == "needsImage" {
            self.shared
                .emit("stopped", None, None, Some("verified ELF supplied".into()));
            if status.desired {
                self.resume_inner()?;
            }
        }
        Ok(())
    }

    pub fn shutdown(&self) -> Result<(), String> {
        let _operation = self.operation.lock().unwrap();
        {
            let s = self.shared.state.lock().unwrap();
            if s.stopped {
                return Ok(());
            }
            if s.lease.is_some() {
                return Err("probe is borrowed; wait for the borrower to return it".into());
            }
        }
        let (tx, rx) = mpsc::channel();
        self.tx
            .send(WorkerCommand::Stop(tx))
            .map_err(|e| e.to_string())?;
        rx.recv_timeout(RELEASE_TIMEOUT)
            .map_err(|_| "RTT worker did not release probe".to_string())?;
        {
            let mut s = self.shared.state.lock().unwrap();
            s.stopped = true;
            s.status.desired = false;
        }
        self.shared.emit("stopped", None, None, None);
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
        if let Some(server) = self.server.lock().unwrap().take() {
            let _ = server.join();
        }
        Ok(())
    }
}

impl Drop for RttSession {
    fn drop(&mut self) {
        let (tx, _rx) = mpsc::channel();
        let _ = self.tx.send(WorkerCommand::Stop(tx));
    }
}

fn validate_elf(path: &Path, scan_start: Option<u64>) -> Result<(), String> {
    let raw = fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if find_rtt_control_block_in_raw_file(&raw)
        .map_err(|e| e.to_string())?
        .is_none()
        && scan_start.is_none()
    {
        return Err("ELF has no _SEGGER_RTT symbol; give explicit RTT address".into());
    }
    Ok(())
}

fn worker_loop(
    config: Arc<Mutex<RttConfig>>,
    prefix: PathBuf,
    shared: Arc<Shared>,
    rx: Receiver<WorkerCommand>,
) {
    let mut wanted = true;
    loop {
        if !wanted {
            match rx.recv() {
                Ok(WorkerCommand::Resume) => {
                    wanted = true;
                    shared.emit("attaching", None, None, None);
                }
                Ok(WorkerCommand::Pause(ack)) => {
                    let _ = ack.send(());
                }
                Ok(WorkerCommand::Stop(ack)) => {
                    let _ = ack.send(());
                    break;
                }
                Ok(WorkerCommand::Write(write)) => {
                    let _ = write.reply.send(Err("RTT capture is paused".into()));
                }
                Err(_) => break,
            }
            continue;
        }
        let snapshot = config.lock().unwrap().clone();
        match read_probe(&snapshot, &prefix, &shared, &rx) {
            Ok(Some(WorkerCommand::Pause(ack))) => {
                wanted = false;
                let _ = ack.send(());
            }
            Ok(Some(WorkerCommand::Stop(ack))) => {
                let _ = ack.send(());
                break;
            }
            Ok(Some(WorkerCommand::Resume)) => {}
            Ok(Some(WorkerCommand::Write(write))) => {
                let _ = write.reply.send(Err("RTT capture is unavailable".into()));
            }
            Ok(None) => {}
            Err(e) => {
                shared.emit("waiting", None, None, Some(e));
                match rx.recv_timeout(Duration::from_secs(1)) {
                    Ok(WorkerCommand::Pause(ack)) => {
                        wanted = false;
                        let _ = ack.send(());
                    }
                    Ok(WorkerCommand::Stop(ack)) => {
                        let _ = ack.send(());
                        break;
                    }
                    Ok(WorkerCommand::Write(write)) => {
                        let _ = write.reply.send(Err("RTT target is unavailable".into()));
                    }
                    _ => {}
                }
            }
        }
    }
}

/// Hold the same ownership gate for mode changes, discovery, and RTT capture.
pub fn reserve_probe(selector: &str) -> Result<(File, PathBuf), String> {
    let dir = runtime_dir().map_err(|e| e.to_string())?;
    let id = Uuid::new_v5(&Uuid::NAMESPACE_OID, probe_lock_key(selector).as_bytes());
    let path = dir.join(format!("probe-{id}.lock"));
    let marker = dir.join(format!("probe-{id}.loan.json"));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(&path)
        .map_err(|e| e.to_string())?;
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err(format!(
            "probe is already owned by another Hush session: {selector}"
        ));
    }
    if marker.exists() {
        return Err(format!(
            "unreturned probe loan at {}; return the loan before switching modes",
            marker.display()
        ));
    }
    Ok((file, marker))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RttDiscovery {
    pub address: u64,
    pub source: String,
    pub channels: Vec<usize>,
}

fn open_target(config: &RttConfig) -> Result<probe_rs::Session, String> {
    // Require an exact probe match. A VID:PID selector is acceptable only if unique.
    let selector = config
        .probe
        .parse()
        .map_err(|e| format!("invalid probe selector: {e}"))?;
    let probes = Lister::new().list(Some(&selector));
    if probes.len() != 1 {
        return Err(format!("expected one probe, found {}", probes.len()));
    }
    let mut probe = probes[0].open().map_err(|e| e.to_string())?;
    probe
        .select_protocol(if config.protocol == "jtag" {
            WireProtocol::Jtag
        } else {
            WireProtocol::Swd
        })
        .map_err(|e| e.to_string())?;
    probe
        .set_speed(config.speed_khz)
        .map_err(|e| e.to_string())?;
    let mut registry = Registry::from_builtin_families();
    if let Some(yaml) = &config.target_yaml {
        let content = fs::read_to_string(yaml).map_err(|e| format!("{}: {e}", yaml.display()))?;
        registry
            .add_target_family_from_yaml(&content)
            .map_err(|e| e.to_string())?;
    }
    let session = probe
        .attach_with_registry(config.chip.as_str(), Permissions::default(), &registry)
        .map_err(|e| e.to_string())?;

    Ok(session)
}

fn address_hint(config: &RttConfig) -> Result<Option<(u64, &'static str)>, String> {
    // A manual address always wins; invalid selected ELF remains an actionable error.
    if let Some(address) = config.scan_start {
        return Ok(Some((address, "manual")));
    }
    if let Some(elf) = &config.elf {
        let raw = fs::read(elf).map_err(|e| format!("{}: {e}", elf.display()))?;
        if let Some(address) =
            find_rtt_control_block_in_raw_file(&raw).map_err(|e| e.to_string())?
        {
            return Ok(Some((address, "ELF symbol")));
        }
    }
    Ok(None)
}

fn locate_rtt(
    core: &mut probe_rs::Core<'_>,
    config: &RttConfig,
) -> Result<(Rtt, RttDiscovery), String> {
    let hint = address_hint(config)?;
    let (mut rtt, source) = match hint {
        Some((address, source)) => match Rtt::attach_region(core, &ScanRegion::Exact(address)) {
            Ok(rtt) => (rtt, source),
            Err(error) if config.auto_scan && source != "manual" => {
                let rtt = Rtt::attach_region(core, &ScanRegion::Ram).map_err(|scan| {
                    format!("ELF address {address:#x}: {error}; RAM scan: {scan}")
                })?;
                (rtt, "target RAM")
            }
            Err(error) => return Err(format!("RTT at {address:#x}: {error}")),
        },
        None if config.auto_scan => (
            Rtt::attach_region(core, &ScanRegion::Ram).map_err(|e| e.to_string())?,
            "target RAM",
        ),
        None => return Err(
            "ELF has no _SEGGER_RTT symbol; enable automatic discovery or supply a manual address"
                .into(),
        ),
    };
    let found = RttDiscovery {
        address: rtt.ptr(),
        source: source.into(),
        channels: rtt.up_channels().iter().map(|ch| ch.number()).collect(),
    };
    if found.channels.is_empty() {
        return Err("RTT control block has no up channels".into());
    }
    Ok((rtt, found))
}

/// Inspect a live RTT header without changing channel mode, resetting, or halting the CPU.
pub fn discover(config: RttConfig) -> Result<RttDiscovery, String> {
    config.validate()?;
    let (_lock, _) = reserve_probe(&config.probe)?;
    let mut session = open_target(&config)?;
    let mut core = session.core(0).map_err(|e| e.to_string())?;
    let (_, found) = locate_rtt(&mut core, &config)?;
    Ok(found)
}

fn read_probe(
    config: &RttConfig,
    prefix: &Path,
    shared: &Shared,
    rx: &Receiver<WorkerCommand>,
) -> Result<Option<WorkerCommand>, String> {
    let mut session = open_target(config)?;
    let mut core = session.core(0).map_err(|e| e.to_string())?;
    let (mut rtt, found) = locate_rtt(&mut core, config)?;
    let address = found.address;
    {
        let mut state = shared.state.lock().unwrap();
        state.status.address = Some(address);
        state.status.address_source = Some(found.source.clone());
        state.status.down_channels = rtt
            .down_channels()
            .iter()
            .map(|ch| RttDownChannel {
                number: ch.number(),
                name: ch.name().map(str::to_owned),
            })
            .collect();
    }
    let mut logs = Vec::new();
    for ch in rtt.up_channels() {
        ch.set_mode(&mut core, ChannelMode::NoBlockTrim)
            .map_err(|e| e.to_string())?;
        let path = prefix.with_extension(format!("ch{}.raw", ch.number()));
        logs.push(crate::open_private_log(&path).map_err(|e| format!("{}: {e}", path.display()))?);
        shared.emit(
            "channel",
            Some(ch.number()),
            None,
            ch.name().map(str::to_owned),
        );
    }
    shared.emit(
        "live",
        None,
        None,
        Some(format!("RTT at {address:#x} · {}", found.source)),
    );
    let mut buf = [0u8; 4096];
    let mut pending: Option<PendingWrite> = None;
    loop {
        match rx.try_recv() {
            Ok(cmd @ WorkerCommand::Pause(_)) | Ok(cmd @ WorkerCommand::Stop(_)) => {
                if let Some(write) = pending.take() {
                    let _ = write.reply.send(Err(format!(
                        "RTT stopped after {} of {} bytes; do not automatically resend",
                        write.written,
                        write.bytes.len()
                    )));
                }
                return Ok(Some(cmd));
            }
            Ok(WorkerCommand::Resume) => {}
            Ok(WorkerCommand::Write(write)) => {
                if pending.is_some() {
                    let _ = write.reply.send(Err("RTT send already in progress".into()));
                } else {
                    pending = Some(write);
                }
            }
            Err(mpsc::TryRecvError::Disconnected) => return Ok(None),
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let mut any = false;
        if let Some(write) = pending.as_mut() {
            let channel_number = write.channel;
            let result = write.step(|bytes| {
                let channel = rtt
                    .down_channels()
                    .iter_mut()
                    .find(|ch| ch.number() == channel_number)
                    .ok_or_else(|| "RTT down channel is unavailable".to_string())?;
                channel.write(&mut core, bytes).map_err(|e| e.to_string())
            });
            if let Some(result) = result {
                let write = pending.take().unwrap();
                if let Ok(n) = &result {
                    shared.emit(
                        "tx",
                        Some(write.channel),
                        Some(&write.bytes[..*n]),
                        Some(write.origin.into()),
                    );
                }
                let _ = write.reply.send(result);
            }
        }
        for (i, ch) in rtt.up_channels().iter_mut().enumerate() {
            let n = ch.read(&mut core, &mut buf).map_err(|e| e.to_string())?;
            if n > 0 {
                any = true;
                logs[i]
                    .write_all(&buf[..n])
                    .map_err(|e| format!("RTT log write failed: {e}"))?;
                shared.emit("data", Some(ch.number()), Some(&buf[..n]), None);
            }
        }
        if !any {
            thread::sleep(Duration::from_millis(if pending.is_some() {
                config.poll_ms.min(10)
            } else {
                config.poll_ms
            }));
        }
    }
}

fn accept_loop(listener: UnixListener, weak: Weak<RttSession>) {
    let socket_path = listener
        .local_addr()
        .ok()
        .and_then(|a| a.as_pathname().map(Path::to_path_buf));
    loop {
        let Some(session) = weak.upgrade() else {
            break;
        };
        if session.shared.state.lock().unwrap().stopped {
            break;
        }
        match listener.accept() {
            Ok((stream, _)) => {
                let s = session.clone();
                thread::spawn(move || {
                    let _ = handle_client(stream, s);
                });
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(100))
            }
            Err(_) => break,
        }
    }
    if let Some(path) = socket_path {
        let _ = fs::remove_file(path);
    }
}

fn handle_client(mut stream: UnixStream, session: Arc<RttSession>) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut line = String::new();
    const MAX_REQUEST_BYTES: usize = MAX_WRITE_BYTES * 2 + 512;
    if BufReader::new(&stream)
        .take((MAX_REQUEST_BYTES + 1) as u64)
        .read_line(&mut line)?
        == 0
    {
        return Ok(());
    }
    if line.len() > MAX_REQUEST_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "request too long",
        ));
    }
    let request: Value = serde_json::from_str(&line).map_err(io::Error::other)?;
    let op = request["op"].as_str().unwrap_or("");
    match op {
        "status" => write_json(&mut stream, &json!({"ok":true,"status":session.status()}))?,
        "write" => {
            let result = (|| {
                if request["instanceId"]
                    .as_str()
                    .is_some_and(|id| id != session.status().instance_id)
                {
                    return Err("RTT session changed; refresh status before sending".to_string());
                }
                let channel = request["channel"]
                    .as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .ok_or_else(|| "Specify an RTT down channel".to_string())?;
                let data = request["dataBase64"]
                    .as_str()
                    .ok_or_else(|| "dataBase64 is required".to_string())?;
                let bytes = STANDARD.decode(data).map_err(|e| e.to_string())?;
                session.write_from(channel, bytes, "agent")
            })();
            match result {
                Ok(written) => write_json(
                    &mut stream,
                    &json!({"ok":true,"written":written,"channel":request["channel"],"instanceId":session.status().instance_id}),
                )?,
                Err(error) => write_json(&mut stream, &json!({"ok":false,"error":error}))?,
            }
        }
        "observe" => {
            let mut cursor = request["since"].as_u64().unwrap_or(0);
            let channel = request["channel"].as_u64().map(|n| n as usize);
            let status = session.status();
            if cursor > status.last_seq
                || request["instanceId"]
                    .as_str()
                    .is_some_and(|id| id != status.instance_id)
            {
                write_json(
                    &mut stream,
                    &json!({
                        "kind":"reset", "instanceId":status.instance_id, "lastSeq":status.last_seq
                    }),
                )?;
                cursor = 0;
            }
            {
                session.shared.state.lock().unwrap().status.observers += 1;
            }
            let _guard = ObserverGuard(session.shared.clone());
            stream.set_write_timeout(Some(Duration::from_secs(2)))?;
            loop {
                let (events, stopped) = session.events_since(cursor, Duration::from_secs(1));
                if let Some(first) = events.first() {
                    if first.seq > cursor.saturating_add(1) {
                        write_json(
                            &mut stream,
                            &json!({"kind":"gap","from":cursor+1,"to":first.seq-1}),
                        )?;
                    }
                }
                for event in events {
                    cursor = event.seq;
                    if (event.kind != "data" && event.kind != "channel")
                        || channel.is_none_or(|c| event.channel == Some(c))
                    {
                        write_json(&mut stream, &event)?;
                    }
                }
                if stopped {
                    break;
                }
            }
        }
        "acquire" => {
            let result = session.acquire(
                request["owner"].as_str().unwrap_or(""),
                request["reason"].as_str().unwrap_or(""),
                request["requestId"].as_str(),
            );
            match result {
                Ok(token) => write_json(&mut stream, &json!({"ok":true,"lease":token}))?,
                Err(error) => write_json(&mut stream, &json!({"ok":false,"error":error}))?,
            }
        }
        "release" => {
            let elf = request["nextElf"].as_str().map(PathBuf::from);
            let result = session.release(
                request["lease"].as_str().unwrap_or(""),
                request["outcome"].as_str().unwrap_or(""),
                elf,
            );
            reply_result(&mut stream, result)?;
        }
        _ => write_json(
            &mut stream,
            &json!({"ok":false,"error":"unknown or unauthorized operation"}),
        )?,
    }
    Ok(())
}

struct ObserverGuard(Arc<Shared>);
impl Drop for ObserverGuard {
    fn drop(&mut self) {
        self.0.state.lock().unwrap().status.observers -= 1;
    }
}

fn reply_result(stream: &mut UnixStream, result: Result<(), String>) -> io::Result<()> {
    match result {
        Ok(()) => write_json(stream, &json!({"ok":true})),
        Err(error) => write_json(stream, &json!({"ok":false,"error":error})),
    }
}
fn write_json(stream: &mut UnixStream, value: &impl Serialize) -> io::Result<()> {
    serde_json::to_writer(&mut *stream, value)?;
    stream.write_all(b"\n")
}

pub fn request(name: &str, value: Value) -> Result<Value, String> {
    let path = session_socket(name).map_err(|e| e.to_string())?;
    let mut stream = UnixStream::connect(path).map_err(|e| e.to_string())?;
    write_json(&mut stream, &value).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(12)))
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new(stream)
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let mut result: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    if result["ok"] == false {
        Err(result["error"]
            .as_str()
            .unwrap_or("RTT request failed")
            .into())
    } else {
        if value["op"] == "status" {
            if let Some(label) = result["status"]["probe"]
                .as_str()
                .and_then(|probe| ProbeLabels::load().for_selector(probe).map(str::to_owned))
            {
                result["status"]["probeLabel"] = label.into();
            }
        }
        Ok(result)
    }
}

pub fn observe(
    name: &str,
    channel: Option<usize>,
    since: u64,
    instance_id: Option<&str>,
) -> Result<(), String> {
    let path = session_socket(name).map_err(|e| e.to_string())?;
    let mut stream = UnixStream::connect(path).map_err(|e| e.to_string())?;
    write_json(
        &mut stream,
        &json!({"op":"observe","channel":channel,"since":since,"instanceId":instance_id}),
    )
    .map_err(|e| e.to_string())?;
    io::copy(&mut stream, &mut io::stdout()).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn sessions() -> io::Result<Vec<RttStatus>> {
    let mut sessions: Vec<RttStatus> = Vec::new();
    for entry in fs::read_dir(runtime_dir()?)? {
        let entry = entry?;
        if entry.path().extension().is_some_and(|e| e == "sock") {
            if let Some(name) = entry.path().file_stem().and_then(|s| s.to_str()) {
                if let Ok(response) = request(name, json!({"op":"status"})) {
                    if let Ok(status) = serde_json::from_value(response["status"].clone()) {
                        sessions.push(status);
                    }
                }
            }
        }
    }
    sessions.sort_by(|a, b| a.session_name.cmp(&b.session_name));
    Ok(sessions)
}

pub fn resolve_loan(probe: &str, confirm_idle: bool) -> Result<(), String> {
    if !confirm_idle {
        return Err("confirm the external probe operation has ended with --confirm-idle".into());
    }
    let dir = runtime_dir().map_err(|e| e.to_string())?;
    let probe_id = Uuid::new_v5(&Uuid::NAMESPACE_OID, probe_lock_key(probe).as_bytes());
    let lock_path = dir.join(format!("probe-{probe_id}.lock"));
    let marker = dir.join(format!("probe-{probe_id}.loan.json"));
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(lock_path)
        .map_err(|e| e.to_string())?;
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("a Hush session still owns this probe".into());
    }
    fs::remove_file(&marker).map_err(|e| format!("{}: {e}", marker.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_write(bytes: &[u8]) -> PendingWrite {
        let (reply, _) = mpsc::channel();
        PendingWrite {
            channel: 0,
            bytes: bytes.to_vec(),
            written: 0,
            deadline: Instant::now() + WRITE_TIMEOUT,
            cancelled: Arc::new(AtomicBool::new(false)),
            reply,
            origin: "local",
        }
    }

    #[test]
    fn shell_partial_writes_advance_without_repeating_bytes() {
        let mut pending = test_write(b"help\n");
        let mut sent = Vec::new();
        for n in [2, 0, 1, 2] {
            let result = pending.step(|remaining| {
                sent.extend_from_slice(&remaining[..n]);
                Ok(n)
            });
            if n == 2 && sent.len() == 5 {
                assert_eq!(result, Some(Ok(5)));
            } else {
                assert!(result.is_none());
            }
        }
        assert_eq!(sent, b"help\n");
    }

    #[test]
    fn shell_timeout_cancel_and_errors_report_partial_progress() {
        for cancelled in [false, true] {
            let mut pending = test_write(b"help\n");
            assert!(pending.step(|_| Ok(2)).is_none());
            if cancelled {
                pending.cancelled.store(true, Ordering::Release);
            } else {
                pending.deadline = Instant::now();
            }
            let error = pending
                .step(|_| panic!("expired writes must not touch target"))
                .unwrap()
                .unwrap_err();
            assert!(error.contains("2 of 5 bytes sent"));
            assert!(error.contains("Do not automatically resend"));
        }
        let mut pending = test_write(b"help\n");
        pending.step(|_| Ok(2));
        assert!(pending
            .step(|_| Err("probe error".into()))
            .unwrap()
            .unwrap_err()
            .contains("2 of 5"));
        assert!(test_write(b"x").step(|_| Ok(2)).unwrap().is_err());
    }

    #[test]
    fn agent_socket_write_uses_owner_worker_and_reports_errors() {
        // A fake worker and socket pair exercise the actual RPC without a probe.
        let (tx, rx) = mpsc::channel();
        let status = RttStatus {
            protocol_version: 1,
            instance_id: "test-instance".into(),
            session_name: "test".into(),
            probe: "fake".into(),
            probe_label: None,
            state: "live".into(),
            desired: true,
            borrower: None,
            reason: None,
            observers: 0,
            last_seq: 0,
            log_prefix: String::new(),
            socket_path: String::new(),
            address: None,
            address_source: None,
            down_channels: vec![RttDownChannel {
                number: 2,
                name: Some("shell".into()),
            }],
        };
        let shared = Arc::new(Shared {
            state: Mutex::new(State {
                status,
                lease: None,
                last_released_token: None,
                events: VecDeque::new(),
                epoch: 0,
                stopped: false,
            }),
            changed: Condvar::new(),
        });
        let session = Arc::new(RttSession {
            _probe_lock: File::open("/dev/null").unwrap(),
            lease_marker: PathBuf::new(),
            operation: Mutex::new(()),
            shared: shared.clone(),
            tx,
            worker: Mutex::new(None),
            server: Mutex::new(None),
            config: Arc::new(Mutex::new(RttConfig {
                session_name: "test".into(),
                probe: "fake".into(),
                chip: "fake".into(),
                target_yaml: None,
                elf: None,
                scan_start: Some(0),
                auto_scan: false,
                poll_ms: 20,
                protocol: "swd".into(),
                speed_khz: 100,
                allow_borrow: false,
            })),
        });
        let worker = thread::spawn(move || {
            let WorkerCommand::Write(mut write) = rx.recv().unwrap() else {
                panic!("expected write");
            };
            assert_eq!(write.channel, 2);
            assert_eq!(write.bytes, b"help\n");
            assert_eq!(write.origin, "agent");
            let result = write.step(|remaining| Ok(remaining.len())).unwrap();
            shared.emit("tx", Some(2), Some(&write.bytes), Some(write.origin.into()));
            write.reply.send(result).unwrap();
        });
        let rpc = |request: Value| {
            let (mut client, server) = UnixStream::pair().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let owner = session.clone();
            let handler = thread::spawn(move || handle_client(server, owner).unwrap());
            write_json(&mut client, &request).unwrap();
            let mut line = String::new();
            BufReader::new(client).read_line(&mut line).unwrap();
            handler.join().unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        };
        let payload = json!({"op":"write","channel":2,"dataBase64":STANDARD.encode(b"help\n"),"instanceId":"test-instance"});
        let mut wrong = payload.clone();
        wrong["instanceId"] = json!("old-instance");
        assert_eq!(rpc(wrong)["ok"], false);
        let mut wrong = payload.clone();
        wrong["channel"] = json!(0);
        assert_eq!(rpc(wrong)["ok"], false);
        let mut wrong = payload.clone();
        wrong["dataBase64"] = json!("???");
        assert_eq!(rpc(wrong)["ok"], false);
        let result = rpc(payload.clone());
        assert_eq!(result["written"], 5);
        assert_eq!(result["instanceId"], "test-instance");
        worker.join().unwrap();
        assert_eq!(
            session
                .shared
                .state
                .lock()
                .unwrap()
                .events
                .back()
                .unwrap()
                .message
                .as_deref(),
            Some("agent")
        );
        session.shared.state.lock().unwrap().status.state = "leased".into();
        assert_eq!(rpc(payload)["ok"], false);
    }

    #[test]
    fn discovery_and_mode_changes_share_capture_and_loan_gate() {
        let selector = format!("invalid-{}", Uuid::new_v4());
        let (lock, marker) = reserve_probe(&selector).unwrap();
        assert!(reserve_probe(&selector).is_err());
        drop(lock);
        fs::write(&marker, b"{}").unwrap();
        assert!(reserve_probe(&selector).unwrap_err().contains("unreturned"));
        fs::remove_file(marker).unwrap();
        assert!(reserve_probe(&selector).is_ok());
    }

    #[test]
    fn automatic_discovery_accepts_no_elf_but_manual_requires_a_hint() {
        let mut config = RttConfig {
            session_name: "test".into(),
            probe: "invalid".into(),
            chip: "test".into(),
            target_yaml: None,
            elf: None,
            scan_start: None,
            auto_scan: true,
            poll_ms: 20,
            protocol: "swd".into(),
            speed_khz: 100,
            allow_borrow: false,
        };
        assert!(config.validate().is_ok());
        assert!(address_hint(&config).unwrap().is_none());
        config.auto_scan = false;
        assert!(config.validate().is_err());
        config.scan_start = Some(0x2000_0100);
        config.elf = Some(PathBuf::from("/nonexistent-unused-manual-hint.elf"));
        assert_eq!(
            address_hint(&config).unwrap(),
            Some((0x2000_0100, "manual"))
        );
        config.poll_ms = 0;
        assert!(config.validate().is_err());
    }

    #[test]
    fn probe_loan_blocks_other_owners_and_requires_image_after_flash() {
        let name = format!("rtt-test-{}", Uuid::new_v4());
        let config = RttConfig {
            session_name: name.clone(),
            probe: format!("invalid-probe-{}", Uuid::new_v4()),
            chip: "unavailable-test-chip".into(),
            target_yaml: None,
            elf: None,
            scan_start: Some(0x2000_0000),
            auto_scan: false,
            poll_ms: 20,
            protocol: "swd".into(),
            speed_khz: 1000,
            allow_borrow: true,
        };
        let session = RttSession::start(config.clone()).unwrap();
        let mut second = config.clone();
        second.session_name.push_str("-second");
        assert!(
            RttSession::start(second).is_err(),
            "probe must have one owner"
        );

        let token = session
            .acquire("agent-one", "flash", Some("request-one"))
            .unwrap();
        assert!(session.lease_marker.exists());
        assert!(resolve_loan(&config.probe, true).is_err());
        assert_eq!(session.status().state, "leased");
        assert!(session
            .write(0, b"help\n".to_vec())
            .unwrap_err()
            .contains("requires live capture"));
        assert!(session.write(0, vec![0; MAX_WRITE_BYTES + 1]).is_err());
        assert_eq!(
            session
                .acquire("agent-one", "flash", Some("request-one"))
                .unwrap(),
            token
        );
        assert!(session
            .acquire("agent-two", "inspect", Some("request-one"))
            .is_err());
        assert!(session.release("wrong-token", "success", None).is_err());
        assert!(session.shutdown().is_err(), "borrower still owns the probe");

        let response = request(&name, json!({"op":"status"})).unwrap();
        assert_eq!(response["status"]["borrower"], "agent-one");
        assert_eq!(
            sessions()
                .unwrap()
                .iter()
                .find(|item| item.session_name == name)
                .unwrap()
                .state,
            "leased"
        );
        session.release(&token, "success", None).unwrap();
        assert!(!session.lease_marker.exists());
        assert_eq!(session.status().state, "needsImage");
        assert!(session.write(0, b"help\n".to_vec()).is_err());
        assert!(session.resume().is_err());
        session.release(&token, "success", None).unwrap();
        session.shutdown().unwrap();
        assert!(!session_socket(&name).unwrap().exists());
        let marker = session.lease_marker.clone();
        drop(session);
        fs::write(&marker, b"unreturned loan").unwrap();
        assert!(RttSession::start(config.clone()).is_err());
        assert!(resolve_loan(&config.probe, false).is_err());
        resolve_loan(&config.probe, true).unwrap();
        let reopened = RttSession::start(config).unwrap();
        reopened.shutdown().unwrap();
    }
}
