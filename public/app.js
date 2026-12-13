const state = {
  walletAddress: null,
  walletProvider: null,
  lastClmm: null,
  lastBacktest: null,
  lastBasis: null,
  lastExec: null,
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtUsd(val, decimals = 2) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3 && decimals === 0) return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
  return `${sign}$${abs.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}`;
}

function fmtPrice(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  if (n >= 1000) return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 1) return `$${n.toFixed(4)}`;
  if (n >= 0.01) return `$${n.toFixed(6)}`;
  if (n > 0) return `$${n.toPrecision(4)}`;
  return "$0";
}

function fmtPct(val, signed = false) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  const sign = signed && n > 0 ? "+" : "";
  return `${sign}${n.toFixed(2)}%`;
}

function fmtBps(val, signed = false) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  const sign = signed && n > 0 ? "+" : "";
  return `${sign}${n.toFixed(1)} bps`;
}

function setStatus(id, msg, isError = false) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("is-error", isError);
}

function renderKpis(containerId, items) {
  const el = document.getElementById(containerId);
  el.innerHTML = items
    .map(
      (it) => `
    <div class="kpi-cell">
      <div class="kpi-cell__label">${esc(it.label)}</div>
      <div class="kpi-cell__val ${it.tone === "pos" ? "is-pos" : it.tone === "neg" ? "is-neg" : ""}">${esc(it.value)}</div>
      <div class="kpi-cell__sub">${esc(it.sub || "")}</div>
    </div>`
    )
    .join("");
}

function renderFlags(containerId, flags) {
  const el = document.getElementById(containerId);
  if (!flags || flags.length === 0) {
    el.innerHTML = `<div class="flag-row"><span class="flag-sev flag-sev--PASS">PASS</span><div><div class="flag-title">No risk flags triggered</div></div></div>`;
    return;
  }
  el.innerHTML = flags
    .map(
      (f) => `
    <div class="flag-row">
      <span class="flag-sev flag-sev--${esc(f.severity)}">${esc(f.severity)}</span>
      <div>
        <div class="flag-title">${esc(f.title)}</div>
        <div class="flag-detail">${esc(f.detail)}</div>
      </div>
    </div>`
    )
    .join("");
}

function renderCitations(containerId, citations) {
  const el = document.getElementById(containerId);
  el.innerHTML = (citations || [])
    .map((c) => `<span>[${esc(c.id)}] ${esc(c.source)}: ${esc(c.endpoint)}</span>`)
    .join("");
}

function renderLineChartSvg(containerId, config) {
  const { points, series, xLabelFn, yLabelFn, vMarkers = [] } = config;
  const el = document.getElementById(containerId);
  if (!points || points.length < 2) {
    el.innerHTML = `<p class="meta-label">Insufficient series points to plot.</p>`;
    return;
  }
  const W = 980;
  const H = 260;
  const padL = 74;
  const padR = 52;
  const padT = 18;
  const padB = 34;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const xs = points.map((p) => p.x);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const allYs = [];
  for (const s of series) {
    for (const p of points) {
      const v = p[s.key];
      if (Number.isFinite(v)) allYs.push(v);
    }
  }
  let minY = Math.min(...allYs);
  let maxY = Math.max(...allYs);
  if (maxY - minY < 1e-6) {
    minY -= 1;
    maxY += 1;
  }
  const padY = (maxY - minY) * 0.08;
  minY -= padY;
  maxY += padY;

  const sx = (x) => padL + ((x - minX) / Math.max(maxX - minX, 1e-9)) * innerW;
  const sy = (y) => padT + innerH - ((y - minY) / Math.max(maxY - minY, 1e-9)) * innerH;

  const gridLines = [];
  for (let i = 0; i <= 4; i++) {
    const val = minY + ((maxY - minY) * i) / 4;
    const y = sy(val);
    gridLines.push(
      `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="oklch(73% 0.013 240)" stroke-width="1" />`,
      `<text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-family="IBM Plex Mono, monospace" font-size="11" fill="oklch(38% 0.016 245)">${esc(yLabelFn(val))}</text>`
    );
  }

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const idx = Math.min(points.length - 1, Math.round(f * (points.length - 1)));
    const p = points[idx];
    const x = sx(p.x);
    return `<text x="${x.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-family="IBM Plex Mono, monospace" font-size="11" fill="oklch(38% 0.016 245)">${esc(xLabelFn(p.x))}</text>`;
  });

  const markerEls = vMarkers
    .filter((m) => m.x >= minX && m.x <= maxX)
    .map((m) => {
      const x = sx(m.x);
      return `
        <line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${H - padB}" stroke="${m.color}" stroke-width="1" stroke-dasharray="3 3" />
        <text x="${(x + 4).toFixed(1)}" y="${padT + 12}" font-family="IBM Plex Mono, monospace" font-size="10" fill="${m.color}">${esc(m.label)}</text>`;
    });

  const pathEls = series.map((s) => {
    const d = points
      .map((p, idx) => `${idx === 0 ? "M" : "L"}${sx(p.x).toFixed(1)},${sy(p[s.key]).toFixed(1)}`)
      .join(" ");
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} />`;
  });

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Quantitative performance chart">
      ${gridLines.join("")}
      <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="oklch(32% 0.018 240)" stroke-width="1.5" />
      ${markerEls.join("")}
      ${pathEls.join("")}
      ${xTicks.join("")}
    </svg>`;
}

