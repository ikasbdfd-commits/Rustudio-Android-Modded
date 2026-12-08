// GET /api/health  ->  liveness of the relay and whether its storage and
// update feed are configured (no secrets in the answer).

import { repo } from "./_github.js";

export default {
  fetch() {
    return new Response(
      JSON.stringify({
        ok: true,
        service: "portstudio",
        relay: {
          storage: Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_KEY && process.env.RELAY_DB_SECRET),
        },
        updates: { configured: Boolean(repo()), token: Boolean(process.env.GITHUB_TOKEN) },
        time: new Date().toISOString(),
      }),
      { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" } },
    );
  },
};
