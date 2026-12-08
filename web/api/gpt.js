// ChatGPT Custom GPT bridge (GPT Actions), for accounts without MCP
// connectors (free ChatGPT, the mobile app):
//
//   GET  /api/gpt/openapi.json   the Actions schema: Custom GPT > Configure >
//                                Actions > Import from URL
//   POST /api/gpt/tools          {connectCode}                       -> {ok, tools}
//   POST /api/gpt/call           {connectCode, toolName, arguments}  -> {ok, content, isError}
//
// The person pastes their Connect Code into the chat; each call opens an MCP
// session with their PortStudio through the relay's stored route
// (same storage and checks as /api/mcp/<code>).

import { CODE_RE, CORS, forgetCachedRoute, json, loadRoute } from "./_lib.js";

const TIMEOUT_MS = 280_000;

function op(request) {
  const u = new URL(request.url);
  const q = u.searchParams.get("op");
  if (q) return q;
  if (u.pathname.endsWith("/openapi.json")) return "openapi";
  if (u.pathname.endsWith("/tools")) return "tools";
  return "call";
}

function schema(origin) {
  const codeProp = {
    type: "string",
    description: "The user's PortStudio Connect Code (starts with rs_, 100 characters) from PortStudio > MCP.",
  };
  const err = {
    description: "PortStudio is offline or the code is wrong",
    content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "PortStudio",
      version: "1.0.0",
      description:
        "Build and edit Roblox places in the user's PortStudio (Android) through its MCP tools. Ask the user for their Connect Code once, list the tools, then call them.",
    },
    servers: [{ url: origin }],
    paths: {
      "/api/gpt/tools": {
        post: {
          operationId: "listTools",
          summary: "List PortStudio's tools",
          description: "Returns every tool the user's PortStudio exposes, with its input schema. Call this first.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", required: ["connectCode"], properties: { connectCode: codeProp } },
              },
            },
          },
          responses: {
            200: {
              description: "The tools",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ListToolsResponse" } } },
            },
            503: err,
          },
        },
      },
      "/api/gpt/call": {
        post: {
          operationId: "callTool",
          summary: "Call one PortStudio tool",
          description: "Runs a tool from listTools in the user's open PortStudio with JSON arguments matching its input schema.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["connectCode", "toolName"],
                  properties: {
                    connectCode: codeProp,
                    toolName: { type: "string", description: "Exact tool name from listTools." },
                    arguments: { type: "object", additionalProperties: true, description: "The tool's arguments." },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: "The tool's result",
              content: { "application/json": { schema: { $ref: "#/components/schemas/CallToolResponse" } } },
            },
            503: err,
          },
        },
      },
    },
    components: {
      schemas: {
        ListToolsResponse: {
          type: "object",
          properties: { ok: { type: "boolean" }, tools: { type: "array", items: { type: "object", additionalProperties: true } } },
        },
        CallToolResponse: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            toolName: { type: "string" },
            isError: { type: "boolean" },
            content: { type: "array", items: { type: "object", additionalProperties: true } },
          },
        },
        ErrorResponse: { type: "object", properties: { ok: { type: "boolean" }, error: { type: "string" } } },
      },
    },
  };
}

/** One JSON-RPC message to PortStudio; the answer may be JSON or SSE. */
async function rpc(route, sessionId, message, signal) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "bypass-tunnel-reminder": "rustudio",
    "user-agent": "rustudio-relay/1.0",
  };
  if (route.token) headers.authorization = `Bearer ${route.token}`;
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await fetch(route.tunnelUrl, { method: "POST", headers, body: JSON.stringify(message), signal });
  const session = res.headers.get("mcp-session-id") || sessionId;
  const text = await res.text();
  let body = null;
  if ((res.headers.get("content-type") || "").includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      try {
        const m = JSON.parse(data);
        if (m && m.id === message.id) body = m;
      } catch {
        /* keep-alive */
      }
    }
  } else if (text.trim()) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: res.status, session, body };
}

const OFFLINE = "PortStudio is offline. Open PortStudio on the phone, top bar > MCP > turn on Public access, then try again.";

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    const which = op(request);

    if (which === "openapi") {
      return new Response(JSON.stringify(schema(url.origin), null, 2), {
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300", ...CORS },
      });
    }
    if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Body must be JSON." }, 400);
    }
    const code = String(body?.connectCode || "").trim();
    if (!CODE_RE.test(code)) {
      return json({ ok: false, error: "That Connect Code isn't valid. Copy it again from PortStudio > MCP." }, 400);
    }
    const action = which === "tools" || body?.action === "list_tools" ? "list" : "call";
    const toolName = typeof body?.toolName === "string" ? body.toolName.trim() : "";
    const args = body?.arguments ?? {};
    if (action === "call" && !toolName) return json({ ok: false, error: "toolName is required." }, 400);
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return json({ ok: false, error: "arguments must be a JSON object." }, 400);
    }

    let id, route;
    try {
      ({ id, route } = await loadRoute(code));
    } catch (e) {
      console.error("gpt: route lookup failed", e);
      return json({ ok: false, error: "The relay's storage is unavailable; try again shortly." }, 502);
    }
    if (!route?.tunnelUrl) return json({ ok: false, error: OFFLINE }, 503);

    const signal = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const init = await rpc(
        route,
        undefined,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rustudio-gpt-bridge", version: "1.0.0" } },
        },
        signal,
      );
      if (!init.body?.result) {
        forgetCachedRoute(id);
        return json({ ok: false, error: `${OFFLINE} (HTTP ${init.status})` }, 503);
      }
      await rpc(route, init.session, { jsonrpc: "2.0", method: "notifications/initialized" }, signal).catch(() => {});
      const message =
        action === "list"
          ? { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
          : { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: toolName, arguments: args } };
      const res = await rpc(route, init.session, message, signal);
      if (res.body?.error) return json({ ok: false, toolName, error: res.body.error.message || "PortStudio returned an error." }, 502);
      const result = res.body?.result;
      if (!result) return json({ ok: false, error: `Unexpected answer from PortStudio (HTTP ${res.status}).` }, 502);
      if (action === "list") return json({ ok: true, tools: result.tools || [] });
      return json({ ok: true, toolName, isError: Boolean(result.isError), content: result.content || [] });
    } catch (e) {
      forgetCachedRoute(id);
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      return json({ ok: false, error: timedOut ? "PortStudio took too long to answer." : OFFLINE }, timedOut ? 504 : 503);
    }
  },
};
