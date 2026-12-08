//! Keeps the MCP server reachable while the app is in the background.
//!
//! An AI app on the same phone (or a client through the public tunnel,
//! src/mcp/tunnel.rs) talks to the editor while the person is in that app,
//! so rustudio sits in the background the whole time. Without a foreground
//! service Android freezes a backgrounded process's threads within seconds
//! (the cached-apps freezer), drops its sockets in Doze, and OEM power
//! managers (MediaTek phones' especially) kill it: the "MCP disconnects as
//! soon as I leave the app" reports. `McpKeepAliveService.java` is that
//! service (a "data sync" foreground service with an ongoing notification,
//! a partial wake lock and a Wi-Fi lock); it runs exactly while the MCP
//! server listens. The calls themselves run on the editor's loop between
//! frames (src/native_loop.rs, app.rs hidden_mcp_tick).

use std::sync::atomic::{AtomicBool, Ordering};

static ACTIVE: AtomicBool = AtomicBool::new(false);

/// Starts or stops the keepalive service to match `listening` (only calls
/// into Java when that changes; called every frame from `mcp_tick`).
pub fn sync(listening: bool) {
    let prev = ACTIVE.swap(listening, Ordering::AcqRel);
    if prev == listening {
        return;
    }
    use jni::objects::JValue;
    use jni::{jni_sig, jni_str};
    let res = super::jni::with_activity(|env, activity| {
        env.call_method(activity, jni_str!("setMcpKeepAliveActive"), jni_sig!("(Z)V"), &[JValue::Bool(listening)])?;
        Ok(())
    });
    match res {
        Ok(()) => log::info!("MCP background keepalive service active={listening}"),
        Err(e) => {
            log::warn!("MCP: could not update the background keepalive service (active={listening}): {e}");
            // Try again on a later frame.
            ACTIVE.store(prev, Ordering::Release);
        }
    }
}
