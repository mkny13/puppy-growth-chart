# Bug scan: chart range and tooltip (#130)

> Historical, point-in-time report: line numbers and counts may have moved since it was written.

Tests: `test/growth.test.js` ("bug scan" blocks). Status: OK / fixed / not fixed. Line numbers are as of d286c70.

- Weights after week 52 (`src/growth.js:47`, `src/GrowthChart.jsx:669`): fixed — the chart stopped at `X_ABS_MAX = 52`, so later weights showed in History but had no dot, and the End slider could not reach them. `chartEndWeek` now grows the chart by 13 weeks as needed; band, ticks (`xTicksFor`) and sliders (`viewRange`) follow it.
- Same-week rows in the tooltip (`src/growth.js:352`): fixed — only the first row of a week was read, so the other dog's measured weight showed as a "~" trend estimate. Each dog's value now comes from every row of that week (last one wins).

No unfixed defects to file.