function renderBarChartSvg(containerId, rows) {
  const el = document.getElementById(containerId);
  if (!rows || rows.length === 0) {
    el.innerHTML = `<p class="meta-label">No venues returned.</p>`;
    return;
  }
  const top = rows.slice(0, 10);
  const W = 980;
  const rowH = 26;
  const padL = 200;
  const padR = 90;
  const padT = 14;
  const padB = 18;
  const H = padT + padB + top.length * rowH;
  const innerW = W - padL - padR;

  const maxAbs = Math.max(5, ...top.map((r) => Math.abs(r.annualizedFundingPct)));
  const zeroX = padL + innerW / 2;

  const bars = top
    .map((r, i) => {
      const y = padT + i * rowH;
      const w = (Math.abs(r.annualizedFundingPct) / maxAbs) * (innerW / 2 - 8);
      const x = r.annualizedFundingPct >= 0 ? zeroX : zeroX - w;
      const color = r.annualizedFundingPct >= 0 ? "oklch(40% 0.110 155)" : "oklch(45% 0.180 350)";
      const label = `${r.market} (${r.indexId})`.slice(0, 26);
      const valText = `${r.annualizedFundingPct >= 0 ? "+" : ""}${r.annualizedFundingPct.toFixed(2)}%`;
      return `
        <text x="${padL - 10}" y="${y + 16}" text-anchor="end" font-family="Newsreader, serif" font-size="12" fill="oklch(24% 0.018 245)">${esc(label)}</text>
        <rect x="${x.toFixed(1)}" y="${y + 5}" width="${Math.max(2, w).toFixed(1)}" height="14" fill="${color}" />
        <text x="${(W - padR + 8).toFixed(1)}" y="${y + 16}" font-family="IBM Plex Mono, monospace" font-size="11" fill="oklch(16% 0.020 245)">${esc(valText)}</text>`;
    })
    .join("");

  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Annualized funding rate by venue">
      <line x1="${zeroX.toFixed(1)}" y1="${padT}" x2="${zeroX.toFixed(1)}" y2="${H - padB}" stroke="oklch(32% 0.018 240)" stroke-width="1.5" />
      ${bars}
    </svg>`;
}

/* --- MODULE 1: CLMM LP PLANNER --- */
async function loadClmm() {
  const pool = document.getElementById("clmmPool").value.trim();
  const capital = document.getElementById("clmmCapital").value;
  const lowerPct = document.getElementById("clmmLower").value;
  const upperPct = document.getElementById("clmmUpper").value;
  const horizonDays = document.getElementById("clmmDays").value;
  const activeShare = document.getElementById("clmmActiveShare").value;

  setStatus("clmmStatus", "Querying live CoinGecko OHLCV, peer pools, and Solana Mainnet RPC...");
  try {
    const qs = new URLSearchParams({ pool, capital, lowerPct, upperPct, horizonDays, activeShare });
    const res = await fetch(`/api/clmm?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    state.lastClmm = data;

    document.getElementById("clmmHash").textContent = data.reportHash.slice(0, 16);
    document.getElementById("clmmAttestBtn").disabled = false;
    const barUnit = data.input.horizonDays > 10 ? "daily" : "hourly";
    setStatus("clmmStatus", `${data.pool.name} on ${data.onchain.dexProgramLabel} · ${data.historicalReplay.barsAnalyzed} ${barUnit} CoinGecko bars (${data.historicalReplay.actualReplayDays.toFixed(1)}d) analyzed.`);

    const h = data.historicalReplay;
    const p = data.position;
    renderKpis("clmmKpis", [
      {
        label: "Spot / Range Bounds",
        value: fmtPrice(p.spotPriceUsd),
        sub: `[${fmtPrice(p.lowerPriceUsd)}, ${fmtPrice(p.upperPriceUsd)}]`,
      },
      {
        label: "Capital Efficiency",
        value: `${p.capitalEfficiencyMultiplier.toFixed(2)}x`,
        sub: `${p.initialBaseSharePct.toFixed(1)}% ${data.pool.baseSymbol} / ${p.initialQuoteSharePct.toFixed(1)}% Quote`,
      },
      {
        label: "Empirical Time in Range",
        value: fmtPct(h.timeInRangePct),
        sub: `${h.inRangeBars}/${h.barsAnalyzed} bars · Ann. Vol ${h.annualizedVolatilityPct.toFixed(1)}%`,
        tone: h.timeInRangePct >= 65 ? "pos" : "neg",
      },
      {
        label: `Est. ${h.actualReplayDays.toFixed(1)}d Fee vs. Realized IL`,
        value: fmtUsd(h.estFeeIncomeUsd),
        sub: `Realized IL: ${fmtUsd(h.realizedIlUsd)} (${fmtPct(h.realizedIlPct)})`,
        tone: "pos",
      },
      {
        label: "Net PnL vs. HODL",
        value: fmtUsd(h.netPnlVsHodlUsd),
        sub: h.breakevenDailyTurnover !== null ? `Breakeven Vol/TVL: ${h.breakevenDailyTurnover.toFixed(2)}x/d` : "Zero realized IL",
        tone: h.netPnlVsHodlUsd >= 0 ? "pos" : "neg",
      },
    ]);

    renderLineChartSvg("clmmChart", {
      points: data.payoffCurve.map((pt) => ({
        x: pt.price,
        netFees: pt.netWithEstFeesUsd,
        lpExFees: pt.lpValueUsd,
        hodl: pt.hodlValueUsd,
      })),
      series: [
        { key: "hodl", color: "oklch(45% 0.016 245)", width: 1.5, dash: "5 4" },
        { key: "lpExFees", color: "oklch(16% 0.020 245)", width: 1.8 },
        { key: "netFees", color: "oklch(45% 0.180 350)", width: 2.4 },
      ],
      xLabelFn: (x) => fmtPrice(x),
      yLabelFn: (y) => fmtUsd(y, 0),
      vMarkers: [
        { x: p.lowerPriceUsd, label: "P_min", color: "oklch(38% 0.016 245)" },
        { x: p.spotPriceUsd, label: "Spot", color: "oklch(45% 0.180 350)" },
        { x: p.upperPriceUsd, label: "P_max", color: "oklch(38% 0.016 245)" },
      ],
    });

    renderFlags("clmmFlags", data.riskFlags);

    document.getElementById("clmmPeersBody").innerHTML = data.multiDexComparison
      .map(
        (r) => `
      <tr class="${r.spoofedTvlFlag ? "is-flagged" : ""}">
        <td>${esc(r.name)}<div class="meta-label">${esc(r.poolAddress.slice(0, 8))}...${esc(r.poolAddress.slice(-4))}</div></td>
        <td>${esc(r.dexId)}</td>
        <td class="num">${fmtUsd(r.reserveUsd, 0)}</td>
        <td class="num">${fmtUsd(r.volume24hUsd, 0)}</td>
        <td class="num">${r.dailyTurnover.toFixed(2)}x</td>
        <td class="num">${r.feeBps.toFixed(1)}</td>
        <td class="num">${r.spoofedTvlFlag ? "Excluded" : fmtUsd(r.estHorizonFeeUsd)}</td>
        <td>${r.spoofedTvlFlag ? `<span class="neg">Spoofed TVL</span>` : "Verified depth"}</td>
      </tr>`
      )
      .join("");

    document.getElementById("clmmAssumptions").innerHTML = data.assumptions.map((a) => `<li>${esc(a)}</li>`).join("");
    renderCitations("clmmCitations", data.citations);
    document.getElementById("clmmResults").hidden = false;
  } catch (err) {
    setStatus("clmmStatus", `Error: ${err.message}`, true);
  }
}

