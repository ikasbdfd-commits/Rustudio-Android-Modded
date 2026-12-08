//! Built-in pure-Rust public reverse tunnel + permanent relay registration for
//! the MCP server (no Termux, no external binaries).
//! Uses `https://localtunnel.me/?new` and bridges incoming HTTP/SSE connections
//! straight to `127.0.0.1:<local_port>`, while MCP's Bearer token enforces
//! authentication on every request. Once live, automatically registers the
//! tunnel with the configured permanent relay so Claude and ChatGPT can use a
//! stable URL and Connect Code.

use std::io;
use std::net::TcpStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::settings::normalize_relay_url;

/// Re-register with the relay every 30 minutes so the mapping TTL never expires.
const RELAY_REREGISTER_INTERVAL: Duration = Duration::from_secs(30 * 60);
const RELAY_TIMEOUT: Duration = Duration::from_secs(10);
const RELAY_DELETE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Default)]
pub struct TunnelState {
    pub running: bool,
    pub connecting: bool,
    pub public_url: Option<String>,
    pub error: Option<String>,
    pub permanent_url: Option<String>,
    pub relay_registered: bool,
    pub relay_error: Option<String>,
}

#[derive(Clone, Debug)]
struct RelayConfig {
    relay_url: String,
    connect_code: String,
    bearer_token: String,
}

impl RelayConfig {
    fn permanent_url(&self) -> String {
        let base = normalize_relay_url(&self.relay_url);
        format!("{}/api/mcp/{}", base.trim_end_matches('/'), self.connect_code)
    }

    fn register_endpoint(&self) -> String {
        let base = normalize_relay_url(&self.relay_url);
        format!("{}/api/register", base.trim_end_matches('/'))
    }
}

pub struct PublicTunnel {
    stop: Arc<AtomicBool>,
    unregistered: Arc<AtomicBool>,
    reregister_now: Arc<AtomicBool>,
    state: Arc<Mutex<TunnelState>>,
    relay: Arc<Mutex<RelayConfig>>,
    local_port: u16,
}

impl PublicTunnel {
    pub fn start(
        local_port: u16,
        relay_url: String,
        connect_code: String,
        bearer_token: String,
    ) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let unregistered = Arc::new(AtomicBool::new(false));
        let reregister_now = Arc::new(AtomicBool::new(false));
        let cfg = RelayConfig {
            relay_url: normalize_relay_url(&relay_url),
            connect_code,
            bearer_token,
        };
        let permanent_url = Some(cfg.permanent_url());
        let state = Arc::new(Mutex::new(TunnelState {
            running: true,
            connecting: true,
            public_url: None,
            error: None,
            permanent_url,
            relay_registered: false,
            relay_error: None,
        }));
        let relay = Arc::new(Mutex::new(cfg));

        let stop_bg = stop.clone();
        let rereg_bg = reregister_now.clone();
        let state_bg = state.clone();
        let relay_bg = relay.clone();
        thread::Builder::new()
            .name("mcp-public-tunnel".into())
            .spawn(move || run_tunnel(local_port, stop_bg, rereg_bg, state_bg, relay_bg))
            .ok();

