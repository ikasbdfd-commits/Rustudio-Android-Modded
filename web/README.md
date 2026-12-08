# PortStudio — website, MCP relay and update server

Deployed on Vercel at **https://portstudio-app.vercel.app** (project root: `web/`).

| Path | What it does |
|---|---|
| `/` | Landing page (TR / EN). The first visit picks the language from the visitor's country (`/api/geo`); the switch at the top changes it. |
| `/api/mcp/<connect code>` | The permanent MCP URL for one PortStudio. Works as a custom connector in Claude, ChatGPT (developer mode) and any Streamable HTTP MCP client, with no sign-in. Forwards to the phone's current tunnel and adds the app's bearer token. |
| `/api/gpt/openapi.json`, `/api/gpt/tools`, `/api/gpt/call` | ChatGPT Custom GPT (Actions) bridge for accounts without MCP connectors: import the schema, then paste the Connect Code in the chat. |
| `/api/register` | `POST {key, tunnelUrl, token}` / `DELETE ?key=`: PortStudio announces or withdraws its tunnel (`src/mcp/tunnel.rs`). |
| `/api/release`, `/api/releases` | The in-app updater's feed (`src/update.rs`, `src/changelog_screen.rs`): the releases of the private repository `GITHUB_REPO`, with every download link on this site. |
| `/api/download/<tag>/<file>`, `/indir` | Downloads: redirects to a short-lived signed file URL, so the repository stays private. `/indir` is the newest arm64 APK. |
| `/api/health` | Liveness and configuration check (no secrets). |

## Security

- The relay stores, per connect code, only `SHA-256(code)` and an AES-256-GCM
  ciphertext keyed (HKDF) by the code itself: the database alone opens nothing.
- The table is closed to every API role; the relay calls three `SECURITY DEFINER`
  functions that also check `RELAY_DB_SECRET` (`supabase/migrations`).
- Tunnel URLs must be https on a known tunnel host, so the relay is not an open proxy.
- A 401 from the app is never passed on (clients would start an OAuth flow).

## Environment variables (Vercel project settings — never commit them)

| Name | Value |
|---|---|
| `SUPABASE_URL` | `https://<ref>.supabase.co` |
| `SUPABASE_KEY` | the Supabase project's publishable key |
| `RELAY_DB_SECRET` | a long random secret; its SHA-256 goes in `relay.config` (see the migration) |
| `GITHUB_REPO` | `owner/name` of the repository whose Releases are the app's updates |
| `GITHUB_TOKEN` | optional, read-only: raises GitHub's API rate limit |
| `ALLOWED_TUNNEL_HOSTS` | optional, extra comma-separated tunnel host suffixes |

## Shipping an app update

1. Bump `version` in `Cargo.toml` and `crates/rustudio-android/manifest.yaml`.
2. Push a tag `vX.Y.Z`. GitHub Actions builds and signs the APKs (secret
   `ANDROID_SIGNING_PEM`) and publishes the GitHub Release.
3. Installed apps see it through `/api/release` within ~5 minutes.
