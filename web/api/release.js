// GET /api/release  ->  GitHub's "latest release" JSON for GITHUB_REPO
// (never a draft or pre-release). RuStudio's update screen reads it
// (src/update.rs FEED): tag_name, assets[].browser_download_url, body, html_url.

import { passthrough } from "./_github.js";

export default {
  fetch() {
    return passthrough("/releases/latest");
  },
};
