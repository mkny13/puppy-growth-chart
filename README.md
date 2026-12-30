# Puppy growth chart

A weight tracker for Luke and Leia: weigh-ins plotted against a fitted growth curve with a
projected adult-weight range. Live at <https://mkny13.github.io/puppy-growth-chart/>.

## Prerequisites

- **Git checkout** (`git clone`) — the test suite runs `git ls-files`, so a downloaded zip
  archive will fail.
- **Node.js 22.13+** (in the 22 line; CI runs Node 22).
- **Python 3 (`python3`)** — used by the hook tests.

## How it fits together

- **Frontend** — Vite + React single-page app (`src/`), published to GitHub Pages.
  Growth maths and chart shaping are pure functions in `src/growth.js`; the UI is
  `src/GrowthChart.jsx`, and `src/sync.js` handles Worker requests.
- **Worker** — `worker/` is a small Cloudflare Worker (`puppy-growth-sync`) that proxies
  reads and writes of `data/weights.json` through GitHub's Contents API, so the GitHub token
  never reaches the browser. See [worker/README.md](worker/README.md).
- **Data** — `data/weights.json` is the only persistent data. The Worker commits to it on
  `main` whenever a weight is saved; don't edit it by hand while the app is in use.

## Behaviour

- **Shared weights:** weights are publicly readable and editable by design (anyone using the
  app can add or delete entries). See [SECURITY.md](SECURITY.md).
- **Browser storage:** the app keeps a local copy in `puppy-weights:v2`, unsent edits in
  `puppy-weights:pending:v1` (replayed on top of remote data on the next successful load),
  and the selected theme in `puppy-color-pref`.
- **Turning sync off:** setting `WORKER_URL` or `APP_KEY` to `""` in `src/GrowthChart.jsx`
  disables Worker sync so the app runs purely against local storage.

## Develop

```sh
npm ci
npm run dev                  # http://localhost:5173 — talks to the LIVE Worker
npm run build && npm run preview  # http://localhost:4173/puppy-growth-chart/ — also talks to the LIVE Worker
npm run verify               # eslint + vitest + production build
```

Both `dev` and `preview` use the **live** Worker, so do not add test weights while
previewing. `npm run lint`, `npm test` and `npm run build` run the three `verify` steps
separately; tests need no network or secrets. CI (`.github/workflows/ci.yml`) runs
`npm run verify` plus a networked `npm audit --audit-level=high`.

## Deploy

Merging to `main` deploys. `.github/workflows/ci.yml` (`npm audit --audit-level=high`, lint,
tests, build) must pass first; `deploy.yml` then publishes `dist/` to GitHub Pages. Commits
that only change `data/weights.json` do not trigger a CI or Pages deploy.

A weekly scheduled workflow (`.github/workflows/upstream-contract.yml`) also checks that the
GitHub Contents API response shape for `data/weights.json` still matches the Worker's
expectations.

Worker deploys are **owner-only**: the Worker is not deployed by CI; after changing `worker/`,
the owner runs `wrangler deploy` from `worker/`.

## Security

Audit baseline, accepted risks and how to report a problem: [SECURITY.md](SECURITY.md).

## Working with agents

Work is tracked in GitHub Issues and handled through Mahler. Agent rules, the verify command,
release/rollback steps and the data inventory are in [AGENTS.md](AGENTS.md) and
[.mahler/project.toml](.mahler/project.toml).
