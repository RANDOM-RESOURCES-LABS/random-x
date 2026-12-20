//! Free ports for dev servers (`devservers` runs them): the requested port when free, else the next free one.

use serde::Serialize;
use std::net::TcpListener;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortResolution {
    pub requested: u16,
    pub assigned: u16,
    pub conflict_resolved: bool,
}

/// Find the requested port if free, otherwise scan upward up to +64 ports to resolve conflicts automatically.
pub fn find_free_port(preferred: u16) -> Result<PortResolution, String> {
    let start = if preferred == 0 { 3000 } else { preferred };
    for offset in 0..=64u16 {
        if let Some(port) = start.checked_add(offset)
            && TcpListener::bind(("127.0.0.1", port)).is_ok()
        {
            return Ok(PortResolution {
                requested: start,
                assigned: port,
                conflict_resolved: port != start,
            });
        }
    }
    Err(format!(
        "No free port found between {start} and {}.",
        start.saturating_add(64)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_port_conflicts_to_next_available_port() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let res = find_free_port(port).unwrap();
        assert_eq!(res.requested, port);
        assert_ne!(res.assigned, port);
        assert!(res.conflict_resolved);
    }
}
