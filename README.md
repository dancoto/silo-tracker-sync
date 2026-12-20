# silo-tracker-sync

A lightweight media sync webhook server built in TypeScript with [Bun](https://bun.sh/) for [Silo](https://github.com/Silo-Server/silo-server). Paired with the thin [`silo-plugin-tracker-webhook`](https://github.com/dancoto/silo-plugin-tracker-webhook) Silo plugin (`event_consumer.v1`), it receives Silo playback and catalog events, routes between Anime (3-tier mapping: custom overrides → AniBridge → Anime-Lists XML) and standard TV Shows/Movies, and scrobbles watch history to **Simkl** and **AniList** per Silo household profile.

Includes an **Angular + Material UI** web dashboard for multi-profile tracker authentication, token health/auto-refresh, and anime mapping overrides management.

## Architecture

1. **[`silo-plugin-tracker-webhook`](https://github.com/dancoto/silo-plugin-tracker-webhook)** (Go `event_consumer.v1` plugin installed in Silo) subscribes to `session.started`, `session.stopped`, `catalog.library.changed`, and `catalog.item.changed`, forwarding them via HTTP POST to `POST /webhook` with optional `X-Webhook-Secret`.
2. **`silo-tracker-sync`** enriches incoming events through Silo's `/api/v2/libraries` and `/api/v2/admin/catalog/items` APIs using a Silo admin account API key (`sa_...`), applies library rules (`anime_libraries`, `private_anime_libraries`, `excluded_libraries`), resolves anime mappings, scrobbles to Simkl/AniList, sends Apprise missing-mapping alerts, and keeps the SQLite anime catalog (`data/anime-catalog.db`) updated.
3. **Profile-keyed tokens**: Silo household profiles are keyed as `"<user_id>:<profile_id>"` in `config.toml` (with human-readable labels like `daniel (Kids)` in the `/auth` UI), preventing collisions across accounts.

## Setup

1. Create an **unscoped admin account API key** (`sa_...`) in Silo.
2. Copy `config.example.toml` to `config.toml` and fill in `[silo]` (`url`, `api_key`, optional `webhook_secret`), `[simkl]`, and optional `[anilist]` / `[apprise]`.
3. Install `silo-plugin-tracker-webhook` in Silo (**Admin → Plugins → Upload Plugin**), set the webhook URL to `http://<silo-tracker-sync-host>:3000/webhook` and matching shared secret, click **Check Connection**, and enable the plugin.
4. Open `http://<host>:3000/` to link each Silo profile to Simkl and/or AniList, and `/overrides` to scan your Silo anime libraries and manage custom episode mappings.

## Development

```bash
bun install
cd frontend && bun install && cd ..
bun run build:frontend
bun run test
bun run lint
```
