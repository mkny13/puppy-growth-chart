# puppy-growth-sync (Cloudflare Worker)

Tiny proxy between the puppy growth chart frontend and `data/weights.json` in
this repo. Holds a GitHub PAT server-side so the static site never sees it.

## Routes

- `GET /api/data` — returns `{ version, updated, entries }`.
- `PUT /api/data` — body `{ entries: [...] }`. Validates the payload, writes
  `data/weights.json`, and commits to `main`. Makes up to 3 attempts on
  409/422 SHA conflicts.

Both routes require:
- `Origin: https://mkny13.github.io` (or `http://localhost:*` / `http://127.0.0.1:*` for dev)
- `X-App-Key: <APP_KEY>` header

### Validation limits and responses

- **Limits:** `entries` must be an array of at most 5000 items; `week` must be
  a finite number from `0` to `520`; `luke` and `leia`, when present, must be
  finite numbers above `0` and at most `400`. Unknown keys on entries are
  dropped (`{ week, luke?, leia? }`).
- **Responses:**
  - `400` — invalid JSON or failed body validation
  - `403` — disallowed `Origin` or missing/wrong `X-App-Key`
  - `404` — any path other than `/api/data`
  - `405` — any method other than `GET`, `PUT`, `OPTIONS`
  - `409` — concurrent write conflict after 3 attempts
  - `502` — upstream GitHub API error or invalid `weights.json` content

## Configuration

Settings in `worker/wrangler.toml` (`[vars]`) and Cloudflare secrets:

| Name | Kind | Purpose |
| --- | --- | --- |
| `GITHUB_REPO` | `[vars]` | Target repository (`mkny13/puppy-growth-chart`) |
| `GITHUB_BRANCH` | `[vars]` | Branch the Worker reads and commits to (`main`) |
| `DATA_PATH` | `[vars]` | Path to the weights file (`data/weights.json`) |
| `ALLOWED_ORIGIN` | `[vars]` | Production origin allowed by CORS (`https://mkny13.github.io`) |
| `GITHUB_TOKEN` | Secret | Fine-grained PAT with `Contents: Read and write` on `GITHUB_REPO` |
| `APP_KEY` | Secret | Shared `X-App-Key` header value (also baked into `src/GrowthChart.jsx`) |

## One-time deploy (Owner only)

1. **Cloudflare account.** Free tier is fine. `npm i -g wrangler && wrangler login`.

2. **GitHub PAT.** Generate a fine-grained token at
   https://github.com/settings/personal-access-tokens/new:
   - Resource owner: your account
   - Repository access: **only** `mkny13/puppy-growth-chart`
   - Permissions → Repository → **Contents: Read and write**
   - Expiry: 1 year (set a calendar reminder to rotate)

3. **Pick an `APP_KEY`.** Any random string, e.g. `openssl rand -hex 24`. Keep
   it handy — it goes into both the Worker secret and the frontend bundle.

4. **From this `worker/` directory:**
   ```sh
   wrangler secret put GITHUB_TOKEN   # paste the PAT
   wrangler secret put APP_KEY        # paste the random string
   wrangler deploy
   ```
   Note the deployed URL (e.g. `https://puppy-growth-sync.<sub>.workers.dev`).

5. **Wire the frontend.** Edit `src/GrowthChart.jsx` and set:
   ```js
   const WORKER_URL = 'https://puppy-growth-sync.<sub>.workers.dev';
   const APP_KEY    = '<same random string>';
   ```
   Open and merge a PR to `main`. GitHub Pages rebuilds; sync is live.

## Rotating the PAT (Owner only)

```sh
wrangler secret put GITHUB_TOKEN
```
No frontend change needed.

## Changing the shared app key (Owner only)

```sh
wrangler secret put APP_KEY
```
`wrangler secret put` deploys the new secret immediately. Until you update
`APP_KEY` in `src/GrowthChart.jsx`, merge to `main`, and let GitHub Pages
deploy, the Worker responds `403` (`reason: "key"`). Any browser tabs already
open must be reloaded after the Pages deploy.

## Rollback (Owner only)

From `worker/`, run:

```sh
wrangler rollback
```

This returns the Worker to its previous version. It does **not** undo commits
already made to `data/weights.json` (restore `data/weights.json` from git
history if needed).

## Local dev

Local secrets go in `worker/.dev.vars` (one `NAME=value` per line), which is
gitignored and must **never** be committed. Define these two variables there:

- `GITHUB_TOKEN` (fine-grained PAT)
- `APP_KEY` (must match `APP_KEY` in `src/GrowthChart.jsx`)

**Live-data warning:** with a working token, `wrangler dev` commits to the
branch in `GITHUB_BRANCH`, which defaults to `main`. To test writes safely,
target a scratch branch that already exists on GitHub:

```sh
wrangler dev --var GITHUB_BRANCH:<scratch-branch>
```

Serves at `http://localhost:8787`. Set `WORKER_URL` to that in `src/GrowthChart.jsx`
during local testing, and do **not** commit that local `WORKER_URL` change.