        Self {
            stop,
            unregistered,
            reregister_now,
            state,
            relay,
            local_port,
        }
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub fn snapshot(&self) -> TunnelState {
        self.state.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// Updates relay configuration (e.g. after regenerating `connect_code`,
    /// editing `relay_url`, or rotating the bearer token) and triggers an
    /// immediate re-registration while keeping the active tunnel running.
    pub fn update_relay(&self, relay_url: String, connect_code: String, bearer_token: String) {
        let new_cfg = RelayConfig {
            relay_url: normalize_relay_url(&relay_url),
            connect_code,
            bearer_token,
        };
        let old_cfg = if let Ok(mut guard) = self.relay.lock() {
            let prev = guard.clone();
            *guard = new_cfg.clone();
            Some(prev)
        } else {
            None
        };

        let was_registered = if let Ok(mut g) = self.state.lock() {
            let prev_reg = g.relay_registered;
            g.permanent_url = Some(new_cfg.permanent_url());
            g.relay_registered = false;
            g.relay_error = None;
            prev_reg
        } else {
            false
        };

        // Best-effort cleanup of the old key if key or relay changed.
        if was_registered {
            if let Some(old) = old_cfg {
                if old.connect_code != new_cfg.connect_code || old.relay_url != new_cfg.relay_url {
                    spawn_unregister(old);
                }
            }
        }

        self.reregister_now.store(true, Ordering::Relaxed);
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
        let was_registered = if let Ok(mut g) = self.state.lock() {
            let prev = g.relay_registered;
            g.running = false;
            g.connecting = false;
            g.relay_registered = false;
            prev
        } else {
            false
        };
        if !self.unregistered.swap(true, Ordering::Relaxed) && was_registered {
            if let Ok(cfg) = self.relay.lock() {
                spawn_unregister(cfg.clone());
            }
        }
    }
}

impl Drop for PublicTunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A tunnel worker's connect attempts that may fail in a row before the
/// tunnel counts as gone (~5 s at 600 ms apart): the tunnel service forgets
/// a tunnel once all its sockets drop, which a phone does whenever the app
/// goes to the background and the network naps, and its port then refuses
/// every connection.
const DEAD_AFTER_FAILURES: u32 = 8;
/// How often the supervisor checks, through the public URL, that the tunnel
/// still reaches this server.
const HEALTH_INTERVAL: Duration = Duration::from_secs(60);
/// Failed health checks in a row before the tunnel is replaced.
const HEALTH_FAILURES: u32 = 2;
/// A pool socket idle this long is replaced with a fresh one, so NATs and
/// phone radios never keep a half-dead connection the service still counts.
const IDLE_RECYCLE: Duration = Duration::from_secs(45);
/// Waits between attempts to open a new tunnel (no network, service down).
const REOPEN_BACKOFF: [u64; 6] = [2, 4, 8, 15, 30, 60];

/// Sleeps `dur`, waking early when `stop` is set.
fn sleep_unless(stop: &AtomicBool, dur: Duration) {
    let until = Instant::now() + dur;
    while !stop.load(Ordering::Relaxed) {
        let now = Instant::now();
        if now >= until {
            break;
        }
        thread::sleep((until - now).min(Duration::from_millis(250)));
    }
}

/// Opens the public tunnel and keeps it open: when the tunnel service drops
/// it (phone network asleep, service restart) or it stops reaching this
/// server, a new one is opened and the relay is told its new URL, so the
/// permanent MCP link keeps working without the person touching anything.
fn run_tunnel(
    local_port: u16,
    stop: Arc<AtomicBool>,
    reregister_now: Arc<AtomicBool>,
    state: Arc<Mutex<TunnelState>>,
    relay: Arc<Mutex<RelayConfig>>,
) {
    // The tunnel's current MCP URL, which the relay keeper registers ("" while
    // there is none).
    let current_url = Arc::new(Mutex::new(String::new()));
    let relay_handle = {
        let (stop, rereg, state, relay, url) =
            (stop.clone(), reregister_now.clone(), state.clone(), relay.clone(), current_url.clone());
        thread::Builder::new()
            .name("mcp-relay-keeper".into())
            .spawn(move || run_relay_keeper(&url, &stop, &rereg, &state, &relay))
            .ok()
    };

    let mut attempt = 0usize;
    while !stop.load(Ordering::Relaxed) {
        let (host, remote_port, url, max_conn) = match register_tunnel() {
            Ok(v) => v,
            Err(e) => {
                if let Ok(mut g) = state.lock() {
                    g.connecting = true;
                    g.error = Some(format!("{e} (retrying)"));
                }
                let wait = REOPEN_BACKOFF[attempt.min(REOPEN_BACKOFF.len() - 1)];
                attempt += 1;
                sleep_unless(&stop, Duration::from_secs(wait));
                continue;
            }
        };
        attempt = 0;
        let mcp_url = format!("{}/mcp", url.trim_end_matches('/'));
        log::info!("MCP public tunnel open: {mcp_url}");
        if let Ok(mut u) = current_url.lock() {
            *u = mcp_url.clone();
        }
        if let Ok(mut g) = state.lock() {
            g.connecting = false;
            g.public_url = Some(mcp_url.clone());
            g.permanent_url = relay.lock().ok().map(|c| c.permanent_url());
            g.error = None;
        }
        // The relay learns the new URL now, not in 30 minutes.
        reregister_now.store(true, Ordering::Relaxed);

        // This tunnel's pool: workers stop when the tunnel is replaced.
        let gen_stop = Arc::new(AtomicBool::new(false));
        let fails = Arc::new(std::sync::atomic::AtomicU32::new(0));
        for _ in 0..max_conn.clamp(1, 6) {
            let (stop_w, gen_w, fails_w, host_w) = (stop.clone(), gen_stop.clone(), fails.clone(), host.clone());
            let _ = thread::Builder::new().name("mcp-tunnel-worker".into()).spawn(move || {
                while !stop_w.load(Ordering::Relaxed) && !gen_w.load(Ordering::Relaxed) {
                    match TcpStream::connect((host_w.as_str(), remote_port)) {
                        Ok(remote) => {
                            fails_w.store(0, Ordering::Relaxed);
                            let _ = remote.set_nodelay(true);
                            set_keepalive(&remote);
                            if bridge_once(remote, local_port, &stop_w, &gen_w).is_err() {
                                thread::sleep(Duration::from_millis(250));
                            }
                        }
                        Err(_) => {
                            fails_w.fetch_add(1, Ordering::Relaxed);
                            thread::sleep(Duration::from_millis(600));
                        }
                    }
                }
            });
        }

        // Supervise until the tunnel dies or the person stops it.
        let mut last_check = Instant::now();
        let mut bad_checks = 0u32;
        let reason = loop {
            sleep_unless(&stop, Duration::from_millis(500));
            if stop.load(Ordering::Relaxed) {
                break None;
            }
            if fails.load(Ordering::Relaxed) >= DEAD_AFTER_FAILURES {
                break Some("the tunnel service dropped the tunnel");
            }
            if last_check.elapsed() >= HEALTH_INTERVAL {
                last_check = Instant::now();
                if tunnel_reaches_us(&mcp_url) {
                    bad_checks = 0;
                } else {
                    bad_checks += 1;
                    if bad_checks >= HEALTH_FAILURES {
                        break Some("the public URL no longer reaches this server");
                    }
                }
            }
        };
        gen_stop.store(true, Ordering::Relaxed);
        let Some(reason) = reason else { break };
        log::warn!("MCP public tunnel lost ({reason}): opening a new one");
        if let Ok(mut u) = current_url.lock() {
            u.clear();
        }
        if let Ok(mut g) = state.lock() {
            g.connecting = true;
            g.error = Some(format!("Reconnecting: {reason}"));
        }
    }
    if let Some(h) = relay_handle {
        let _ = h.join();
    }
}

/// Whether a request through the public URL reaches this MCP server: it
/// answers a bare GET with 401 (token) or 405 (no SSE stream); the tunnel
/// service answers 404 / 5xx for a tunnel it no longer has.
fn tunnel_reaches_us(mcp_url: &str) -> bool {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(10)))
        .http_status_as_error(false)
        .build()
        .into();
    match agent.get(mcp_url).header("bypass-tunnel-reminder", "rustudio").call() {
        Ok(resp) => !matches!(resp.status().as_u16(), 404 | 408 | 502 | 503 | 504),
        Err(_) => false,
    }
}

