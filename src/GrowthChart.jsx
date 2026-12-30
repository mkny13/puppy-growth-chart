import { useEffect, useMemo, useRef, useState } from "react";
import {
  makeRemote,
  makeCoalescedRefresh,
  refreshFromRemote,
  loadPendingOps,
  recordPendingOp,
  initialLoad,
  handleSaveEffect,
} from "./sync.js";
import {
  X_ABS_MIN, VW, VH, PL, PT, CW, CH,
  SEED_ACTUAL, weekToDate, fmtDateLocal, fmtShort,
  fmtAge, fmtAgeShort, makeXS, makeYS, toD, bandPath, buildBand,
  lastWith, HALF_GROWN_W, fitDogs, computeYDomain,
  trendLinePath, layoutRightLabels, snapTooltip, parseWeight,
  parseDateToWeek, parseEntryForm, rollDate, msUntilNextMidnight, parseStoredEntries, parseColorPref,
  chartEndWeek, xTicksFor, viewRange,
} from "./growth.js";

// ── SVG accent colors (chart lines/dots – non-text, no contrast req) ─────────
const LUKE = "#6ab0f5";
const LEIA = "#f07090";
const BAND_C = "#8aa8be";

// ── Storage ───────────────────────────────────────────────────────────────────
const STORAGE_KEY = "puppy-weights:v2";
const COLOR_PREF_KEY = "puppy-color-pref";

// ── Remote sync ──────────────────────────────────────────────────────────────
// Live Worker (see worker/README.md). Setting either value to an empty
// string disables sync and falls back to localStorage only.
const WORKER_URL = "https://puppy-growth-sync.mkastellec.workers.dev";
const APP_KEY = "309c7eea0951e17d08bffb0562105934d4d1966f1841da9b";
const SYNC_ENABLED = WORKER_URL !== "" && APP_KEY !== "";

const { fetchData: remoteFetch, putData: remotePut } = makeRemote(WORKER_URL, APP_KEY);

// ── Themes ────────────────────────────────────────────────────────────────────
// All text colors verified ≥ 4.5:1 on their respective surface for AA.
// textVF is used only for large text / non-text UI (3:1 sufficient).
const THEMES = {
  dark: {
    bg: "#13161d",
    surface: "#1a1e26",
    surface2: "#1c2028",
    border: "#2a3040",
    text: "#f0ece4", // 16.9:1 on bg ✓
    textMuted: "#9aaab8", // 6.5:1 on bg ✓
    textFaint: "#7a8a9a", // 5.1:1 on bg ✓
    textVF: "#6a7a8a", // 4.2:1 — large/UI only
    gridLine: "rgba(255,255,255,0.06)",
    axisLine: "rgba(255,255,255,0.15)",
    ttBg: "#0e1117",
    inputBg: "#0e1117",
    lukeTxt: "#6ab0f5", // 8.4:1 at 26px bold ✓
    leiaTxt: "#f07090", // 10:1 at 26px bold ✓
    calLine: "rgba(232,192,96,0.4)",
    sliderTrack: "#2a3040",
    btnActive: "#2a3a4a",
    btnBorder: "#3a4a5a",
    deleteBtn: "#5a6a7a",
    errorBorder: "#e05a5a",
  },
  light: {
    bg: "#f5f2ec",
    surface: "#ffffff",
    surface2: "#eceae4",
    border: "#d0c8bc",
    text: "#1a1e26", // 15.8:1 on bg ✓
    textMuted: "#3a4455", // 8.7:1 on bg ✓
    textFaint: "#5a6475", // 5.3:1 on bg ✓
    textVF: "#7a8490", // 3.4:1 — large/UI only
    gridLine: "rgba(0,0,0,0.07)",
    axisLine: "rgba(0,0,0,0.15)",
    ttBg: "#1a1e26",
    inputBg: "#ffffff",
    lukeTxt: "#1a6ab5", // 5.6:1 on white ✓
    leiaTxt: "#c0305a", // 5.5:1 on white ✓
    calLine: "rgba(160,120,0,0.55)",
    sliderTrack: "#d0c8bc",
    btnActive: "#ddd9d2",
    btnBorder: "#bfb9b0",
    deleteBtn: "#7a8490",
    errorBorder: "#c93b3b",
  },
};

