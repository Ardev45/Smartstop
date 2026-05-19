# SmartStop Backend

Node.js / Express API for Smart Stop route planning, static web UI, and optional user accounts.

## Quick start

```bash
npm install
cp .env.example .env
# Edit .env with your keys (see below)
npm start
```

Health check: `GET http://localhost:8080/healthz`

Default port is **8080** (override with `PORT=3000 npm start` for local dev).

## Environment variables

| Variable | Required | Purpose |
|----------|----------|---------|
| `GOOGLE_MAPS_API_KEY` | Yes* | Geocoding, directions, Places |
| `MONGODB_STRING` | For auth | User accounts, trips, tiers |
| `JWT_SECRET` | For auth | Sign login tokens |

\* Server starts without it, but `/smart-stop` and maps features will fail.

See `.env.example` for optional API keys, device allowlists, and rate limits.

## What runs without MongoDB

The process **starts** even if MongoDB is unreachable. In that mode:

- Static pages and `/healthz` work
- `/smart-stop` works with `x-device-id` (free tier) or `x-api-key`
- Register / login / subscription endpoints need a working `MONGODB_STRING`

## Publishing to GitHub

- **Do not commit `.env`** — it is gitignored. Use `.env.example` only.
- If `.env` was ever committed, **rotate all secrets** (Maps API key, MongoDB password, JWT secret, API keys) before making the repo public.
- `node_modules/` should not be in the repo; run `npm install` after clone.

## Scripts

| Command | Description |
|---------|-------------|
| `npm start` | Run `node index.js` |
| `npm run dev` | Same as start |

## Docs

- `BACKEND_API.md` — HTTP API reference
- `openapi.yaml` — OpenAPI spec