/// TCP keepalive on a tunnel socket, so a connection the network dropped
/// silently is noticed in about a minute instead of never.
#[cfg(any(target_os = "android", target_os = "linux"))]
fn set_keepalive(s: &TcpStream) {
    use std::os::fd::AsRawFd;
    let fd = s.as_raw_fd();
    let set = |level: libc::c_int, name: libc::c_int, value: libc::c_int| {
        // SAFETY: a valid socket fd and a c_int option value of the right size.
        unsafe {
            libc::setsockopt(
                fd,
                level,
                name,
                (&value as *const libc::c_int).cast(),
                std::mem::size_of::<libc::c_int>() as libc::socklen_t,
            );
        }
    };
    set(libc::SOL_SOCKET, libc::SO_KEEPALIVE, 1);
    set(libc::IPPROTO_TCP, libc::TCP_KEEPIDLE, 30);
    set(libc::IPPROTO_TCP, libc::TCP_KEEPINTVL, 10);
    set(libc::IPPROTO_TCP, libc::TCP_KEEPCNT, 3);
}

#[cfg(not(any(target_os = "android", target_os = "linux")))]
fn set_keepalive(_s: &TcpStream) {}

fn run_relay_keeper(
    current_url: &Mutex<String>,
    stop: &AtomicBool,
    reregister_now: &AtomicBool,
    state: &Mutex<TunnelState>,
    relay: &Mutex<RelayConfig>,
) {
    let mut last_attempt: Option<Instant> = None;
    let mut retry_at: Option<Instant> = None;
    while !stop.load(Ordering::Relaxed) {
        let url = current_url.lock().map(|u| u.clone()).unwrap_or_default();
        let forced = reregister_now.load(Ordering::Relaxed);
        let due = last_attempt.map_or(true, |t| t.elapsed() >= RELAY_REREGISTER_INTERVAL)
            || retry_at.is_some_and(|t| Instant::now() >= t);
        // (no tunnel yet, or between tunnels: wait for one)
        if !url.is_empty() && (forced || due) {
            reregister_now.store(false, Ordering::Relaxed);
            let cfg = match relay.lock() {
                Ok(g) => g.clone(),
                Err(_) => break,
            };
            let res = register_with_relay(&cfg, &url);
            last_attempt = Some(Instant::now());
            // A failed registration is retried in 20 s, not in 30 minutes.
            retry_at = res.is_err().then(|| Instant::now() + Duration::from_secs(20));
            if !stop.load(Ordering::Relaxed) {
                if let Ok(mut g) = state.lock() {
                    g.permanent_url = Some(cfg.permanent_url());
                    match res {
                        Ok(()) => {
                            g.relay_registered = true;
                            g.relay_error = None;
                        }
                        Err(e) => {
                            g.relay_registered = false;
                            g.relay_error = Some(e);
                        }
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(250));
    }
}

fn register_with_relay(cfg: &RelayConfig, mcp_url: &str) -> Result<(), String> {
    if cfg.connect_code.is_empty() {
        return Err("Connect code is empty".into());
    }
    let endpoint = cfg.register_endpoint();
    let payload = serde_json::json!({
        "key": cfg.connect_code,
        "tunnelUrl": mcp_url,
        "token": cfg.bearer_token,
    });
    let body = serde_json::to_string(&payload).map_err(|e| format!("JSON encode error: {e}"))?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(RELAY_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into();
    let resp = agent
        .post(&endpoint)
        .header("Content-Type", "application/json")
        .send(body)
        .map_err(|e| format!("Relay unreachable ({endpoint}): {e}"))?;
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(format!("Relay returned HTTP {status} ({endpoint})"))
    }
}

fn spawn_unregister(cfg: RelayConfig) {
    if cfg.connect_code.is_empty() {
        return;
    }
    thread::Builder::new()
        .name("mcp-relay-unregister".into())
        .spawn(move || {
            let endpoint = format!("{}?key={}", cfg.register_endpoint(), cfg.connect_code);
            let body = serde_json::json!({ "key": cfg.connect_code }).to_string();
            let agent: ureq::Agent = ureq::Agent::config_builder()
                .timeout_global(Some(RELAY_DELETE_TIMEOUT))
                .http_status_as_error(false)
                .build()
                .into();
            if let Ok(req) = ureq::http::Request::builder()
                .method("DELETE")
                .uri(&endpoint)
                .header("Content-Type", "application/json")
                .body(body)
            {
                let _ = agent.run(req);
            }
        })
        .ok();
}

fn register_tunnel() -> Result<(String, u16, String, usize), String> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(12)))
        .build()
        .into();
    let mut last_err = String::new();
    for (host, endpoint) in [
        ("localtunnel.me", "https://localtunnel.me/?new"),
        ("loca.lt", "https://loca.lt/?new"),
    ] {
        match agent.get(endpoint).call() {
            Ok(mut resp) => {
                let body: serde_json::Value = resp
                    .body_mut()
                    .read_json()
                    .map_err(|e| format!("Invalid tunnel response: {e}"))?;
                let url = body
                    .get("url")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| "Tunnel response missing url".to_string())?
                    .to_string();
                let port = body
                    .get("port")
                    .and_then(|v| v.as_u64())
                    .and_then(|p| u16::try_from(p).ok())
                    .ok_or_else(|| "Tunnel response missing port".to_string())?;
                let max_conn = body
                    .get("max_conn_count")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(4) as usize;
                return Ok((host.to_string(), port, url, max_conn));
            }
            Err(e) => {
                last_err = format!("{endpoint}: {e}");
            }
        }
    }
    Err(format!("Could not open public tunnel ({last_err})"))
}

