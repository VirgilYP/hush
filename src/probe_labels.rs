use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub const ARIA_VID: u16 = 0x1acc;
pub const ARIA_PID: u16 = 0x1a76;
const TABLE_HEADING: &str = "## 本机 ARIA Probe 代号";

#[derive(Default)]
pub struct ProbeLabels(HashMap<String, String>);

#[derive(Deserialize)]
struct ProbeFile {
    version: u32,
    #[serde(default)]
    probes: HashMap<String, ProbeEntry>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ProbeEntry {
    Label(String),
    Details { label: String },
}

impl ProbeLabels {
    pub fn load() -> Self {
        let override_path = std::env::var_os("ARIA_PROBES_FILE").map(PathBuf::from);
        Self::load_paths(override_path.as_deref(), std::env::home_dir().as_deref())
    }

    fn load_paths(override_path: Option<&Path>, home: Option<&Path>) -> Self {
        if let Some(path) = override_path {
            return Self::read(path, Self::parse_toml);
        }
        let Some(home) = home else {
            return Self::default();
        };
        let path = home.join(".config/aria/probes.toml");
        match path.symlink_metadata() {
            Ok(_) => Self::read(&path, Self::parse_toml),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                Self::read(&home.join(".codex/AGENTS.md"), Self::parse_legacy)
            }
            Err(_) => Self::default(),
        }
    }

    fn read(path: &Path, parse: fn(&str) -> Self) -> Self {
        if !path.is_file() {
            return Self::default();
        }
        std::fs::read_to_string(path)
            .map(|text| parse(&text))
            .unwrap_or_default()
    }

    fn parse_toml(text: &str) -> Self {
        let Ok(file) = toml::from_str::<ProbeFile>(text) else {
            return Self::default();
        };
        if file.version != 1 {
            return Self::default();
        }
        Self::from_pairs(file.probes.iter().map(|(serial, entry)| {
            let label = match entry {
                ProbeEntry::Label(label) | ProbeEntry::Details { label } => label,
            };
            (serial.as_str(), label.as_str())
        }))
    }

    fn parse_legacy(text: &str) -> Self {
        let mut lines = text.lines();
        if !lines.any(|line| line.trim() == TABLE_HEADING) {
            return Self::default();
        }
        Self::from_pairs(
            lines
                .take_while(|line| !line.trim_start().starts_with('#'))
                .filter_map(legacy_row),
        )
    }

    fn from_pairs<'a>(pairs: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        let mut labels = HashMap::new();
        let mut used_names = HashSet::new();
        for (serial, name) in pairs {
            let serial = serial.trim().to_ascii_uppercase();
            let name = name.trim();
            if serial.is_empty()
                || serial.chars().any(char::is_control)
                || name.is_empty()
                || name.chars().any(char::is_control)
            {
                continue;
            }
            if labels.insert(serial, name.to_owned()).is_some()
                || !used_names.insert(name.to_ascii_uppercase())
            {
                return Self::default();
            }
        }
        Self(labels)
    }

    pub fn for_serial(&self, serial: &str) -> Option<&str> {
        self.0
            .get(&serial.trim().to_ascii_uppercase())
            .map(String::as_str)
    }

    pub fn for_usb(&self, vid: u16, pid: u16, serial: Option<&str>) -> Option<&str> {
        if (vid, pid) == (ARIA_VID, ARIA_PID) {
            self.for_serial(serial?)
        } else {
            None
        }
    }

    #[cfg(unix)]
    pub fn for_selector(&self, selector: &str) -> Option<&str> {
        let (hardware, serial) = selector.rsplit_once(':')?;
        let (vid, pid) = hardware.split_once(':')?;
        let (pid, interface) = pid
            .split_once('-')
            .map_or((pid, None), |(pid, i)| (pid, Some(i)));
        if interface.is_some_and(|i| i.parse::<u8>().is_err()) {
            return None;
        }
        self.for_usb(
            u16::from_str_radix(vid, 16).ok()?,
            u16::from_str_radix(pid, 16).ok()?,
            Some(serial),
        )
    }
}

fn legacy_row(line: &str) -> Option<(&str, &str)> {
    let row = line.trim().strip_prefix('|')?.strip_suffix('|')?;
    let mut cells = row.split('|').map(str::trim);
    let name = cells.next()?.strip_prefix("探针 ")?;
    let serial = cells.next()?;
    cells.next()?;
    if cells.next().is_some() {
        return None;
    }
    let serial = serial
        .strip_prefix('`')
        .and_then(|s| s.strip_suffix('`'))
        .unwrap_or(serial);
    Some((serial, name))
}

