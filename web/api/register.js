// POST   /api/register  {key, tunnelUrl, token}  PortStudio announces where it is
//                                                (src/mcp/tunnel.rs: at start, every
//                                                30 minutes and on every change)
// DELETE /api/register?key=<code>                PortStudio stopped its public access
//
// The key is PortStudio's connect code; the permanent MCP URL for it is
// https://<this site>/api/mcp/<key>.

import { CODE_RE, CORS, deleteRoute, json, rateLimited, saveRoute, tunnelUrlAllowed } from "./_lib.js";

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (rateLimited(request, "register", 40, 60_000)) {
      return json({ ok: false, error: "Too many requests, slow down." }, 429);
    }
    const url = new URL(request.url);

    if (request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: "Body must be JSON: {key, tunnelUrl, token}." }, 400);
      }
      const key = String(body?.key || "");
      const tunnelUrl = String(body?.tunnelUrl || "").trim();
      const token = String(body?.token || "");
      if (!CODE_RE.test(key)) return json({ ok: false, error: "Invalid connect code." }, 400);
      if (!tunnelUrlAllowed(tunnelUrl)) {
        return json({ ok: false, error: "tunnelUrl must be an https URL on a supported tunnel host." }, 400);
      }
      if (token.length > 512) return json({ ok: false, error: "Token too long." }, 400);
      await saveRoute(key, { tunnelUrl, token, registeredAt: Date.now() });
      return json({ ok: true, url: `${url.origin}/api/mcp/${key}` });
    }

    if (request.method === "DELETE") {
      let key = url.searchParams.get("key") || "";
      if (!key) {
        try {
          key = String((await request.json())?.key || "");
        } catch {
          /* no body */
        }
      }
      if (!CODE_RE.test(key)) return json({ ok: false, error: "Invalid connect code." }, 400);
      await deleteRoute(key);
      return json({ ok: true });
    }

    return json({ ok: false, error: "Use POST to register or DELETE to unregister." }, 405, { Allow: "POST, DELETE, OPTIONS" });
  },
};
