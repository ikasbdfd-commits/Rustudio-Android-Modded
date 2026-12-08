// The (private) GitHub repository whose Releases are PortStudio's builds.
// Visitors and the app never see it: this site serves the release feed with
// every download link pointing at /api/download/..., which redirects to a
// short-lived signed file URL.
//
// Environment (Vercel project settings, never in the repository):
//   GITHUB_REPO    owner/name of the repository
//   GITHUB_TOKEN   fine-grained token, that repository only, Contents: read-only
//                  (required once the repository is private)

import { CORS } from "./_lib.js";

export function repo() {
  const r = (process.env.GITHUB_REPO || "").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r) ? r : "";
}

export function ghHeaders(accept = "application/vnd.github+json") {
  const h = { Accept: accept, "User-Agent": "portstudio-update-feed", "X-GitHub-Api-Version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) h.Authorization = `Bearer ${process.env.GITHUB_TOKEN.trim()}`;
  return h;
}

function err(message, status) {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS },
  });
}

/** One release as the app reads it, with GitHub's addresses replaced by this site's. */
export function publicRelease(rel, origin) {
  const tag = rel.tag_name;
  return {
    id: rel.id,
    tag_name: tag,
    name: (rel.name || tag || "").replace(/rustudio/gi, "PortStudio"),
    body: rel.body || "",
    draft: Boolean(rel.draft),
    prerelease: Boolean(rel.prerelease),
    created_at: rel.created_at,
    published_at: rel.published_at,
    html_url: `${origin}/`,
    assets: (rel.assets || []).map((a) => ({
      id: a.id,
      name: a.name,
      size: a.size,
      content_type: a.content_type,
      download_count: a.download_count,
      browser_download_url: `${origin}/api/download/${encodeURIComponent(tag)}/${encodeURIComponent(a.name)}`,
    })),
  };
}

/** GET a GitHub API path for the repository: {res} or an error Response. */
export async function ghGet(path) {
  const r = repo();
  if (!r) return { error: err("The update server has no repository configured.", 503) };
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${r}${path}`, { headers: ghHeaders(), signal: AbortSignal.timeout(10_000) });
  } catch {
    return { error: err("The update server could not reach its release store.", 502) };
  }
  if (!res.ok) {
    const status = res.status === 404 ? 404 : 502;
    return { error: err(status === 404 ? "No release yet." : `Release store answered HTTP ${res.status}.`, status) };
  }
  return { res };
}

/** The release feed (latest, or the list), rewritten to this site's URLs. */
export async function feed(path, origin) {
  const { res, error } = await ghGet(path);
  if (error) return error;
  const data = await res.json();
  const body = Array.isArray(data) ? data.map((r) => publicRelease(r, origin)) : publicRelease(data, origin);
  return new Response(JSON.stringify(body), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=600",
      ...CORS,
    },
  });
}
