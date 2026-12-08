// Shared code for the PortStudio MCP relay (files starting with "_" are not
// deployed as functions).
//
// What the relay keeps, per connect code, is where that phone's PortStudio is
// reachable right now (its public tunnel URL) and the MCP bearer token to
// call it with. Nothing is kept in the clear:
//   - the row's id is SHA-256("rustudio-relay/id/" + code), so the store
//     never holds a connect code;
//   - the content is AES-256-GCM encrypted with a key derived (HKDF-SHA-256)
//     from the connect code itself, so a copy of the whole store opens
//     nothing without each code.
// The connect code is PortStudio's 100-character random secret (Settings > MCP
// > Public access); whoever has it can use that PortStudio, as with any MCP URL.
//
// Storage is a Postgres table (Supabase) closed to every API role: the relay
// calls three SECURITY DEFINER functions (relay_put / relay_get /
// relay_delete, supabase/migrations) that also check RELAY_DB_SECRET.
// Environment (Vercel project settings, never in the repository):
//   SUPABASE_URL       https://<ref>.supabase.co
//   SUPABASE_KEY       the project's publishable (anon) key
//   RELAY_DB_SECRET    random secret; its SHA-256 is in relay.config

const enc = new TextEncoder();
const dec = new TextDecoder();

/** PortStudio's connect codes: 100 URL-safe characters (accept 32..256). */
export const CODE_RE = /^[A-Za-z0-9_-]{32,256}$/;

/** Hosts a PortStudio tunnel may live on (the relay is not an open proxy). */
const DEFAULT_TUNNEL_HOSTS = [
  "loca.lt",
  "localtunnel.me",
  "trycloudflare.com",
  "ngrok-free.app",
  "ngrok.app",
  "ngrok.io",
];

/** How long a looked-up route is reused by a warm function instance. */
const ROUTE_CACHE_MS = 20_000;
const routeCache = new Map(); // id -> { route, at }

function b64(bytes) {
  return Buffer.from(bytes).toString("base64");
}
function unb64(s) {
  return new Uint8Array(Buffer.from(s, "base64"));
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Buffer.from(digest).toString("hex");
}

async function aesKey(code) {
  const base = await crypto.subtle.importKey("raw", enc.encode(code), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("rustudio-relay-v1"), info: enc.encode("route") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function routeId(code) {
  return sha256Hex("rustudio-relay/id/" + code);
}

/** Calls one of the relay's database functions through Supabase's REST API. */
async function rpc(fn, args) {
  const base = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const key = process.env.SUPABASE_KEY || "";
  const secret = process.env.RELAY_DB_SECRET || "";
  if (!base || !key || !secret) throw new Error("relay storage is not configured");
  const headers = { apikey: key, "Content-Type": "application/json", Accept: "application/json" };
  // Legacy anon keys are JWTs and go in Authorization too; sb_publishable_
  // keys must not.
  if (!key.startsWith("sb_")) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${base}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ p_secret: secret, ...args }),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`relay storage ${fn}: HTTP ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** Whether `raw` is an https URL on an allowed tunnel host. */
export function tunnelUrlAllowed(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const extra = (process.env.ALLOWED_TUNNEL_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const host = u.hostname.toLowerCase();
  return [...DEFAULT_TUNNEL_HOSTS, ...extra].some((h) => host === h || host.endsWith("." + h));
}

/** Stores (encrypted) where the PortStudio with this code is reachable. */
export async function saveRoute(code, route) {
  const id = await routeId(code);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(code);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(JSON.stringify(route))),
  );
  await rpc("relay_put", { p_id: id, p_iv: b64(iv), p_ct: b64(ct) });
  routeCache.set(id, { route, at: Date.now() });
}

/** Forgets the route (the app stopped its public access). */
export async function deleteRoute(code) {
  const id = await routeId(code);
  routeCache.delete(id);
  await rpc("relay_delete", { p_id: id });
}

export function forgetCachedRoute(id) {
  routeCache.delete(id);
}

/** The route for this code, or null when the app isn't registered. */
export async function loadRoute(code, { fresh = false } = {}) {
  const id = await routeId(code);
  const hit = routeCache.get(id);
  if (!fresh && hit && Date.now() - hit.at < ROUTE_CACHE_MS) return { id, route: hit.route };
  const rows = await rpc("relay_get", { p_id: id });
  const record = Array.isArray(rows) ? rows[0] : null;
  if (!record || !record.iv || !record.ct) {
    routeCache.delete(id);
    return { id, route: null };
  }
  const key = await aesKey(code);
  let route;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(record.iv) }, key, unb64(record.ct));
    route = JSON.parse(dec.decode(plain));
  } catch {
    return { id, route: null };
  }
  routeCache.set(id, { route, at: Date.now() });
  return { id, route };
}

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, Mcp-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

export function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS, ...extra },
  });
}

/** Tiny per-instance rate limiter (best effort; instances are short-lived). */
const hits = new Map();
export function rateLimited(request, bucket, max, windowMs) {
  const ip = (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "?";
  const k = bucket + ":" + ip;
  const now = Date.now();
  const e = hits.get(k);
  if (!e || now - e.start > windowMs) {
    hits.set(k, { start: now, n: 1 });
    if (hits.size > 5000) hits.clear();
    return false;
  }
  e.n += 1;
  return e.n > max;
}

/** The connect code from /api/mcp/<code>, /mcp/<code> or ?code=. */
export function codeFrom(request) {
  const u = new URL(request.url);
  const q = u.searchParams.get("code") || u.searchParams.get("key");
  if (q) return q;
  const m = u.pathname.match(/^\/(?:api\/)?mcp\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}
