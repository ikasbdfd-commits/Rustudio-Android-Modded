// GET /api/releases?per_page=&page=  ->  the release list, download links on
// this site. PortStudio's "What's new" screen reads it (src/changelog_screen.rs).

import { feed } from "./_github.js";

export default {
  fetch(request) {
    const url = new URL(request.url);
    const params = new URLSearchParams();
    const perPage = Number(url.searchParams.get("per_page"));
    const page = Number(url.searchParams.get("page"));
    if (perPage >= 1 && perPage <= 100) params.set("per_page", String(perPage));
    if (page >= 1 && page <= 50) params.set("page", String(page));
    const qs = params.toString();
    return feed("/releases" + (qs ? "?" + qs : ""), url.origin);
  },
};