/* --- MODULE 2: BACKTESTER --- */
async function loadBacktest() {
  const qs = new URLSearchParams({
    pool: document.getElementById("btPool").value.trim(),
    strategy: document.getElementById("btStrategy").value,
    timeframe: document.getElementById("btTimeframe").value,
    capital: document.getElementById("btCapital").value,
    slippageBps: document.getElementById("btSlippage").value,
    stopLossPct: document.getElementById("btStop").value,
    fast: document.getElementById("btFast").value,
    slow: document.getElementById("btSlow").value,
  });
  setStatus("btStatus", "Running zero-lookahead CoinGecko OHLCV simulation with pool-depth slippage...");
  try {
    const res = await fetch(`/api/backtest?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    state.lastBacktest = data;

    document.getElementById("btHash").textContent = data.reportHash.slice(0, 16);
    document.getElementById("btAttestBtn").disabled = false;
    setStatus("btStatus", `${data.pool.name} (${data.input.strategy}, ${data.metrics.barsAnalyzed} ${data.input.timeframe} bars) simulated.`);

    const m = data.metrics;
    renderKpis("btKpis", [
      {
        label: "Net Strategy Return",
        value: fmtPct(m.netReturnPct, true),
        sub: `Gross before friction: ${fmtPct(m.grossReturnPct, true)}`,
        tone: m.netReturnPct >= 0 ? "pos" : "neg",
      },
      {
        label: "Buy & Hold Return",
        value: fmtPct(m.buyHoldReturnPct, true),
        sub: `Excess vs. B&H: ${fmtPct(m.excessVsBuyHoldPct, true)}`,
      },
      {
        label: "Execution Friction Drag",
        value: fmtPct(-Math.abs(m.frictionDragPct)),
        sub: `Fees ${fmtUsd(m.totalFeesPaidUsd)} + Slippage ${fmtUsd(m.totalSlippagePaidUsd)}`,
        tone: "neg",
      },
      {
        label: "Max Drawdown",
        value: fmtPct(-m.maxDrawdownPct),
        sub: `B&H Max DD: ${fmtPct(-m.buyHoldMaxDrawdownPct)}`,
      },
      {
        label: "Trades / Win Rate",
        value: `${m.tradesCount} (${m.winRatePct.toFixed(0)}%)`,
        sub: `Sharpe: ${m.sharpeRatio !== null ? m.sharpeRatio.toFixed(2) : "—"} · PF: ${m.profitFactor !== null ? m.profitFactor.toFixed(2) : "—"}`,
      },
    ]);

    renderLineChartSvg("btChart", {
      points: data.equityCurve.map((pt) => ({
        x: pt.timestampSec,
        netEq: pt.strategyEquityUsd,
        grossEq: pt.grossEquityUsd,
        bhEq: pt.buyHoldEquityUsd,
      })),
      series: [
        { key: "bhEq", color: "oklch(45% 0.016 245)", width: 1.5, dash: "5 4" },
        { key: "grossEq", color: "oklch(16% 0.020 245)", width: 1.7 },
        { key: "netEq", color: "oklch(45% 0.180 350)", width: 2.4 },
      ],
      xLabelFn: (ts) => new Date(ts * 1000).toISOString().slice(5, 16).replace("T", " "),
      yLabelFn: (y) => fmtUsd(y, 0),
    });

    const ex = data.executionModel;
    document.getElementById("btFrictionLine").textContent =
      `Execution model: ${data.input.feeBps} bps DEX fee + ${data.input.baseSlippageBps} bps base slippage + ${ex.depthImpactBps.toFixed(1)} bps pool-depth impact (on ${fmtUsd(ex.poolReserveUsd, 0)} reserve) = ${ex.roundTripFrictionBps.toFixed(1)} bps round-trip friction. ${ex.antiLookaheadRule}`;
    renderFlags("btFlags", data.riskFlags);

    document.getElementById("btTradesBody").innerHTML =
      data.trades.length === 0
        ? `<tr><td colspan="8" class="meta-label">No completed signal entries in this window.</td></tr>`
        : data.trades
            .map(
              (t) => `
          <tr>
            <td class="num">${esc(t.entryTime.slice(5, 16).replace("T", " "))}</td>
            <td class="num">${esc(t.exitTime.slice(5, 16).replace("T", " "))}</td>
            <td class="num">${fmtPrice(t.entryPrice)}</td>
            <td class="num">${fmtPrice(t.exitPrice)}</td>
            <td class="num">${fmtPct(t.grossReturnPct, true)}</td>
            <td class="num neg">${fmtUsd(-(t.feeCostUsd + t.slippageCostUsd))}</td>
            <td class="num ${t.netPnlUsd >= 0 ? "pos" : "neg"}">${fmtUsd(t.netPnlUsd)} (${fmtPct(t.netReturnPct, true)})</td>
            <td>${esc(t.exitReason)}</td>
          </tr>`
            )
            .join("");

    renderCitations("btCitations", data.citations);
    document.getElementById("btResults").hidden = false;
  } catch (err) {
    setStatus("btStatus", `Error: ${err.message}`, true);
  }
}

/* --- MODULE 3: BASIS MONITOR --- */
async function loadBasis() {
  const qs = new URLSearchParams({
    asset: document.getElementById("basisAsset").value,
    takerBps: document.getElementById("basisTakerBps").value,
  });
  setStatus("basisStatus", "Querying live CoinGecko derivatives venues, spot reference, and Jupiter Solana quote...");
  try {
    const res = await fetch(`/api/basis?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    state.lastBasis = data;

    document.getElementById("basisHash").textContent = data.reportHash.slice(0, 16);
    setStatus("basisStatus", `Scanned ${data.summary.venuesAnalyzed} active perpetual markets for ${data.assetFilter}.`);

    const s = data.summary;
    const sp = data.spotReference;
    renderKpis("basisKpis", [
      {
        label: "Mean Funding APR",
        value: fmtPct(s.meanAnnualizedFundingPct, true),
        sub: `Range: ${fmtPct(s.minAnnualizedFundingPct, true)} to ${fmtPct(s.maxAnnualizedFundingPct, true)}`,
        tone: s.meanAnnualizedFundingPct >= 0 ? "pos" : "neg",
      },
      {
        label: "Cross-Venue Dispersion",
        value: fmtPct(s.fundingDispersionPct),
        sub: `Mean spot-perp basis: ${fmtBps(s.meanBasisBps, true)}`,
      },
      {
        label: "Total Open Interest",
        value: fmtUsd(s.totalOpenInterestUsd, 0),
        sub: `${s.venuesAnalyzed} active venues`,
      },
      {
        label: "CoinGecko Spot Ref",
        value: fmtPrice(sp.coingeckoSpotUsd),
        sub: sp.jupiterSpotSolanaUsd ? `Jupiter $10k: ${fmtPrice(sp.jupiterSpotSolanaUsd)}` : "Off-Solana / Cross-asset",
      },
      {
        label: "Solana Spot Leg Impact",
        value: sp.jupiterSpotImpactBps !== null ? fmtBps(sp.jupiterSpotImpactBps) : "—",
        sub: sp.jupiterRouteLabel || "N/A for non-SPL assets",
      },
    ]);

    renderBarChartSvg("basisChart", data.venues);
    renderFlags("basisFlags", data.riskFlags);

    document.getElementById("basisBody").innerHTML = data.venues
      .map(
        (v) => `
      <tr class="${v.crowdingFlag ? "is-flagged" : ""}">
        <td>${esc(v.market)}</td>
        <td class="num">${esc(v.symbol)}</td>
        <td>${esc(v.assetClass.replace("_", " "))}</td>
        <td class="num">${fmtPrice(v.perpPriceUsd)}</td>
        <td class="num">${fmtBps(v.basisBps, true)}</td>
        <td class="num">${v.rawFundingPct.toFixed(4)}%</td>
        <td class="num">${v.fundingIntervalHours}h</td>
        <td class="num ${v.annualizedFundingPct >= 0 ? "pos" : "neg"}">${fmtPct(v.annualizedFundingPct, true)}</td>
        <td class="num">${fmtUsd(v.openInterestUsd, 0)}</td>
        <td class="num ${v.estCarryNetAprPct > 0 ? "pos" : "neg"}">${fmtPct(v.estCarryNetAprPct, true)}</td>
      </tr>`
      )
      .join("");

    renderCitations("basisCitations", data.citations);
    document.getElementById("basisResults").hidden = false;
  } catch (err) {
    setStatus("basisStatus", `Error: ${err.message}`, true);
  }
}

/* --- MODULE 4: EXECUTION QUALITY --- */
async function loadExecution() {
  const qs = new URLSearchParams({ pool: document.getElementById("execPool").value.trim() });
  const w = document.getElementById("execWallet").value.trim();
  if (w) qs.set("wallet", w);
  setStatus("execStatus", "Auditing live CoinGecko pool fills against 1m OHLCV benchmarks and Solana RPC...");
  try {
    const res = await fetch(`/api/execution?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    state.lastExec = data;

    document.getElementById("execHash").textContent = data.reportHash.slice(0, 16);
    setStatus("execStatus", `${data.summary.tradesAnalyzed} fills audited on ${data.pool.name} (${data.summary.rpcVerifiedSampleCount} top fills verified on Solana RPC).`);

    const s = data.summary;
    renderKpis("execKpis", [
      {
        label: "Fills Analyzed",
        value: String(s.tradesAnalyzed),
        sub: `${s.buyCount} buys / ${s.sellCount} sells · Vol ${fmtUsd(s.totalVolumeUsd, 0)}`,
      },
      {
        label: "Median Slippage",
        value: fmtBps(s.medianSlippageBps, true),
        sub: `P90 tail slippage: ${fmtBps(s.p90SlippageBps, true)}`,
        tone: s.medianSlippageBps <= 20 ? "pos" : "neg",
      },
      {
        label: "Hidden Slippage Cost",
        value: fmtUsd(s.totalHiddenSlippageUsd),
        sub: `Pool VWAP: ${fmtPrice(s.vwapPriceUsd)}`,
        tone: "neg",
      },
      {
        label: "Anomalous Fills",
        value: String(s.anomalousTradesCount),
        sub: "CoinGecko anomaly or >=150 bps",
        tone: s.anomalousTradesCount > 0 ? "neg" : "pos",
      },
      {
        label: "Solana RPC Telemetry",
        value: s.avgTxFeeLamports !== null ? `${Math.round(s.avgTxFeeLamports)} lamports` : "—",
        sub: s.avgComputeUnits !== null ? `Avg tx fee · ${Math.round(s.avgComputeUnits).toLocaleString("en-US")} CU` : "Sampled via getTransaction",
      },
    ]);

    document.getElementById("execBucketsBody").innerHTML = data.sizeBuckets
      .map(
        (b) => `
      <tr>
        <td>${esc(b.label)}</td>
        <td class="num">${b.tradesCount}</td>
        <td class="num">${fmtUsd(b.totalVolumeUsd, 0)}</td>
        <td class="num">${fmtBps(b.medianSlippageBps, true)}</td>
        <td class="num">${fmtBps(b.meanSlippageBps, true)}</td>
        <td class="num neg">${fmtUsd(b.totalSlippageCostUsd)}</td>
      </tr>`
      )
      .join("");

    renderFlags("execFlags", data.riskFlags);

    document.getElementById("execTradesBody").innerHTML = data.trades
      .slice(0, 25)
      .map((t) => {
        const rpcCell = t.onchainRpcCheck
          ? t.onchainRpcCheck.verified
            ? `${t.onchainRpcCheck.feeLamports ?? "?"}L / ${t.onchainRpcCheck.computeUnits ?? "?"} CU`
            : "Unconfirmed"
          : "—";
        return `
        <tr class="${t.isAnomalous ? "is-flagged" : ""}">
          <td class="num">${esc(t.blockTimestamp.slice(11, 19))}</td>
          <td>${esc(t.side)}</td>
          <td class="num">${fmtUsd(t.volumeUsd)}</td>
          <td class="num">${fmtPrice(t.impliedPriceUsd)}</td>
          <td class="num">${t.benchmarkPriceUsd !== null ? fmtPrice(t.benchmarkPriceUsd) : "—"}</td>
          <td class="num ${t.slippageBps !== null && t.slippageBps > 25 ? "neg" : ""}">${t.slippageBps !== null ? fmtBps(t.slippageBps, true) : "N/A"}</td>
          <td class="num">${esc(rpcCell)}</td>
          <td><a href="https://solscan.io/tx/${encodeURIComponent(t.txHash)}" target="_blank" rel="noopener noreferrer">${esc(t.txHash.slice(0, 8))}...</a></td>
        </tr>`;
      })
      .join("");

    renderCitations("execCitations", data.citations);
    document.getElementById("execResults").hidden = false;
  } catch (err) {
    setStatus("execStatus", `Error: ${err.message}`, true);
  }
}

/* --- WALLET CONNECT & 0-SOL MEMO V2 BLINK ATTESTATION --- */
async function connectWallet() {
  const provider = window.solana || window.phantom?.solana || window.solflare;
  if (!provider) {
    alert("No Solana browser wallet detected (Phantom or Solflare). All analytics work in read-only mode, and you can call /api/actions/attest-plan directly from any Solana Blinks client.");
    return;
  }
  try {
    const resp = await provider.connect();
    const pubkey = resp?.publicKey?.toString() || provider.publicKey?.toString();
    if (!pubkey) return;
    state.walletAddress = pubkey;
    state.walletProvider = provider;
    document.getElementById("walletBtn").textContent = `${pubkey.slice(0, 4)}...${pubkey.slice(-4)}`;
    document.getElementById("metaWallet").textContent = `${pubkey.slice(0, 6)}...${pubkey.slice(-4)}`;
    const execWalletEl = document.getElementById("execWallet");
    if (execWalletEl && !execWalletEl.value) execWalletEl.placeholder = `Connected: ${pubkey}`;
  } catch (err) {
    alert(`Wallet connection cancelled: ${err.message}`);
  }
}

async function attestPlan(kind, report, statusId) {
  if (!report) return;
  const signer = state.walletAddress || "So11111111111111111111111111111111111111112";
  const subject = report.pool ? `${report.pool.baseSymbol}/${report.pool.quoteSymbol}` : "SOL";
  setStatus(statusId, "Building unsigned 0-SOL Solana Memo v2 Blink attestation transaction...");
  try {
    const url = `/api/actions/attest-plan?kind=${encodeURIComponent(kind)}&subject=${encodeURIComponent(subject)}&hash=${encodeURIComponent(report.reportHash)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: signer }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    setStatus(statusId, `${data.message} · Base64 tx ready (${data.transaction.length} chars, 0 SOL transferred).`);
  } catch (err) {
    setStatus(statusId, `Attestation build error: ${err.message}`, true);
  }
}

async function bootstrap() {
  // Tab switching
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("is-active", p.id === `panel-${target}`));
      if (target === "backtest" && !state.lastBacktest) loadBacktest();
      if (target === "basis" && !state.lastBasis) loadBasis();
      if (target === "execution" && !state.lastExec) loadExecution();
    });
  });

  document.getElementById("walletBtn").addEventListener("click", connectWallet);
  document.getElementById("clmmForm").addEventListener("submit", (e) => {
    e.preventDefault();
    loadClmm();
  });
  document.getElementById("btForm").addEventListener("submit", (e) => {
    e.preventDefault();
    loadBacktest();
  });
  document.getElementById("basisForm").addEventListener("submit", (e) => {
    e.preventDefault();
    loadBasis();
  });
  document.getElementById("execForm").addEventListener("submit", (e) => {
    e.preventDefault();
    loadExecution();
  });

  document.getElementById("clmmAttestBtn").addEventListener("click", () => attestPlan("clmm", state.lastClmm, "clmmStatus"));
  document.getElementById("btAttestBtn").addEventListener("click", () => attestPlan("backtest", state.lastBacktest, "btStatus"));

  // Load health & presets
  try {
    const [hRes, pRes] = await Promise.all([fetch("/api/health"), fetch("/api/presets")]);
    if (hRes.ok) {
      const h = await hRes.json();
      document.getElementById("metaRpcHost").textContent = h.solanaRpcHost || "api.mainnet-beta.solana.com";
    }
    if (pRes.ok) {
      const p = await pRes.json();
      const sel = document.getElementById("clmmPreset");
      sel.innerHTML = p.pools.map((x) => `<option value="${esc(x.address)}">${esc(x.label)}</option>`).join("");
      sel.addEventListener("change", () => {
        document.getElementById("clmmPool").value = sel.value;
        document.getElementById("btPool").value = sel.value;
        document.getElementById("execPool").value = sel.value;
        state.lastBacktest = null;
        state.lastExec = null;
        loadClmm();
      });
    }
  } catch {
    // Non-fatal
  }

  // Initial live run on default Orca Whirlpool SOL/USDC pool
  loadClmm();
}

bootstrap();
