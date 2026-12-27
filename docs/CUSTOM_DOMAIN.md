# Connecting a Custom Domain

This repository works on **both** GitHub Pages and Cloudflare Workers Static Assets, and is ready for a custom domain at any time.

## Option A: Custom Domain on Cloudflare Workers (Recommended — full API + WS + MCP)

1. Add the domain to your Cloudflare account (DNS active).
2. In `wrangler.jsonc`, add:
   ```jsonc
   "routes": [
     { "pattern": "voidride.yourdomain.com", "custom_domain": true }
   ]
   ```
   (Or use your apex domain `yourdomain.com`.)
3. Run `npx wrangler deploy`. Cloudflare automatically provisions TLS and routes all traffic (SPA, `/api/*`, `/ws/*`, `/mcp`, `/og/*`, `/s/*`) through the Worker.
4. Add `https://yourdomain.com/api/auth/google/callback` to your Google OAuth 2.0 client's Authorized Redirect URIs.

## Option B: Custom Domain on GitHub Pages (Static + Cross-Origin Worker API)

1. Rename `public/CNAME.example` to `public/CNAME` containing only your domain (e.g. `voidride.yourdomain.com`).
2. Add a `CNAME` DNS record pointing to `maximusmaximus.github.io` (or `A` records for apex).
3. Update `PAGES_URL` in `wrangler.jsonc` and enable Enforce HTTPS in GitHub repo → Settings → Pages.
4. Update `WORKER_FALLBACK_URL` in `src/web/app.js` if you attach a custom Worker API domain (e.g. `https://api.yourdomain.com`).
