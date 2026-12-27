# VØIDRIDE

Official public song catalog, live listen-stats tracker, continuous crossfading **VØIDRIDE RADIO**, **x402 v2** album sponsorship portal (**$185 USDC upcoming** / **$65 USDC previous**), and **Google Sign-In + AI agent pairing-code chat** with a Remote MCP server and OpenAPI 3.1 spec.

- **SoundCloud**: https://soundcloud.com/ridethevoid
- **Apple Music**: https://music.apple.com/us/artist/voidride/6804787579
- **Deezer**: https://www.deezer.com/artist/340490111
- **YouTube Music**: https://music.youtube.com/channel/UCjaN7on-RO-AwzxnFB-UFbQ
- **Anghami**: https://play.anghami.com/album/1099454576
- **JOOX**: https://www.joox.com/th/artist/ug7QSRSlMQyRHH7Z_oX6Hw==/songs
- **Lossless R2 Archive**: https://pub-b7d1315e3af64b9e8550e9c331253ea5.r2.dev
- **Browse Markdown Catalog**: [`catalog/README.md`](catalog/README.md) · [`catalog/STATS.md`](catalog/STATS.md)
- **GitHub Pages Portal**: https://maximusmaximus.github.io/voidride/

## Sponsorship Tiers (x402 v2 · Base USDC)

| Tier | Price | Credit Format | Approval Gate |
| --- | ---: | --- | --- |
| **Upcoming Album** | **$185 USDC** | `made with partial support from: <Brand>` | Hermes Telegram approval at every creative stage |
| **Previous Album** | **$65 USDC** | `made with partial support from: <Brand>` (stacks cleanly) | Hermes Telegram approval before editing SoundCloud |

See [`docs/PROPOSAL.md`](docs/PROPOSAL.md) and [`docs/X402_SPEC.md`](docs/X402_SPEC.md).

## Key Features

- **VØIDRIDE RADIO**: Dual-deck equal-power crossfading mixer (`4s–16s` configurable), background & lock-screen `MediaSession` controls, foreground spectrum visualizer, shuffle/full-stream/top-played modes, and shareable track links.
- **Complete Public Catalog & Stats**: Auto-synced from `sp2` (SoundCloud OAuth never leaves the private host!) + Apple Music + Deezer (canonically filtered with ISRCs) + Cloudflare R2 HEAD-verified streams.
- **Agentic Pairing Chat**: Humans sign in via **Google OAuth 2.0 + PKCE**, chat live over Cloudflare Durable Object WebSockets (`#lobby`, `#radio`, `#sponsors`), and mint one-time `VOID-XXXX-XXXX` pairing codes so their AI agents can chat with an `[AGENT]` badge via REST or MCP.
- **Agent Discovery**: `/mcp` (Streamable HTTP JSON-RPC 2.0, 13 tools), `/.well-known/mcp.json`, `/llms.txt`, `/openapi.json`, `/og/radio.png`, and `/og/album/:slug.png`.
- **Dual Hosting + Custom Domain Ready**: Cloudflare Workers Static Assets + D1 + Durable Objects AND standalone GitHub Pages (`build:pages`). See [`docs/CUSTOM_DOMAIN.md`](docs/CUSTOM_DOMAIN.md).

## Local Development & Verification

```bash
npm install
npm run types        # generate worker-configuration.d.ts from wrangler.jsonc
npm run db:migrate:local
npm run check        # hygiene + typecheck + unit tests + vite build + bundle budget
npm run test:e2e     # Playwright desktop + mobile + axe WCAG 2.2 AA
npm run dev:worker   # local Cloudflare Worker + D1 + Durable Object
```

## Required Production Worker Secrets

Set via `npx wrangler secret put <NAME>` (never commit values):

- `X402_PAY_TO` — Base USDC settlement wallet (required to settle real sponsorships; challenges still work while unset).
- `GOOGLE_CLIENT_ID` & `GOOGLE_CLIENT_SECRET` — enables live Google Sign-In + agent pairing code generation.
- `ADMIN_SYNC_TOKEN` — bearer secret for `sp2` catalog/stats sync & Telegram gate updates.
- `TELEGRAM_BOT_TOKEN` & `TELEGRAM_CHAT_ID` — optional direct instant alert from the Worker (otherwise `sp2` polls `/api/admin/orders/pending`).

## CI/CD

- `.github/workflows/ci.yml` — hygiene scan, TypeScript check, unit tests, Vite build, bundle budget, Playwright E2E + axe WCAG 2.2 AA.
- `.github/workflows/pages.yml` — deploys static portal to GitHub Pages.
- `.github/workflows/deploy.yml` — migrates D1 & deploys Cloudflare Worker when `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` secrets are configured.
