# Bug Scan: Cloudflare Worker (`worker/src/index.js`)

> Historical, point-in-time report: line numbers and counts may have moved since it was written.

## Suspects Probed

- `validateBody`: `entries: []` — **OK** (accepted with 200; allows empty/cleared weight lists).
- `validateBody`: `week` exactly `0` and `520` — **OK** (inclusive bounds accepted; `520.0001` and `-1` rejected with 400).
- `validateBody`: weight (`luke`/`leia`) exactly `400` and `400.0001` — **OK** (`400` accepted, `400.0001` rejected with 400).
- `validateBody`: `luke: 0` — **OK** (`w <= 0` rejected with 400).
- `validateBody`: `luke: null` — **OK** (`w == null` accepted and stripped by `sanitizeEntries`).
- `validateBody`: string numbers (`"12"`) — **OK** (`typeof !== 'number'` rejected with 400 for `week`, `luke`, `leia`).
- `validateBody`: `NaN` / `Infinity` — **OK** (cannot be carried in JSON; direct JS calls reject via `!Number.isFinite`).
- `validateBody`: duplicate weeks — **OK** (accepted; consistent with `data/weights.json` where same-week entries are allowed).
- `validateBody`: array body (`[]` or `[{ week: 1 }]`) — **fixed** (HTTP JSON returned 400 `'entries must be an array'`, but direct `validateBody([])` also returned `'entries must be an array'` instead of `'body must be an object'`).
- `fetchData`: GitHub 200 with non-JSON file / non-JSON response — **OK** (maps both invalid JSON in `meta.content` and non-JSON 200 response bodies to 502 `{ error: 'upstream' }`).
- `fetchData`: GitHub 200 with `content` missing or empty (e.g. >1 MB file) — **fixed** (previously threw `TypeError` inside `decodeContent` when `content` was missing; now explicitly throws `'weights.json content missing or empty'` and maps to 502 `{ error: 'upstream' }`).
- `fetchData` / `handleGet`: GitHub 200 with valid JSON that is not `{ entries: [...] }` (e.g. `[]`, `{}`, `"hello"`, `null`) — **fixed** (`null` fell back to `{ version: 1, updated: null, entries: [] }`, but truthy non-shape values like `[]` or `{}` were returned verbatim with 200).
- `decodeContent` / `encodeContent`: round-trip of non-ASCII text — **OK** (UTF-8 `TextEncoder`/`TextDecoder` + base64 handles 2-byte, 3-byte, and 4-byte emoji sequences such as `'é☃🐶日本語'`).
- `handlePut` retry: `409` then `200` — **OK** (refreshes `sha` and succeeds on retry).
- `handlePut` retry: `422` three times — **OK** (returns 409 `{ error: 'conflict', ... }`).
- `handlePut` retry: `GET` failing mid-retry — **OK** (throws from `fetchData`, mapped to 502 `{ error: 'upstream' }`).
- `isAllowedOrigin`: `http://localhost:` prefix tricks (e.g. `http://localhost:80@evil.example`) — **fixed** (a real browser `Origin` header never contains userinfo or non-numeric ports per the HTML Origin serialization spec, so `startsWith` was safe against compliant browsers, but non-browser clients could still elicit `Access-Control-Allow-Origin` reflection on `OPTIONS` or reach `checkAuth`/`fetchData`).
- Unknown method (e.g. `DELETE`) → 405 with CORS headers — **OK** (returns 405 `{ error: 'method not allowed' }` with `Access-Control-Allow-Origin` and `Access-Control-Allow-Methods`).

## Defects Fixed

1. **Non-`{ entries: [...] }` JSON returned verbatim by `handleGet`**
   - **Location:** `worker/src/index.js:150-154`
   - **Repro:** GitHub returns 200 with `content` decoding to `[]` or `{}` or `"hello"`. `GET /api/data` returned `[]` (200) instead of `{ version: 1, updated: null, entries: [] }`.
   - **Fix:** Normalize `data` in `handleGet` so any value that is not a non-null, non-array object with an `Array.isArray(data.entries)` property falls back to `{ version: 1, updated: null, entries: [] }`.

2. **`isAllowedOrigin` matched arbitrary suffixes after `http://localhost:` / `http://127.0.0.1:`**
   - **Location:** `worker/src/index.js:28-32`
   - **Repro:** Request with `Origin: http://localhost:80@evil.example` (or `http://localhost:evil`) passed `isAllowedOrigin` and received CORS headers / passed the origin check.
   - **Fix:** Replaced `startsWith('http://localhost:') || startsWith('http://127.0.0.1:')` with `/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(origin)`.

3. **Array body in `validateBody` & missing `meta.content` guard in `fetchData`**
   - **Location:** `worker/src/index.js:71-72` and `worker/src/index.js:117-118`
   - **Repro:** `validateBody([])` returned `'entries must be an array'` instead of `'body must be an object'`; `fetchData` with `meta.content === undefined` threw `TypeError: Cannot read properties of undefined (reading 'replace')` in `decodeContent`.
   - **Fix:** Added `Array.isArray(body)` check in `validateBody` and `typeof meta?.content !== 'string' || !meta.content` check in `fetchData`.
