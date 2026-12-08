// GET /api/geo  ->  {country}  the visitor's country from Vercel's edge
// (x-vercel-ip-country, ISO 3166-1 alpha-2). The landing page uses it only to
// pick its first language; nothing is stored or logged.

export default {
  fetch(request) {
    const country = (request.headers.get("x-vercel-ip-country") || "").toUpperCase() || null;
    return new Response(JSON.stringify({ country }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
    });
  },
};
