//! Native Aria control HID. This changes probe pins only, never target routing.
use hidapi::{HidApi, HidDevice};
use hush::probe_labels::{with_label, ProbeLabels, ARIA_PID as PID, ARIA_VID as VID};
use hush::{list_serial_ports_with_labels, PortInfo};
use serde::Serialize;
use std::process::Command;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AriaProbe {
    pub serial: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe_label: Option<String>,
    pub selector: String,
    pub ports: Vec<PortInfo>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AriaStatus {
    pub mode: String,
    pub result: String,
    pub baud_applied: u32,
    pub pending: bool,
    pub dtr: bool,
    pub firmware: String,
}

pub fn list() -> Result<Vec<AriaProbe>, String> {
    let api = HidApi::new().map_err(|e| e.to_string())?;
    let labels = ProbeLabels::load();
    let ports = list_serial_ports_with_labels(&labels).map_err(|e| e.to_string())?;
    let probes = hush::rtt::list_probes_with_labels(&labels);
    let mut result = Vec::new();
    for device in api.device_list().filter(|d| {
        d.vendor_id() == VID && d.product_id() == PID && d.usage_page() == 0xffa1 && d.usage() == 1
    }) {
        let Some(serial) = device.serial_number().filter(|s| !s.is_empty()) else {
            continue;
        };
        let selectors: Vec<_> = probes
            .iter()
            .filter(|p| selector_matches(&p.selector, serial))
            .collect();
        if selectors.len() != 1 {
            return Err(format!(
                "Aria {serial}: expected one matching debug interface, found {}",
                selectors.len()
            ));
        }
        if result.iter().any(|p: &AriaProbe| p.serial == serial) {
            return Err(format!(
                "Duplicate Aria serial {serial}; identity is ambiguous"
            ));
        }
        let label = labels.for_serial(serial);
        result.push(AriaProbe {
            serial: serial.into(),
            display_name: with_label(label, format!("Aria · {serial}")),
            probe_label: label.map(str::to_owned),
            selector: selectors[0].selector.clone(),
            ports: ports
                .iter()
                .filter(|p| {
                    p.vid == Some(VID)
                        && p.pid == Some(PID)
                        && p.serial_number.as_deref() == Some(serial)
                })
                .cloned()
                .collect(),
        });
    }
    Ok(result)
}

fn selector_matches(selector: &str, serial: &str) -> bool {
    let mut parts = selector.splitn(3, ':');
    parts.next() == Some("1acc")
        && parts
            .next()
            .is_some_and(|pid| pid == "1a76" || pid.starts_with("1a76-"))
        && parts.next() == Some(serial)
}

pub fn selected(serial: &str) -> Result<AriaProbe, String> {
    list()?
        .into_iter()
        .find(|p| p.serial == serial)
        .ok_or_else(|| "Selected Aria is unavailable; refresh probes".into())
}

fn open(serial: &str) -> Result<HidDevice, String> {
    let api = HidApi::new().map_err(|e| e.to_string())?;
    let devices: Vec<_> = api
        .device_list()
        .filter(|d| {
            d.vendor_id() == VID
                && d.product_id() == PID
                && d.usage_page() == 0xffa1
                && d.usage() == 1
                && d.serial_number() == Some(serial)
        })
        .collect();
    if devices.len() != 1 {
        return Err(format!(
            "Expected one Aria control interface for {serial}, found {}",
            devices.len()
        ));
    }
    devices[0].open_device(&api).map_err(|e| e.to_string())
}

fn decode(raw: &[u8]) -> Result<AriaStatus, String> {
    let data = if raw.len() == 17 && raw[0] == 0 {
        &raw[1..]
    } else {
        raw
    };
    if data.len() != 16 || &data[..4] != b"ARIA" || data[5] != 1 {
        return Err("Invalid Aria HID response; firmware needs control protocol v1".into());
    }
    let result = match data[6] {
        0 => "ok",
        1 => "busy",
        3 => "error",
        _ => return Err("Unknown Aria result".into()),
    };
    let mode = match data[7] {
        0 => "off",
        1 => "swd",
        2 => "uart",
        _ => return Err("Unknown Aria pin mode".into()),
    };
    Ok(AriaStatus {
        mode: mode.into(),
        result: result.into(),
        baud_applied: u32::from_le_bytes(data[8..12].try_into().unwrap()),
        pending: data[12] & 3 != 0,
        dtr: data[12] & 4 != 0,
        firmware: format!(
            "0x{:03x}",
            u16::from_le_bytes(data[13..15].try_into().unwrap())
        ),
    })
}

fn read(device: &HidDevice) -> Result<AriaStatus, String> {
    let mut data = [0u8; 17];
    let len = device
        .get_feature_report(&mut data)
        .map_err(|e| e.to_string())?;
    decode(&data[..len])
}

pub fn status(serial: &str) -> Result<AriaStatus, String> {
    read(&open(serial)?)
}

pub fn ensure_ports_idle(probe: &AriaProbe) -> Result<(), String> {
    for port in &probe.ports {
        let output = Command::new("lsof")
            .args(["-t", &port.port_name])
            .output()
            .map_err(|e| format!("Cannot check serial ownership: {e}"))?;
        if !output.stdout.is_empty() {
            return Err(format!(
                "{} is owned by another serial session; close that session first",
                port.port_name
            ));
        }
        if !matches!(output.status.code(), Some(0 | 1)) || !output.stderr.is_empty() {
            return Err(format!("Could not prove {} is idle", port.port_name));
        }
    }
    Ok(())
}

/// Caller holds the matching shared probe reservation across this operation.
pub fn set_mode(probe: &AriaProbe, mode: &str) -> Result<AriaStatus, String> {
    let value = match mode {
        "uart" => 2,
        "swd" => 1,
        "off" => 0,
        _ => return Err("Aria mode must be uart, swd or off".into()),
    };
    ensure_ports_idle(probe)?;
    let device = open(&probe.serial)?;
    let before = read(&device)?;
    if before.pending || before.dtr {
        return Err("Aria is busy; release its serial/debug session first".into());
    }
    if before.mode == mode && before.result == "ok" {
        return Ok(before);
    }
    let mut payload = [0u8; 17];
    payload[1..5].copy_from_slice(b"ARIA");
    payload[5] = 2;
    payload[6] = 1;
    payload[7] = value;
    device
        .send_feature_report(&payload)
        .map_err(|e| e.to_string())?;
    let mut reply = [0u8; 17];
    let n = device
        .read_timeout(&mut reply, 3000)
        .map_err(|e| e.to_string())?;
    let ack = decode(&reply[..n])?;
    let command = if n == 17 && reply[0] == 0 {
        reply[5]
    } else {
        reply[4]
    };
    if command != 2 || ack.result != "ok" {
        return Err(format!("Aria rejected mode switch: {}", ack.result));
    }
    let final_state = read(&device)?;
    if final_state.result != "ok" || final_state.mode != mode || final_state.pending {
        return Err("Aria mode readback mismatch; refresh status before retrying".into());
    }
    Ok(final_state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires an explicitly selected live Aria; optional probe-only roundtrip"]
    fn live_control_identity_and_optional_mode_roundtrip() {
        let serial = std::env::var("HUSH_ARIA_HIL_SERIAL").expect("select an exact serial");
        let probe = selected(&serial).unwrap();
        let before = status(&serial).unwrap();
        eprintln!("ARIA_BEFORE {}", serde_json::to_string(&before).unwrap());
        if std::env::var("HUSH_ARIA_HIL_SWITCH").as_deref() == Ok("1") {
            let (_lock, _) = hush::rtt::reserve_probe(&probe.selector).unwrap();
            ensure_ports_idle(&probe).unwrap();
            assert!(!before.pending && !before.dtr);
            let alternate = if before.mode == "uart" { "swd" } else { "uart" };
            let switched = set_mode(&probe, alternate);
            let restored = set_mode(&probe, &before.mode);
            eprintln!("ARIA_SWITCH {:?}", switched);
            eprintln!("ARIA_RESTORE {:?}", restored);
            switched.unwrap();
            assert_eq!(restored.unwrap().mode, before.mode);
        }
    }

    #[test]
    fn validates_wire_status_and_rejects_unknown_modes() {
        let mut packet = [0; 16];
        packet[..4].copy_from_slice(b"ARIA");
        packet[5] = 1;
        packet[7] = 2;
        packet[8..12].copy_from_slice(&3_000_000u32.to_le_bytes());
        packet[12] = 5;
        packet[13] = 7;
        packet[14] = 1;
        let status = decode(&packet).unwrap();
        assert_eq!(status.mode, "uart");
        assert_eq!(status.baud_applied, 3_000_000);
        assert!(status.pending && status.dtr);
        assert_eq!(status.firmware, "0x107");
        let mut report = vec![0];
        report.extend(packet);
        assert!(decode(&report).is_ok());
        packet[7] = 99;
        assert!(decode(&packet).is_err());
        assert!(decode(&packet[..8]).is_err());
    }
    #[test]
    fn binds_entire_serial_and_debug_interface() {
        assert!(selector_matches(
            "1acc:1a76-0:ARIA-DAP-TEMPLATE-01",
            "ARIA-DAP-TEMPLATE-01"
        ));
        assert!(!selector_matches("1acc:1a76:OTHER", "ARIA-DAP-TEMPLATE-01"));
        assert!(!selector_matches(
            "1acc:1a61:ARIA-DAP-TEMPLATE-01",
            "ARIA-DAP-TEMPLATE-01"
        ));
    }
}
