# Token Economy / Quota & Performance Hygiene

> Historical, point-in-time report: line numbers and counts may have moved since it was written.

Audit of the four named areas for this repo (puppy-growth-chart, issue #110).
Result: two areas needed code changes, two were found to already be at the
minimum and were deliberately left alone.

## 1. Run duration / CI quota — changed

**Finding.** The Worker commits `data/weights.json` straight to `main` on
every weight save (`Update weights.json (N entries)`). Each commit triggers
`.github/workflows/deploy.yml`: CI (`npm ci`, `npm audit`, lint, tests,
build) followed by a second build and a GitHub Pages deploy. The built site
never bundles `data/weights.json` — the app reads weights through the Worker
at runtime, and neither `src/` nor `vite.config.js` references the file — so
these deploys burn Actions minutes to produce an identical site. With
`concurrency: cancel-in-progress`, a weight save can also cancel a real code
deploy still running.

**Change.** `.github/workflows/deploy.yml` `on.push` now has
`paths-ignore: ['data/weights.json']` alongside `branches: [main]` and
`workflow_dispatch`. GitHub skips the run only when *every* changed file
matches, so code commits still deploy and a manual `workflow_dispatch` still
runs. `ci.yml` is untouched: it runs on PRs, and the Worker never opens PRs.

## 2. Polling overhead — changed

**Finding.** No timers poll, but `src/GrowthChart.jsx` calls `refresh` on
both `window` `focus` and `document` `visibilitychange`, and switching back
to a tab usually fires both, sending two GETs to the Worker — two GitHub
Contents API calls against the token's rate limit.

**Change.** `src/sync.js` exports `makeCoalescedRefresh(fn, { minIntervalMs,
now })`: while a call is in flight, later calls return that call's promise;
a call starting within `minIntervalMs` (default 2000 ms) of the last start
is skipped; a rejected `fn` never leaves the wrapper stuck (in-flight state
clears on settle). `refreshFromRemote` is unchanged. In
`src/GrowthChart.jsx`, the focus/visibility effect creates the coalesced
wrapper inside the effect and both listeners call it; the duplicate request
is dropped, behaviour otherwise unchanged. The 500 ms save debounce is kept:
it already batches keystrokes.

## 3. Prompt context bloat — nothing to fix

**Finding.** There are no `recipes/` in this repo. `AGENTS.md` is about 3.8
KB and `CLAUDE.md` is a one-line pointer to it.

**Change.** None.

## 4. DB query efficiency — nothing to fix

**Finding.** There is no database. The Worker makes one GitHub GET per read;
on a write it makes a GET (needed for the `sha`) plus a PUT, retrying only
on 409/422 up to `MAX_RETRIES`. That is already the minimum.

**Change.** None. Out of scope per the issue: changing the Worker's GitHub
API call pattern or adding Worker caching both require a Worker redeploy
(owner-only via `wrangler deploy`) and the saving is negligible. The
commit-per-save storage model and the 500 ms save debounce are also out of
scope.

## Verification

- `test/sync.test.js`: four new cases — back-to-back calls run `fn` once;
  an in-flight call shares its promise; a call after `minIntervalMs` (injected
  `now`) runs again; a rejected `fn` does not leave the wrapper stuck.
- `test/toolchain.test.js`: parses `deploy.yml` as plain text (no new
  dependency) and asserts `on.push` has `paths-ignore` containing
  `data/weights.json`, still has `branches: [main]`, and keeps
  `workflow_dispatch`.
- `npm run verify` (eslint + vitest + vite build) passes on a clean checkout and
  in CI (including all 13 tests in `test/security.test.js`); the
  `test/security.test.js` (b) failure observed in the Mahler worktree is a
  worktree-specific artifact (`.agents/skills/lesson-cancellation-delegation/SKILL.md`
  is tracked in git but absent on disk), not a pre-existing baseline failure.

## Data

`data/weights.json` is untouched. No new dependencies were added.