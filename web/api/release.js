// GET /api/release  ->  the latest release (never a draft or pre-release),
// with every download link on this site. PortStudio's update screen reads it
// (src/update.rs FEED): tag_name, assets[].browser_download_url, body.

import { feed } from "./_github.js";

export default {
  fetch(request) {
    return feed("/releases/latest", new URL(request.url).origin);
  },
};