fn bridge_once(mut remote: TcpStream, local_port: u16, stop: &AtomicBool, gen_stop: &AtomicBool) -> io::Result<()> {
    use std::io::{Read, Write};
    // Wait for the first bytes from the remote client before connecting to the local MCP server.
    // Connecting eagerly causes the local HTTP server to time out idle pool sockets and drop the tunnel (503).
    let _ = remote.set_read_timeout(Some(Duration::from_millis(500)));
    let mut first = [0u8; 4096];
    let idle_since = Instant::now();
    let first_n = loop {
        if stop.load(Ordering::Relaxed) || gen_stop.load(Ordering::Relaxed) {
            return Ok(());
        }
        // A pool socket idle for long is replaced (the caller reconnects at
        // once): it may be dead on the far side without this end knowing.
        if idle_since.elapsed() >= IDLE_RECYCLE {
            return Ok(());
        }
        match remote.read(&mut first) {
            Ok(0) => return Ok(()),
            Ok(n) => break n,
            Err(e) if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut => continue,
            Err(e) => return Err(e),
        }
    };
    let _ = remote.set_read_timeout(None);
    let mut local = TcpStream::connect(("127.0.0.1", local_port))?;
    let _ = local.set_nodelay(true);
    local.write_all(&first[..first_n])?;
    let mut r_in = remote.try_clone()?;
    let mut l_out = local.try_clone()?;
    let mut l_in = local;
    let mut r_out = remote;
    let t = thread::spawn(move || {
        let _ = io::copy(&mut r_in, &mut l_out);
        let _ = l_out.shutdown(std::net::Shutdown::Write);
    });
    if !stop.load(Ordering::Relaxed) {
        let _ = io::copy(&mut l_in, &mut r_out);
        let _ = r_out.shutdown(std::net::Shutdown::Write);
    }
    let _ = t.join();
    Ok(())
}
