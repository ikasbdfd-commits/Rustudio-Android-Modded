// GET /api/download/<tag>/<file name>   one file of a release
// GET /api/download/latest/<abi>        the newest APK for an ABI
//                                       (arm64-v8a, armeabi-v7a, x86_64, x86, universal)
//
// Redirects to a signed file URL that GitHub issues for a few minutes, so the
// repository can stay private and the file's bytes never pass through this
// site. The app's updater and the landing page's button use these links.

import { CORS, json } from "./_lib.js";
import { ghGet, ghHeaders, repo } from "./_github.js";

function parts(request) {
  const u = new URL(request.url);
  const tag = u.searchParams.get("tag");
  const file = u.searchParams.get("file");
  if (tag && file) return { tag, file };
  const m = u.pathname.match(/^\/api\/download\/([^/]+)\/([^/]+)$/);
  return m ? { tag: decodeURIComponent(m[1]), file: decodeURIComponent(m[2]) } : {};
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const { tag, file } = parts(request);
    if (!tag || !file || tag.length > 64 || file.length > 200) return json({ message: "Unknown download." }, 404);

    const { res, error } = await ghGet(tag === "latest" ? "/releases/latest" : `/releases/tags/${encodeURIComponent(tag)}`);
    if (error) return error;
    const rel = await res.json();
    const assets = rel.assets || [];
    const asset =
      tag === "latest"
        ? assets.find((a) => a.name.endsWith(`-${file}-release.apk`)) || assets.find((a) => a.name === file)
        : assets.find((a) => a.name === file);
    if (!asset) return json({ message: "That file is not in the release." }, 404);

    // GitHub answers a binary request for an asset with a redirect to a
    // signed URL (valid a few minutes): pass that redirect on.
    let up;
    try {
      up = await fetch(`https://api.github.com/repos/${repo()}/releases/assets/${asset.id}`, {
        headers: ghHeaders("application/octet-stream"),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return json({ message: "The release store did not answer." }, 502);
    }
    const location = up.headers.get("location");
    if (up.status >= 300 && up.status < 400 && location) {
      return new Response(null, {
        status: 302,
        headers: { Location: location, "Cache-Control": "no-store", ...CORS },
      });
    }
    return json({ message: `The release store answered HTTP ${up.status}.` }, 502);
  },
};
