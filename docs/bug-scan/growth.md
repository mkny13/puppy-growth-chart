# Bug scan: growth logic and weight-entry parsing (#105)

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

No unfixed defects to file.
