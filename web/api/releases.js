// GET /api/releases?per_page=&page=  ->  GitHub's release list for GITHUB_REPO.
// RuStudio's "What's new" screen reads it (src/changelog_screen.rs).

import { passthrough } from "./_github.js";

export default {
  fetch(request) {
    const q = new URL(request.url).searchParams;
    const params = new URLSearchParams();
    const perPage = Number(q.get("per_page"));
    const page = Number(q.get("page"));
    if (perPage >= 1 && perPage <= 100) params.set("per_page", String(perPage));
    if (page >= 1 && page <= 50) params.set("page", String(page));
    const qs = params.toString();
    return passthrough("/releases" + (qs ? "?" + qs : ""));
  },
};
