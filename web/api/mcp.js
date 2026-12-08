// /api/mcp/<connect code>  (also /mcp/<connect code>)
//
// The permanent MCP URL for one PortStudio. Any MCP client that speaks
// Streamable HTTP uses it as is, with no sign-in: Claude (custom connector),
// ChatGPT (developer mode connector), Claude Code, Cursor, VS Code, Windsurf,
// LM Studio, Gemini CLI... Each request is forwarded to the phone's current
// public tunnel with PortStudio's bearer token added here, so the token never
// leaves the relay and the client never needs it. When PortStudio is closed or
// offline, clients get a clear MCP error instead of a hang.

import { CODE_RE, CORS, codeFrom, forgetCachedRoute, json, loadRoute } from "./_lib.js";

/** Request headers passed on to PortStudio (everything else is dropped). */
const FORWARD_REQUEST = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
/** Response headers passed back to the client. */
const FORWARD_RESPONSE = ["content-type", "mcp-session-id", "mcp-protocol-version"];
/** A little under the function's 300 s limit. */
const UPSTREAM_TIMEOUT_MS = 290_000;

const OFFLINE_EN =
  "PortStudio is not reachable right now. On the phone: open PortStudio, top bar > MCP > turn on Public access (the app can then stay in the background). Then try again.";

function rpcId(bodyText) {
  try {
    const msg = JSON.parse(bodyText);
    return Array.isArray(msg) ? null : { id: msg?.id ?? null, method: msg?.method ?? "" };
  } catch {
    return null;
  }
}

/** An MCP-shaped answer for a request that can't reach PortStudio. */
function offline(bodyText, detail, status = 503) {
  const rpc = rpcId(bodyText);
  const message = detail ? `${OFFLINE_EN} (${detail})` : OFFLINE_EN;
  if (rpc && rpc.id !== null && rpc.id !== undefined) {
    // A tool call gets a tool result, so the model reads why and can tell
    // the person; anything else gets a JSON-RPC error.
    if (rpc.method === "tools/call") {
      return json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: message }], isError: true } });
    }
    return json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message } }, status);
  }
  return json({ error: "rustudio_offline", message }, status);
}

function statusPage(origin, online) {
  const color = online ? "#22c55e" : "#f97316";
  const text = online ? "PortStudio is online — this MCP URL is ready." : "PortStudio is offline — open the app and turn on Public access.";
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PortStudio MCP</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1020;color:#e5e7eb;font:16px system-ui,sans-serif">
<div style="max-width:520px;padding:32px;text-align:center"><div style="width:14px;height:14px;border-radius:50%;background:${color};margin:0 auto 16px;box-shadow:0 0 18px ${color}"></div>
<h1 style="font-size:22px;margin:0 0 8px">PortStudio MCP</h1><p style="color:#9ca3af;margin:0 0 20px">${text}</p>
<p style="color:#9ca3af;font-size:14px">Paste this page's address into Claude, ChatGPT or any MCP client as a custom connector (no sign-in).</p>
<a style="color:#60a5fa" href="${origin}/">${origin.replace(/^https?:\/\//, "")}</a></div></body>`,
    { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    const code = codeFrom(request);
    if (!CODE_RE.test(code)) {
      return json({ error: "not_found", message: "Unknown MCP URL. Copy it again from PortStudio (top bar > MCP)." }, 404);
    }

    const bodyText = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
    const accept = request.headers.get("accept") || "";
    const browser = request.method === "GET" && accept.includes("text/html") && !accept.includes("text/event-stream");

    let id, route;
    try {
      ({ id, route } = await loadRoute(code));
    } catch (e) {
      console.error("relay: route lookup failed", e);
      return offline(bodyText, "relay storage error", 502);
    }
    if (!route?.tunnelUrl) return browser ? statusPage(url.origin, false) : offline(bodyText, "not registered");

    const headers = new Headers();
    for (const h of FORWARD_REQUEST) {
      const v = request.headers.get(h);
      if (v) headers.set(h, v);
    }
    if (!headers.has("content-type") && bodyText) headers.set("content-type", "application/json");
    if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream");
    if (route.token) headers.set("authorization", `Bearer ${route.token}`);
    // localtunnel shows browsers a reminder page unless this header is sent.
    headers.set("bypass-tunnel-reminder", "rustudio");
    headers.set("user-agent", "rustudio-relay/1.0");

    if (browser) {
      // A person opened the URL: ping PortStudio and show a status page.
      try {
        const r = await fetch(route.tunnelUrl, {
          method: "POST",
          headers: { ...Object.fromEntries(headers), "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: "status", method: "ping" }),
          signal: AbortSignal.timeout(8000),
        });
        return statusPage(url.origin, r.ok);
      } catch {
        return statusPage(url.origin, false);
      }
    }

    // One attempt through a route: {upstream} or {fail: [detail, status]}.
    // (PortStudio itself never answers 404 on /mcp: a 404 is the tunnel
    // service saying this tunnel no longer exists.)
    const attempt = async (r) => {
      if (r.token) headers.set("authorization", `Bearer ${r.token}`);
      try {
        const upstream = await fetch(r.tunnelUrl, {
          method: request.method,
          headers,
          body: bodyText || undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        });
        if ([404, 408, 502, 503, 504].includes(upstream.status)) return { fail: [`tunnel HTTP ${upstream.status}`, 503] };
        // Never pass a 401 + WWW-Authenticate on: clients would start an
        // OAuth flow this server doesn't have.
        if (upstream.status === 401 || upstream.status === 403) {
          return { fail: ["the app rejected the relay's token; reopen Public access in the app", 503] };
        }
        return { upstream };
      } catch (e) {
        const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
        return { fail: [timedOut ? "timed out" : "tunnel unreachable", timedOut ? 504 : 502], timedOut };
      }
    };

    let result = await attempt(route);
    if (result.fail) {
      forgetCachedRoute(id);
      // The app replaces a dropped tunnel within seconds and re-registers:
      // read the route again and, if it moved, try the new tunnel once.
      if (!result.timedOut) {
        try {
          const fresh = (await loadRoute(code, { fresh: true })).route;
          if (fresh?.tunnelUrl && fresh.tunnelUrl !== route.tunnelUrl) result = await attempt(fresh);
        } catch {
          /* keep the first failure */
        }
      }
    }
    if (result.fail) {
      forgetCachedRoute(id);
      return offline(bodyText, result.fail[0], result.fail[1]);
    }
    const upstream = result.upstream;

    const out = new Headers(CORS);
    for (const h of FORWARD_RESPONSE) {
      const v = upstream.headers.get(h);
      if (v) out.set(h, v);
    }
    out.set("Cache-Control", "no-store");
    return new Response(upstream.body, { status: upstream.status, headers: out });
  },
};
