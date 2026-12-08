// The GitHub repository whose releases RuStudio Modded installs updates from.
// Set GITHUB_REPO ("owner/name") in the Vercel project's environment
// variables; changing it later needs no app update, because the app asks
// this site (/api/release) rather than GitHub directly. GITHUB_TOKEN
// (optional, read-only) raises GitHub's rate limit.

import { CORS } from "./_lib.js";

export function repo() {
  const r = (process.env.GITHUB_REPO || "").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) ? r : "";
}

/** Passes a GitHub API answer through unchanged, CDN-cached for 5 minutes. */
export async function passthrough(path) {
  const r = repo();
  if (!r) {
    return new Response(JSON.stringify({ message: "GITHUB_REPO is not configured on the update server." }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
    });
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "rustudio-modded-update-feed",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${r}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
  } catch {
    return new Response(JSON.stringify({ message: "GitHub did not answer." }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
    });
  }
  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": res.ok ? "public, max-age=60, s-maxage=300, stale-while-revalidate=600" : "no-store",
      ...CORS,
    },
  });
}
