# Bug scan: growth logic and weight-entry parsing (#105)

> Historical, point-in-time report: line numbers and counts may have moved since it was written.

Tests: `test/growth.test.js` ("bug scan" blocks). Status: OK / fixed / not fixed.

- `dateToWeek`/`weekToDate` across DST (`src/growth.js:4-5`): OK. The form builds dates at noon, so a 1 h DST shift plus 0.01-week rounding never crosses a day; round-trip verified for 400 consecutive days. (A midnight date could drift, but nothing passes one.)
- `fmtAge`/`fmtAgeShort` at 0, fractions, month/year edges (`:11-35`): OK. Negative weeks: fixed — `Math.round(-3.5)` then `floor(/30)` wrapped to "3 weeks, 6 days"; now clamped to "0 days".
- `makeYS`/`makeXS` with equal bounds (`:55-56`): fixed — division by zero gave NaN/Infinity in SVG paths; zero span now treated as 1.
- `fitDog`/`fitDogs`/`refAdultWeight` with 0 points, 1 point, same-week points, zero weights, single-dog data (`:127-215`): OK; finite results, `lo <= hi`, `[]` → null.
- `computeYDomain` with no data / one weight / zero-width view (`:262`): OK (default 0–72; `|| 2` pad keeps it non-degenerate).
- `interpBand` before first / after last: OK. Empty array: fixed — threw `TypeError` on `arr[0].w`; now returns NaN (filtered by callers' `isFinite`). Not reachable today (`buildBand` never returns empty).
- `lastWith` with no match (`:225`): OK, returns null.
- `snapTooltip` / `layoutRightLabels` with empty input: OK (null / `[]`).
- Entry parsing `src/GrowthChart.jsx:267`: fixed via new `parseWeight` in `src/growth.js`.
  - `"12abc"` saved 12, `"1,5"` saved 1 (parseFloat prefix) → now rejected.
  - `"0.04"` rounded to 0.0 and `> 400` produced a PUT the Worker rejects with 400 (whole save lost) → now rejected in the UI.
  - Empty / 0 / negative: already rejected, still are.
- Date before birth (week < 0) or beyond 520 weeks: fixed — the Worker rejects such a week, so the whole PUT would 400; the Add button is now disabled (`weekAccepted`).

# Bug scan: Add-weight form and browser storage (#129)

Tests: `test/growth.test.js` (`parseEntryForm`, `rollDate`, `parseStoredEntries`, `parseColorPref`).

- Invalid weight dropped silently (`src/GrowthChart.jsx:289`): fixed — `canAdd` only checked `lukeOk || leiaOk`, so a valid weight beside a non-empty invalid weight (e.g. Luke `"500"`, Leia `"30"`) saved only the valid one and cleared both fields. `parseEntryForm` now blocks the whole entry when any non-empty weight is invalid, and invalid non-empty inputs get `aria-invalid` and an error border.
- Stale default date (`src/GrowthChart.jsx:96`): fixed — `dateStr` was initialized once on mount, so tabs left open past midnight saved weigh-ins on the previous day. `rollDate` now advances an untouched default date on window `focus` and `visibilitychange` to `visible` while preserving user-picked dates.
- Future dates accepted (`src/GrowthChart.jsx:294`): fixed — `weekAccepted` allowed up to 520 weeks, so a mistyped future year was accepted and distorted the fit. `parseEntryForm` (and `max={today}` on the date input) now refuse dates after local `today`.
- Malformed stored rows (`src/GrowthChart.jsx:90`): fixed — any non-empty array in `puppy-weights:v2` (e.g. `[null]`) was trusted and crashed `fitDogs`. `parseStoredEntries` now validates each row against `weekAccepted` and `(0, 400]` weights, falling back to `SEED_ACTUAL` only when nothing usable is stored.
- Unguarded theme storage (`src/GrowthChart.jsx:102,228`): fixed — `puppy-color-pref` read/write had no `try/catch` (crashing when browser storage is blocked) and unknown values left the theme button label blank. Both calls are now wrapped in `try/catch` and `parseColorPref` defaults unknown/missing values to `"auto"`.
- Deleted rows come back (`src/GrowthChart.jsx:90-93`): fixed — a stored `[]` fell through to `SEED_ACTUAL`, restoring seed weights after deleting all rows on an offline reload. `parseStoredEntries` now returns `[]` for a stored empty array so `SEED_ACTUAL` is used only when `parseStoredEntries` returns `null`.

No unfixed defects to file.