pub fn with_label(label: Option<&str>, detail: String) -> String {
    match label {
        Some(label) => format!("{label} · {detail}"),
        None => detail,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEGACY: &str = r#"
## 本机 ARIA Probe 代号

| 代号 | USB 序列号 | 探针固件规格 |
| --- | --- | --- |
| 探针 legacy | `ARIA-000000000000001A` | ATS3627 |

## Other notes

| 探针 27d | `ARIA-000000000000001D` | ATS3627 |
"#;

    const PROBES: &str = r#"
version = 1

[probes]
"ARIA-000000000000002A" = "25A"
"ARIA-000000000000002B" = "25B"
"ARIA-000000000000001A" = " 27a "
" aria-000000000000001b " = { label = "27b" }

[probes."ARIA-000000000000001C"]
label = "27c"
note = "test fixture"
"#;

    #[test]
    fn five_probes_match_by_complete_usb_identity() {
        let labels = ProbeLabels::parse_toml(PROBES);
        for (serial, name) in [
            ("ARIA-000000000000002A", "25A"),
            ("ARIA-000000000000002B", "25B"),
            (" aria-000000000000001a ", "27a"),
            ("ARIA-000000000000001B", "27b"),
            ("ARIA-000000000000001C", "27c"),
        ] {
            let alias = labels.for_usb(ARIA_VID, ARIA_PID, Some(serial));
            assert_eq!(alias, Some(name));
            assert_eq!(
                with_label(alias, format!("Aria · {serial}")),
                format!("{name} · Aria · {serial}")
            );
            assert_eq!(labels.for_usb(0x1234, ARIA_PID, Some(serial)), None);
            assert_eq!(labels.for_usb(ARIA_VID, 0x1234, Some(serial)), None);
        }
        for serial in [
            "000000000000001B",
            "ARIA-000000000000001",
            "ARIA-000000000000001D",
        ] {
            assert_eq!(labels.for_serial(serial), None);
        }
        assert_eq!(labels.for_usb(ARIA_VID, ARIA_PID, None), None);
    }

    #[cfg(unix)]
    #[test]
    fn selector_preserves_the_serial_boundary() {
        let labels = ProbeLabels::parse_toml(PROBES);
        assert_eq!(
            labels.for_selector("1acc:1a76-0:ARIA-000000000000001A"),
            Some("27a")
        );
        assert_eq!(
            labels.for_selector("1ACC:1A76:ARIA-000000000000001B"),
            Some("27b")
        );
        assert_eq!(
            labels.for_selector("1acc:1a76:no:ARIA-000000000000001A"),
            None
        );
        assert_eq!(
            labels.for_selector("1acc:1a760:ARIA-000000000000001A"),
            None
        );
    }

    #[test]
    fn malformed_or_ambiguous_data_falls_back() {
        let serial = "ARIA-000000000000001A";
        for text in [
            PROBES.replace("version = 1", "version = 2"),
            PROBES.replace("[probes]", "[probes"),
            PROBES.replace("\" 27a \"", "42"),
            PROBES.replace("000000000000001A", "1A"),
            PROBES.replace("27a", "bad\\nname"),
            PROBES.replace("27b", "27A"),
            PROBES.replace("aria-000000000000001b", serial),
        ] {
            assert_eq!(ProbeLabels::parse_toml(&text).for_serial(serial), None);
        }
        assert_eq!(
            with_label(None, "original display".into()),
            "original display"
        );
    }

    #[test]
    fn legacy_table_stops_at_the_next_heading() {
        let labels = ProbeLabels::parse_legacy(LEGACY);
        assert_eq!(labels.for_serial("ARIA-000000000000001A"), Some("legacy"));
        assert_eq!(labels.for_serial("ARIA-000000000000001D"), None);
    }

    #[test]
    fn authoritative_file_precedence_and_reread() {
        use std::fs::{create_dir_all, remove_dir_all, remove_file, write};
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home = std::env::temp_dir().join(format!(
            "hush-probe-label-test-{}-{stamp}",
            std::process::id()
        ));
        let legacy = home.join(".codex/AGENTS.md");
        let default = home.join(".config/aria/probes.toml");
        let custom = home.join("test-probes.toml");
        create_dir_all(legacy.parent().unwrap()).unwrap();
        create_dir_all(default.parent().unwrap()).unwrap();
        let serial = "ARIA-000000000000001A";
        let load = |path| ProbeLabels::load_paths(path, Some(&home));
        assert_eq!(load(None).for_serial(serial), None);
        write(&legacy, LEGACY).unwrap();
        assert_eq!(load(None).for_serial(serial), Some("legacy"));
        assert_eq!(load(Some(&custom)).for_serial(serial), None);
        write(&default, PROBES).unwrap();
        assert_eq!(load(None).for_serial(serial), Some("27a"));
        write(&default, PROBES.replace("27a", "27A")).unwrap();
        assert_eq!(load(None).for_serial(serial), Some("27A"));
        write(&custom, PROBES.replace("27a", "Lab A")).unwrap();
        assert_eq!(load(Some(&custom)).for_serial(serial), Some("Lab A"));
        write(&custom, "[bad").unwrap();
        assert_eq!(load(Some(&custom)).for_serial(serial), None);
        remove_file(&custom).unwrap();
        assert_eq!(load(Some(&custom)).for_serial(serial), None);
        write(&default, "version = 1\n[probes]\n").unwrap();
        assert_eq!(load(None).for_serial(serial), None);
        write(&default, [0xff]).unwrap();
        assert_eq!(load(None).for_serial(serial), None);
        remove_file(&default).unwrap();
        create_dir_all(default).unwrap();
        assert_eq!(load(None).for_serial(serial), None);
        remove_dir_all(home).unwrap();
    }
}