// ── Component ─────────────────────────────────────────────────────────────────
export default function GrowthChart() {
  // ── State ──
  const [actual, setActual] = useState(() => {
    try {
      const stored = parseStoredEntries(localStorage.getItem(STORAGE_KEY));
      if (stored !== null) return stored;
    } catch {}
    return SEED_ACTUAL;
  });
  const [tip, setTip] = useState(null);
  const [today, setToday] = useState(() => fmtDateLocal(new Date()));
  const todayRef = useRef(today);
  const [dateStr, setDateStr] = useState(() => today);
  const [lukeStr, setLukeStr] = useState("");
  const [leiaStr, setLeiaStr] = useState("");
  const [startPick, setStartPick] = useState(X_ABS_MIN);
  const [endPick, setEndPick] = useState(null); // null: End follows the chart end
  const [colorPref, setColorPref] = useState(() => {
    try {
      return parseColorPref(localStorage.getItem(COLOR_PREF_KEY));
    } catch {
      return "auto";
    }
  });
  const [sysDark, setSysDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const svgRef = useRef(null);
  const tipTimerRef = useRef(null);

  // ── Sync state ──
  // null when sync is disabled; otherwise: 'loading…' | 'syncing…' | 'synced' | 'offline'
  const [syncStatus, setSyncStatus] = useState(
    SYNC_ENABLED ? "loading…" : null,
  );
  const lastSyncedRef = useRef(null); // ISO timestamp of last successful sync
  const hasLoadedRef = useRef(!SYNC_ENABLED); // true after a remote GET has succeeded
  const skipNextSaveRef = useRef(false); // skips the next save effect after a remote-driven setActual
  const pendingWriteRef = useRef(false); // a PUT is in flight or scheduled
  const dirtyRef = useRef(false); // local state has unflushed edits
  const saveSeqRef = useRef(0); // monotonic counter of local edits
  const inFlightRef = useRef(null); // serializes PUTs
  const pendingOpsRef = useRef(SYNC_ENABLED ? loadPendingOps() : []); // queued add/delete ops
  const saveTimerRef = useRef(null);
  const actualRef = useRef(actual); // always-current snapshot for async handlers
  const syncState = useMemo(
    () => ({
      lastSyncedRef,
      hasLoadedRef,
      skipNextSaveRef,
      dirtyRef,
      pendingWriteRef,
      saveSeqRef,
      inFlightRef,
      pendingOpsRef,
      setSyncStatus,
    }),
    [],
  );

  // Don't leave the save debounce or tooltip timers running after unmount.
  useEffect(
    () => () => {
      clearTimeout(saveTimerRef.current);
      clearTimeout(tipTimerRef.current);
    },
    [],
  );

  // ── Effects ──
  useEffect(() => {
    actualRef.current = actual;
  }, [actual]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(actual));
    } catch {}

    if (!SYNC_ENABLED) return;
    handleSaveEffect(
      {
        putData: remotePut,
        getEntries: () => actualRef.current,
        scheduleSave: (fn) => {
          clearTimeout(saveTimerRef.current);
          saveTimerRef.current = setTimeout(fn, 500);
        },
      },
      syncState,
    );
  }, [actual, syncState]);

  // Initial remote load — remote wins on hydration, with pending ops replayed on top.
  useEffect(() => {
    if (!SYNC_ENABLED) return;
    let cancelled = false;
    initialLoad(
      {
        fetchData: remoteFetch,
        putData: remotePut,
        applyRemote: (e) => {
          skipNextSaveRef.current = true;
          setActual(e);
        },
        isCancelled: () => cancelled,
      },
      syncState,
    );
    return () => {
      cancelled = true;
    };
  }, [syncState]);

  // Pull on focus/visibility so the other person's edits show up without a manual reload.
  // If we have an unflushed local change, push it first.
  useEffect(() => {
    if (!SYNC_ENABLED) return;
    let cancelled = false;
    const refresh = () =>
      refreshFromRemote(
        {
          fetchData: remoteFetch,
          putData: remotePut,
          getEntries: () => actualRef.current,
          applyRemote: (e) => {
            skipNextSaveRef.current = true;
            setActual(e);
          },
          isCancelled: () => cancelled,
        },
        syncState,
      );
    // Coalesce the focus + visibilitychange pair so a tab switch that fires
    // both sends a single GET to the Worker instead of two.
    const coalescedRefresh = makeCoalescedRefresh(refresh, {
      minIntervalMs: 2000,
    });
    const onVis = () => {
      if (document.visibilityState === "visible") coalescedRefresh();
    };
    window.addEventListener("focus", coalescedRefresh);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", coalescedRefresh);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [syncState]);

  useEffect(() => {
    let timer;
    const syncToday = () => {
      // Re-arm on every call: timers can drift while a machine sleeps.
      clearTimeout(timer);
      timer = setTimeout(syncToday, msUntilNextMidnight(new Date()));
      const nextToday = fmtDateLocal(new Date());
      const prevToday = todayRef.current;
      if (nextToday === prevToday) return;
      todayRef.current = nextToday;
      setToday(nextToday);
      setDateStr((cur) => rollDate(cur, prevToday, nextToday));
    };
    const onVis = () => {
      if (document.visibilityState === "visible") syncToday();
    };
    syncToday();
    window.addEventListener("focus", syncToday);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", syncToday);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(COLOR_PREF_KEY, colorPref);
    } catch {}
  }, [colorPref]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const fn = (e) => setSysDark(e.matches);
    mq.addEventListener("change", fn);
    return () => mq.removeEventListener("change", fn);
  }, []);

  // ── Derived theme ──
  const isDark = colorPref === "auto" ? sysDark : colorPref === "dark";
  const t = THEMES[isDark ? "dark" : "light"];

  // ── Derived chart values ──
  const chartEnd = chartEndWeek(actual);
  const { viewMin, viewMax } = viewRange(startPick, endPick, chartEnd);
  const xS = makeXS(viewMin, viewMax);
  const xTicks = xTicksFor(chartEnd).filter((x) => x >= viewMin && x <= viewMax);

  const lastLuke = lastWith(actual, "luke");
  const lastLeia = lastWith(actual, "leia");

  const dogFits = fitDogs(actual);

  // Per-dog projection band + its final (adult) hi/lo, computed once and shared
  // by the y-domain calc, the chart band render, the right-edge labels, and the
  // legend/summary range text.
  const dogBands = { luke: null, leia: null };
  const dogRange = { luke: null, leia: null };
  for (const dog of ["luke", "leia"]) {
    const fit = dogFits[dog];
    if (!fit) continue;
    dogBands[dog] = buildBand(fit, chartEnd);
    dogRange[dog] = { hi: fit.hi, lo: fit.lo };
  }

  // ── Dynamic Y domain ── driven by whatever's actually visible in the
  // current [viewMin, viewMax] window (see computeYDomain).
  const { domainMin, domainMax } = computeYDomain(
    actual,
    dogFits,
    dogBands,
    viewMin,
    viewMax,
  );
  const yS = makeYS(domainMin, domainMax);
  const yTicks = [];
  for (let t = domainMin; t <= domainMax; t += 5) yTicks.push(t);

  const rightLabels = layoutRightLabels(dogFits, yS, { luke: LUKE, leia: LEIA });

  // ── Form validation ──
  const lukeOk = parseWeight(lukeStr) != null;
  const leiaOk = parseWeight(leiaStr) != null;
  const lukeInvalid = lukeStr.trim() !== "" && !lukeOk;
  const leiaInvalid = leiaStr.trim() !== "" && !leiaOk;
  const parsedEntry = parseEntryForm({ dateStr, lukeStr, leiaStr, today });
  const previewWeek = parsedEntry?.week ?? parseDateToWeek(dateStr, today);
  const canAdd = parsedEntry !== null;

  const handleAdd = () => {
    if (!parsedEntry) return;
    if (SYNC_ENABLED) recordPendingOp({ op: "add", entry: parsedEntry }, syncState);
    setActual((prev) => [...prev, parsedEntry].sort((a, b) => a.week - b.week));
    setLukeStr("");
    setLeiaStr("");
  };

  const handleDelete = (idx) => {
    const entry = actual[idx];
    if (SYNC_ENABLED && entry) recordPendingOp({ op: "delete", entry }, syncState);
    setActual((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleChartPoint = (clientX, clientY) => {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const svgX = (clientX - rect.left) * (VW / rect.width);
    const svgY = (clientY - rect.top) * (VH / rect.height);
    if (svgX < PL || svgX > PL + CW || svgY < PT || svgY > PT + CH) {
      setTip(null);
      return;
    }
    const hoverWeek = viewMin + ((svgX - PL) / CW) * (viewMax - viewMin);
    const snap = snapTooltip(actual, dogFits, hoverWeek, svgX, viewMin, viewMax, xS);
    if (!snap) {
      setTip(null);
      return;
    }
    setTip({ svgX: xS(snap.week), svgY, ...snap });
  };

  const handleChartMove = (e) => handleChartPoint(e.clientX, e.clientY);

  const handleChartTouch = (e) => {
    if (e.touches.length > 0) {
      clearTimeout(tipTimerRef.current);
      handleChartPoint(e.touches[0].clientX, e.touches[0].clientY);
    }
  };

  const handleTouchEnd = () => {
    clearTimeout(tipTimerRef.current);
    tipTimerRef.current = setTimeout(() => setTip(null), 2500);
  };

  const cycleColor = () =>
    setColorPref((p) =>
      p === "auto" ? "light" : p === "light" ? "dark" : "auto",
    );
  const colorLabel = { auto: "⚙ Auto", light: "☀ Light", dark: "☾ Dark" }[
    colorPref
  ];

  // ── Shared style shortcuts ──
  const inp = (extra) => ({
    background: t.inputBg,
    border: `1px solid ${t.border}`,
    borderRadius: 8,
    color: t.text,
    padding: "10px",
    fontSize: 14,
    boxSizing: "border-box",
    outline: "none",
    ...extra,
  });

  const sectionLabel = {
    fontSize: 11,
    color: t.textFaint,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    marginBottom: 10,
  };

  return (
    <div
      style={{
        background: t.bg,
        minHeight: "100vh",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        padding: "20px 12px 40px",
        boxSizing: "border-box",
        fontFamily: "Georgia, 'Times New Roman', serif",
        colorScheme: isDark ? "dark" : "light",
      }}
    >
      {/* ── Header ── */}
      <div style={{ width: "100%", maxWidth: 480, marginBottom: 18 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
          }}
        >
          <div>
            <div
              style={{
                fontSize: 22,
                fontWeight: "normal",
                color: t.text,
                fontStyle: "italic",
                letterSpacing: "0.02em",
                marginBottom: 4,
              }}
            >
              Luke &amp; Leia
            </div>
            <div
              style={{
                fontSize: 12,
                color: t.textFaint,
                letterSpacing: "0.08em",
                textTransform: "uppercase",
              }}
            >
              Growth Chart
            </div>
          </div>
          {/* Theme toggle */}
          <button
            type="button"
            onClick={cycleColor}
            aria-label={`Color scheme: ${colorPref}. Click to change.`}
            style={{
              background: t.surface2,
              color: t.textMuted,
              border: `1px solid ${t.border}`,
              borderRadius: 20,
              padding: "6px 12px",
              fontSize: 12,
              cursor: "pointer",
              letterSpacing: "0.04em",
              marginTop: 2,
            }}
          >
            {colorLabel}
          </button>
        </div>

        {/* Stat cards */}
        <div
          style={{ display: "flex", gap: 10, marginTop: 14, marginBottom: 4 }}
        >
          {[
            {
              name: "Luke",
              entry: lastLuke,
              dog: "luke",
              color: LUKE,
              txtColor: t.lukeTxt,
            },
            {
              name: "Leia",
              entry: lastLeia,
              dog: "leia",
              color: LEIA,
              txtColor: t.leiaTxt,
            },
          ].map(({ name, entry, dog, color, txtColor }) => (
            <div
              key={name}
              style={{
                flex: 1,
                background: t.surface,
                borderRadius: 10,
                padding: "12px 14px",
                borderLeft: `3px solid ${color}`,
              }}
            >
              <div
                style={{
                  fontSize: 11,
                  color: t.textFaint,
                  letterSpacing: "0.08em",
                  textTransform: "uppercase",
                  marginBottom: 4,
                }}
              >
                {name}
              </div>
              <div
                style={{
                  fontSize: 26,
                  color: txtColor,
                  fontWeight: "bold",
                  letterSpacing: "-0.01em",
                }}
              >
                {entry ? entry[dog] : "—"}
              </div>
              <div style={{ fontSize: 11, color: t.textFaint, marginTop: 2 }}>
                {entry ? `lbs · ${fmtAge(entry.week)}` : "no data yet"}
              </div>
            </div>
          ))}
        </div>
        <div
          style={{
            fontSize: 11,
            color: t.textVF,
            textAlign: "center",
            marginTop: 6,
          }}
        >
          {(() => {
            const lFit = dogFits.luke;
            const eFit = dogFits.leia;
            const latest = actual.length ? actual[actual.length - 1] : null;
            const asOf = latest
              ? `updated through ${fmtShort(weekToDate(latest.week))} (${fmtAgeShort(latest.week)})`
              : null;
            const base =
              lFit && eFit
                ? `Luke ~${Math.round(lFit.A)} lb · Leia ~${Math.round(eFit.A)} lb projected`
                : "Add a weight to see a projection";
            return asOf ? `${base} · ${asOf}` : base;
          })()}
        </div>
      </div>

      {/* ── Chart ── */}
      <div
        style={{
          width: "100%",
          maxWidth: 480,
          background: t.surface,
          borderRadius: 12,
          padding: "14px 8px 10px",
          boxSizing: "border-box",
        }}
      >
        <svg
          ref={svgRef}
          viewBox={`0 0 ${VW} ${VH}`}
          style={{
            width: "100%",
            height: "auto",
            display: "block",
            overflow: "hidden",
          }}
          role="img"
          aria-label="Puppy growth chart showing Luke and Leia weight over time"
        >
          <defs>
            <clipPath id="chart-clip">
              <rect x={PL} y={PT} width={CW} height={CH} />
            </clipPath>
            <filter id="glow">
              <feGaussianBlur stdDeviation="2" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* Grid */}
          {yTicks.map((y) => (
            <line
              key={y}
              x1={PL}
              y1={yS(y)}
              x2={PL + CW}
              y2={yS(y)}
              stroke={t.gridLine}
              strokeWidth={0.8}
            />
          ))}
          {xTicks.map((x) => (
            <line
              key={x}
              x1={xS(x)}
              y1={PT}
              x2={xS(x)}
              y2={PT + CH}
              stroke={t.gridLine}
              strokeWidth={0.8}
            />
          ))}

          {/* Half-grown reference (~4 months) */}
          {viewMin <= HALF_GROWN_W && viewMax >= HALF_GROWN_W && (
            <line
              x1={xS(HALF_GROWN_W)}
              y1={PT}
              x2={xS(HALF_GROWN_W)}
              y2={PT + CH}
              stroke={t.calLine}
              strokeWidth={1}
              strokeDasharray="3 3"
            />
          )}

          {/* Per-dog projection bands (clipped) */}
          {[
            { dog: "luke", color: LUKE },
            { dog: "leia", color: LEIA },
          ].map(({ dog, color }) => {
            const fit = dogFits[dog];
            const band = dogBands[dog];
            if (!fit || !band) return null;
            return (
              <g key={dog} clipPath="url(#chart-clip)">
                <path
                  d={bandPath(band.low, band.high, xS, yS)}
                  fill={color}
                  fillOpacity={0.07}
                />
                <path
                  d={toD(band.high, xS, yS)}
                  fill="none"
                  stroke={color}
                  strokeWidth={0.7}
                  strokeDasharray="4 3"
                  strokeOpacity={0.25}
                />
                <path
                  d={toD(band.low, xS, yS)}
                  fill="none"
                  stroke={color}
                  strokeWidth={0.7}
                  strokeDasharray="4 3"
                  strokeOpacity={0.25}
                />
              </g>
            );
          })}

          {/* Right-edge labels: band hi, ~asymptote, band lo per dog */}
          {rightLabels.map((lbl, i) =>
            lbl.y >= PT - 2 && lbl.y <= PT + CH + 4 ? (
              <text
                key={i}
                x={PL + CW + 3}
                y={lbl.y + 3}
                fill={lbl.color}
                fontSize={7.5}
                opacity={lbl.opacity}
              >
                {lbl.text}
              </text>
            ) : null,
          )}

          {/* Trend lines (clipped, behind actual) */}
          <g clipPath="url(#chart-clip)">
            {[
              { dog: "leia", color: LEIA },
              { dog: "luke", color: LUKE },
            ].map(({ dog, color }) => {
              const d = trendLinePath(dogFits[dog], viewMin, viewMax, xS, yS);
              return d ? (
                <path
                  key={dog}
                  d={d}
                  fill="none"
                  stroke={color}
                  strokeWidth={1.2}
                  strokeDasharray="5 3"
                  strokeOpacity={0.5}
                />
              ) : null;
            })}
          </g>

          {/* Data points */}
          {actual.map((d, i) => (
            <g key={i} clipPath="url(#chart-clip)">
              {[
                { dog: "luke", color: LUKE },
                { dog: "leia", color: LEIA },
              ].map(({ dog, color }) =>
                d[dog] != null && d.week >= viewMin && d.week <= viewMax ? (
                  <circle
                    key={dog}
                    cx={xS(d.week)}
                    cy={yS(d[dog])}
                    r={6}
                    fill={color}
                    stroke={t.surface}
                    strokeWidth={2}
                  />
                ) : null,
              )}
            </g>
          ))}

          {/* Hover overlay — captures mouse/touch for tooltip */}
          <rect
            x={PL}
            y={PT}
            width={CW}
            height={CH}
            fill="transparent"
            style={{ cursor: "crosshair" }}
            onMouseMove={handleChartMove}
            onMouseLeave={() => setTip(null)}
            onTouchStart={handleChartTouch}
            onTouchMove={handleChartTouch}
            onTouchEnd={handleTouchEnd}
          />

          {/* Tooltip */}
          {tip &&
            (() => {
              const lines = [
                {
                  text: `${fmtShort(weekToDate(tip.week))} · ${fmtAgeShort(tip.week)}`,
                  color: "#8a9ab0",
                },
              ];
              if (tip.luke != null)
                lines.push({
                  text: `Luke  ${tip.lukeIsActual ? "" : "~"}${tip.luke.toFixed(1)} lb`,
                  color: LUKE,
                });
              if (tip.leia != null)
                lines.push({
                  text: `Leia  ${tip.leiaIsActual ? "" : "~"}${tip.leia.toFixed(1)} lb`,
                  color: LEIA,
                });
              const TT_W = 108,
                LINE_H = 13,
                PAD = 6;
              const TT_H = PAD * 2 + lines.length * LINE_H;
              let tx = tip.svgX + 10;
              if (tx + TT_W > PL + CW) tx = tip.svgX - TT_W - 10;
              let ty = tip.svgY - TT_H - 10;
              if (ty < PT) ty = tip.svgY + 14;
              return (
                <g style={{ pointerEvents: "none" }}>
                  <line
                    x1={tip.svgX}
                    y1={PT}
                    x2={tip.svgX}
                    y2={PT + CH}
                    stroke={t.axisLine}
                    strokeWidth={1}
                    strokeDasharray="3 3"
                  />
                  <rect
                    x={tx}
                    y={ty}
                    width={TT_W}
                    height={TT_H}
                    rx={4}
                    fill={t.ttBg}
                    opacity={0.93}
                  />
                  {lines.map((l, i) => (
                    <text
                      key={i}
                      x={tx + PAD}
                      y={ty + PAD + (i + 0.82) * LINE_H}
                      fill={l.color}
                      fontSize={10}
                      fontFamily="Georgia,serif"
                    >
                      {l.text}
                    </text>
                  ))}
                </g>
              );
            })()}

          {/* Axes */}
          <line
            x1={PL}
            y1={PT}
            x2={PL}
            y2={PT + CH}
            stroke={t.axisLine}
            strokeWidth={1}
          />
          <line
            x1={PL}
            y1={PT + CH}
            x2={PL + CW}
            y2={PT + CH}
            stroke={t.axisLine}
            strokeWidth={1}
          />

          {/* Y labels */}
          {yTicks.map((y) => (
            <text
              key={y}
              x={PL - 4}
              y={yS(y) + 4}
              fill={t.textFaint}
              fontSize={9}
              textAnchor="end"
            >
              {y}
            </text>
          ))}

          {/* X labels (every other visible tick) */}
          {xTicks
            .filter((_, i) => i % 2 === 0)
            .map((x) => (
              <text
                key={x}
                x={xS(x)}
                y={PT + CH + 14}
                fill={t.textFaint}
                fontSize={9}
                textAnchor="middle"
              >
                {x}w
              </text>
            ))}

          {/* Axis titles */}
          <text
            x={PL + CW / 2}
            y={VH - 2}
            fill={t.textVF}
            fontSize={9}
            textAnchor="middle"
          >
            Age (weeks)
          </text>
          <text
            transform={`rotate(-90,9,${PT + CH / 2})`}
            x={9}
            y={PT + CH / 2 + 3}
            fill={t.textVF}
            fontSize={9}
            textAnchor="middle"
          >
            lbs
          </text>
        </svg>

        {/* ── Range slider ── */}
        <div
          style={{
            padding: "4px 8px 6px",
            borderTop: `1px solid ${t.border}`,
            marginTop: 6,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 6,
            }}
          >
            <span
              style={{
                fontSize: 11,
                color: t.textFaint,
                letterSpacing: "0.06em",
                textTransform: "uppercase",
              }}
            >
              View
            </span>
            <span
              style={{
                fontSize: 12,
                color: t.textMuted,
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {fmtShort(weekToDate(viewMin))} – {fmtShort(weekToDate(viewMax))}
              <span style={{ color: t.textVF, marginLeft: 6 }}>
                ({viewMin}–{viewMax}w)
              </span>
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {[
              {
                label: "Start",
                value: viewMin,
                min: X_ABS_MIN,
                max: viewMax - 1,
                onChange: (v) => setStartPick(v),
              },
              {
                label: "End",
                value: viewMax,
                min: viewMin + 1,
                max: chartEnd,
                onChange: (v) => setEndPick(v < chartEnd ? v : null),
              },
            ].map(({ label, value, min, max, onChange }) => (
              <div
                key={label}
                style={{ display: "flex", alignItems: "center", gap: 8 }}
              >
                <span
                  style={{
                    fontSize: 11,
                    color: t.textVF,
                    width: 30,
                    textAlign: "right",
                    letterSpacing: "0.04em",
                  }}
                >
                  {label}
                </span>
                <input
                  type="range"
                  min={min}
                  max={max}
                  value={value}
                  onChange={(e) => onChange(Number(e.target.value))}
                  aria-label={`View ${label.toLowerCase()} week`}
                  style={{ flex: 1, accentColor: BAND_C, cursor: "pointer" }}
                />
                <span
                  style={{
                    fontSize: 11,
                    color: t.textMuted,
                    width: 26,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {value}w
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* ── Legend ── */}
      <div
        style={{
          width: "100%",
          maxWidth: 480,
          display: "flex",
          gap: 8,
          marginTop: 12,
          justifyContent: "center",
          flexWrap: "wrap",
        }}
      >
        {[
          { color: LUKE, label: "Luke", txtColor: t.lukeTxt },
          { color: LEIA, label: "Leia", txtColor: t.leiaTxt },
        ].map(({ color, label, txtColor }) => (
          <div
            key={label}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              background: t.surface,
              borderRadius: 8,
              padding: "7px 12px",
            }}
          >
            <svg
              width="10"
              height="10"
              style={{ display: "block", flexShrink: 0 }}
            >
              <circle cx="5" cy="5" r="4" fill={color} />
            </svg>
            <span
              style={{
                color: isDark ? color : txtColor,
                fontSize: 13,
                fontStyle: "italic",
              }}
            >
              {label}
            </span>
          </div>
        ))}
        {[
          { dog: "luke", color: LUKE, label: "Luke" },
          { dog: "leia", color: LEIA, label: "Leia" },
        ].map(({ dog, color, label }) => {
          const fit = dogFits[dog];
          const range = dogRange[dog];
          return (
            <div
              key={dog}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                background: t.surface,
                borderRadius: 8,
                padding: "7px 12px",
              }}
            >
              <div
                style={{
                  width: 18,
                  height: 3,
                  background: color,
                  borderRadius: 2,
                  opacity: 0.4,
                }}
              />
              <span style={{ color: t.textMuted, fontSize: 13 }}>
                {fit && range
                  ? `~${Math.round(fit.A)} lb (${Math.round(range.lo)}–${Math.round(range.hi)})`
                  : `${label} range`}
              </span>
            </div>
          );
        })}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            background: t.surface,
            borderRadius: 8,
            padding: "7px 12px",
          }}
        >
          <svg width="18" height="3" style={{ display: "block" }}>
            <line
              x1="0"
              y1="1.5"
              x2="18"
              y2="1.5"
              stroke={LUKE}
              strokeWidth="1.5"
              strokeDasharray="4 2"
              opacity="0.6"
            />
          </svg>
          <span style={{ color: t.textMuted, fontSize: 13 }}>Best fit</span>
        </div>
      </div>

      {/* ── Add weight form ── */}
      <div
        style={{
          width: "100%",
          maxWidth: 480,
          marginTop: 16,
          background: t.surface,
          borderRadius: 12,
          padding: "14px 14px 16px",
          boxSizing: "border-box",
        }}
      >
        <div style={sectionLabel}>Add weight</div>
        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            marginBottom: 10,
          }}
        >
          <input
            type="date"
            max={today}
            value={dateStr}
            onChange={(e) => setDateStr(e.target.value)}
            aria-label="Measurement date"
            style={inp({
              flex: "1 1 140px",
              minWidth: 0,
              colorScheme: isDark ? "dark" : "light",
            })}
          />
          <input
            type="text"
            inputMode="decimal"
            placeholder="Luke lb"
            value={lukeStr}
            onChange={(e) => setLukeStr(e.target.value)}
            aria-label="Luke weight in pounds"
            aria-invalid={lukeInvalid || undefined}
            style={inp({
              flex: "1 1 88px",
              minWidth: 0,
              color: lukeOk ? t.lukeTxt : t.text,
              borderColor: lukeInvalid
                ? t.errorBorder
                : lukeOk
                  ? LUKE + "66"
                  : t.border,
            })}
          />
          <input
            type="text"
            inputMode="decimal"
            placeholder="Leia lb"
            value={leiaStr}
            onChange={(e) => setLeiaStr(e.target.value)}
            aria-label="Leia weight in pounds"
            aria-invalid={leiaInvalid || undefined}
            style={inp({
              flex: "1 1 88px",
              minWidth: 0,
              color: leiaOk ? t.leiaTxt : t.text,
              borderColor: leiaInvalid
                ? t.errorBorder
                : leiaOk
                  ? LEIA + "66"
                  : t.border,
            })}
          />
        </div>
        <button
          type="button"
          onClick={handleAdd}
          disabled={!canAdd}
          style={{
            width: "100%",
            background: canAdd ? t.btnActive : t.surface2,
            color: canAdd ? t.text : t.textVF,
            border: `1px solid ${canAdd ? t.btnBorder : t.border}`,
            borderRadius: 8,
            padding: "11px",
            fontSize: 14,
            cursor: canAdd ? "pointer" : "not-allowed",
            letterSpacing: "0.04em",
          }}
        >
          {previewWeek != null ? `Add — ${fmtAge(previewWeek)}` : "Add"}
        </button>
      </div>

      {/* ── History ── */}
      {actual.length > 0 && (
        <div
          style={{
            width: "100%",
            maxWidth: 480,
            marginTop: 12,
            background: t.surface,
            borderRadius: 12,
            padding: "14px",
            boxSizing: "border-box",
          }}
        >
          <div
            style={{
              ...sectionLabel,
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span>History</span>
            <span style={{ color: t.textVF }}>
              {syncStatus
                ? `${syncStatus} · ${actual.length} entries`
                : `${actual.length} entries`}
            </span>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {actual
              .map((d, i) => ({ d, i }))
              .slice()
              .reverse()
              .map(({ d, i }) => (
                <div
                  key={i}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    background: t.surface2,
                    borderRadius: 8,
                    padding: "8px 10px",
                    fontSize: 13,
                  }}
                >
                  <span
                    style={{ color: t.textMuted, minWidth: 50, fontSize: 12 }}
                  >
                    {fmtShort(weekToDate(d.week))}
                  </span>
                  <span
                    style={{
                      color: t.textVF,
                      minWidth: 52,
                      fontSize: 11,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {fmtAgeShort(d.week)}
                  </span>
                  <span
                    style={{
                      flex: 1,
                      display: "flex",
                      gap: 10,
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <span
                      style={{
                        color: d.luke != null ? t.lukeTxt : t.textVF,
                        minWidth: 46,
                      }}
                    >
                      {d.luke != null ? `${d.luke} lb` : "—"}
                    </span>
                    <span
                      style={{
                        color: d.leia != null ? t.leiaTxt : t.textVF,
                        minWidth: 46,
                      }}
                    >
                      {d.leia != null ? `${d.leia} lb` : "—"}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => handleDelete(i)}
                    aria-label={`Delete entry for ${fmtShort(weekToDate(d.week))}`}
                    style={{
                      background: "transparent",
                      color: t.deleteBtn,
                      border: "none",
                      cursor: "pointer",
                      fontSize: 18,
                      lineHeight: 1,
                      padding: "0 4px",
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
          </div>
        </div>
      )}

      <div
        style={{
          marginTop: 16,
          color: t.textVF,
          fontSize: 11,
          textAlign: "center",
          lineHeight: 1.7,
          maxWidth: 400,
        }}
      >
        Rat Terrier × Border Collie × Catahoula (best guess) · tap points for
        details
      </div>
    </div>
  );
}
