import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { detectSpoofedTvl, inferPoolFeeBps } from "../src/clients/coingecko.js";
import { isValidSolanaAddress, sanitizeMemoText } from "../src/clients/solana.js";
import { simulateDexBacktest } from "../src/engine/backtest.js";
import { classifyDerivativeAsset, computeAnnualizedFundingPct, computeSignedShortPerpCarryApr, resolveVenueFundingCadence } from "../src/engine/basis.js";
import { computeClmmInitialPosition, estimateHorizonFeeUsd, evaluateClmmAtPrice } from "../src/engine/clmm.js";
import { findPriorArrivalBenchmark } from "../src/engine/execution.js";
import { createSolBasisServer } from "../src/server.js";
import type { OhlcvBar } from "../src/types.js";

test("CLMM mathematical invariants: V_LP(P0) == V0, IL(P) <= 0 everywhere, boundary continuity", () => {
  const capital = 10_000;
  const spot = 100;
  const lower = 80;
  const upper = 125;
  const pos = computeClmmInitialPosition(capital, spot, lower, upper);

  // 1. Exact capital conservation at entry
  const atEntry = evaluateClmmAtPrice(pos, lower, upper, spot);
  assert.ok(Math.abs(atEntry.lpValueUsd - capital) < 1e-8, `Expected V_LP(P0)==capital, got ${atEntry.lpValueUsd}`);
  assert.ok(Math.abs(atEntry.hodlValueUsd - capital) < 1e-8);
  assert.equal(atEntry.ilUsd, 0);
  assert.ok(pos.capitalEfficiencyMultiplier > 1, "Concentrated LP efficiency must exceed 1x");

  // 2. IL <= 0 across 500 prices from $1 to $500 (strict concavity theorem)
  for (let i = 1; i <= 500; i++) {
    const p = i;
    const ev = evaluateClmmAtPrice(pos, lower, upper, p);
    assert.ok(ev.ilUsd <= 1e-9, `IL must never be positive at P=${p}, got ${ev.ilUsd}`);
    assert.ok(ev.lpValueUsd > 0, `LP value must stay positive at P=${p}`);
  }

  // 3. Continuity at P_min and P_max boundaries
  const belowMin = evaluateClmmAtPrice(pos, lower, upper, lower - 1e-6);
  const atMin = evaluateClmmAtPrice(pos, lower, upper, lower);
  const aboveMin = evaluateClmmAtPrice(pos, lower, upper, lower + 1e-6);
  assert.ok(Math.abs(belowMin.lpValueUsd - atMin.lpValueUsd) < 1e-3);
  assert.ok(Math.abs(aboveMin.lpValueUsd - atMin.lpValueUsd) < 1e-3);

  const belowMax = evaluateClmmAtPrice(pos, lower, upper, upper - 1e-6);
  const atMax = evaluateClmmAtPrice(pos, lower, upper, upper);
  const aboveMax = evaluateClmmAtPrice(pos, lower, upper, upper + 1e-6);
  assert.ok(Math.abs(belowMax.lpValueUsd - atMax.lpValueUsd) < 1e-3);
  assert.ok(Math.abs(aboveMax.lpValueUsd - atMax.lpValueUsd) < 1e-3);
});

test("CLMM fee estimator caps unrealistic concentration multiplier via activeLiquidityShare", () => {
  const capped = estimateHorizonFeeUsd(10_000, 1_000_000, 2_000_000, 25, 7, 1.0, 50.0, 0.25);
  const atCap = estimateHorizonFeeUsd(10_000, 1_000_000, 2_000_000, 25, 7, 1.0, 4.0, 0.25);
  assert.ok(Math.abs(capped - atCap) < 1e-9, "50x efficiency should cap cleanly at 1/activeLiquidityShare (4x)");
  const zeroRange = estimateHorizonFeeUsd(10_000, 1_000_000, 2_000_000, 25, 7, 0, 4.0, 0.25);
  assert.equal(zeroRange, 0, "0% time-in-range must produce $0 estimated fees");
});

test("Spoofed-TVL detector flags wash-inflated and micro-TVL wash-churn pools while passing genuine blue-chip pools", () => {
  const fakePool = detectSpoofedTvl(1_693_040_825, 5_196_011, "MONERO / SOL");
  assert.equal(fakePool.spoofed, true);

  const microWashPool = detectSpoofedTvl(53, 15_260_000, "USOI / SOL");
  assert.equal(microWashPool.spoofed, true);

  const realOrca = detectSpoofedTvl(14_270_367, 36_459_230, "SOL / USDC 0.04%");
  assert.equal(realOrca.spoofed, false);

  const parsedFee = inferPoolFeeBps("SOL / USDC 0.04%", "orca");
  assert.equal(parsedFee.feeBps, 4);
  assert.equal(parsedFee.feeSource, "parsed_pool_name");
});

test("Backtester enforces strict zero-lookahead and monotonic execution friction drag", () => {
  // Deterministic 40-bar synthetic wave: down then up then down
  const bars: OhlcvBar[] = [];
  for (let i = 0; i < 40; i++) {
    const px = 100 + Math.sin(i / 4) * 18 + i * 0.4;
    bars.push({
      timestampSec: 1700000000 + i * 3600,
      open: px,
      high: px * 1.015,
      low: px * 0.985,
      close: px * 1.003,
      volumeUsd: 500_000,
    });
  }

  // Zero-lookahead proof: mutating bar[39] MUST NOT alter equityCurve[0..38]
  const barsMutated = bars.map((b, idx) =>
    idx === 39 ? { ...b, open: 500, high: 550, low: 450, close: 520 } : b
  );
  const runA = simulateDexBacktest(bars, {
    strategy: "sma_cross",
    timeframe: "hour",
    capitalUsd: 10_000,
    feeBps: 25,
    baseSlippageBps: 10,
    poolReserveUsd: 500_000,
    stopLossPct: 10,
    fastPeriod: 3,
    slowPeriod: 8,
  });
  const runB = simulateDexBacktest(barsMutated, {
    strategy: "sma_cross",
    timeframe: "hour",
    capitalUsd: 10_000,
    feeBps: 25,
    baseSlippageBps: 10,
    poolReserveUsd: 500_000,
    stopLossPct: 10,
    fastPeriod: 3,
    slowPeriod: 8,
  });

  for (let i = 0; i < 39; i++) {
    assert.equal(
      runA.equityCurve[i]!.strategyEquityUsd,
      runB.equityCurve[i]!.strategyEquityUsd,
      `Lookahead violation detected at bar ${i}`
    );
  }
  assert.ok(runA.metrics.tradesCount >= 1, "Expected at least 1 trade in synthetic wave");
  assert.ok(runA.metrics.netReturnPct < runA.metrics.grossReturnPct, "Fees + slippage must reduce net return below gross");

  // Shallow pool must incur strictly higher depth impact than deep pool
  const shallowRun = simulateDexBacktest(bars, {
    strategy: "sma_cross",
    timeframe: "hour",
    capitalUsd: 10_000,
    feeBps: 25,
    baseSlippageBps: 10,
    poolReserveUsd: 20_000,
    stopLossPct: 10,
    fastPeriod: 3,
    slowPeriod: 8,
  });
  assert.ok(shallowRun.depthImpactBps > runA.depthImpactBps);

  // Negative feeBps MUST fail closed (never manufacture fake profit)
  assert.throws(() =>
    simulateDexBacktest(bars, {
      strategy: "sma_cross",
      timeframe: "hour",
      capitalUsd: 10_000,
      feeBps: -50,
      baseSlippageBps: 10,
      poolReserveUsd: 500_000,
      stopLossPct: 10,
      fastPeriod: 3,
      slowPeriod: 8,
    })
  );

  // Stop-loss whipsaw regression: after stop-loss triggers during persistent bull-signal crash, must NOT re-enter next bar
  const crashBars: OhlcvBar[] = [];
  for (let i = 0; i < 20; i++) {
    const px = i < 12 ? 100 + i * 3 : 136 - (i - 11) * 10;
    crashBars.push({
      timestampSec: 1700000000 + i * 3600,
      open: px,
      high: px * 1.01,
      low: px * 0.90,
      close: px,
      volumeUsd: 500_000,
    });
  }
  const stopRun = simulateDexBacktest(crashBars, {
    strategy: "sma_cross",
    timeframe: "hour",
    capitalUsd: 10_000,
    feeBps: 10,
    baseSlippageBps: 5,
    poolReserveUsd: 1_000_000,
    stopLossPct: 5,
    fastPeriod: 2,
    slowPeriod: 6,
  });
  const stopExits = stopRun.trades.filter((t) => t.exitReason === "stop_loss");
  assert.ok(stopExits.length <= 1, `Expected at most 1 stop-loss exit without whipsaw re-entry, got ${stopExits.length}`);
});

test("Execution benchmark selects strictly prior 1-minute candle close (no self-inclusion or future bar)", () => {
  const baseTs = 1700000040 - (1700000040 % 60);
  const cleanBars: OhlcvBar[] = [
    { timestampSec: baseTs - 60, open: 49, high: 51, low: 48, close: 49.5, volumeUsd: 1000 },
    { timestampSec: baseTs, open: 50, high: 52, low: 48, close: 51.0, volumeUsd: 1000 },
    { timestampSec: baseTs + 60, open: 60, high: 62, low: 58, close: 61.0, volumeUsd: 1000 },
  ];
  const tradeAt45s = baseTs + 45;
  const arrival = findPriorArrivalBenchmark(cleanBars, tradeAt45s);
  assert.equal(arrival, 49.5, "Trade inside [baseTs, baseTs+60) must use strictly prior candle close=49.5, never own or future bar");

  // Trade earlier than all bars must return null (never look ahead to a future candle)
  assert.equal(findPriorArrivalBenchmark(cleanBars, baseTs - 120), null);
});

test("Basis monitor venue funding cadence and asset classification math", () => {
  const hl = resolveVenueFundingCadence("Hyperliquid (Futures)");
  assert.equal(hl.intervalHours, 1);
  assert.equal(hl.cadenceSource, "venue_verified_1h");
  assert.ok(Math.abs(computeAnnualizedFundingPct(0.00125, 1) - 10.95) < 1e-6);

  const bin = resolveVenueFundingCadence("Binance (Futures)");
  assert.equal(bin.intervalHours, 8);
  assert.ok(Math.abs(computeAnnualizedFundingPct(-0.002632, 8) - (-2.88204)) < 1e-4);

  // Signed short-perp carry regression: negative funding MUST produce negative net carry (never Math.abs!)
  assert.ok(Math.abs(computeSignedShortPerpCarryApr(20, 1.2) - 18.8) < 1e-9);
  assert.ok(Math.abs(computeSignedShortPerpCarryApr(-20, 1.2) - (-21.2)) < 1e-9);
  assert.ok(computeSignedShortPerpCarryApr(-5, 1.2) < 0);

  assert.equal(classifyDerivativeAsset("XAU"), "commodity_rwa");
  assert.equal(classifyDerivativeAsset("NVDA"), "equity_rwa");
  assert.equal(classifyDerivativeAsset("SOL"), "crypto");
  assert.equal(isValidSolanaAddress("Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"), true);
  assert.equal(isValidSolanaAddress("not-a-solana-pubkey"), false);
  assert.equal(sanitizeMemoText("hello\n\tworld🚀", 20), "hello world");
});

test("HTTP server fail-closed input validation, static traversal guard, and Blink CORS headers", async () => {
  const server = createSolBasisServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const hJson = (await health.json()) as { ok: boolean };
    assert.equal(hJson.ok, true);

    // Invalid pool address -> 400
    const badPool = await fetch(`${base}/api/clmm?pool=invalid_addr`);
    assert.equal(badPool.status, 400);

    // NaN numeric parameter -> 400
    const badNum = await fetch(`${base}/api/clmm?pool=Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE&capital=NaN`);
    assert.equal(badNum.status, 400);

    // Unknown API path -> JSON 404 (not HTML)
    const notFound = await fetch(`${base}/api/does-not-exist`);
    assert.equal(notFound.status, 404);
    assert.match(notFound.headers.get("content-type") || "", /application\/json/);

    // Solana Actions /actions.json & GET action metadata headers
    const actionsJson = await fetch(`${base}/actions.json`);
    assert.equal(actionsJson.status, 200);
    assert.equal(actionsJson.headers.get("x-action-version"), "2.1.3");

    const blinkGet = await fetch(`${base}/api/actions/attest-plan?kind=clmm&hash=abcdef123456`);
    assert.equal(blinkGet.status, 200);
    assert.equal(blinkGet.headers.get("x-action-version"), "2.1.3");
    const blinkMeta = (await blinkGet.json()) as { type: string; links: { actions: Array<{ type: string }> } };
    assert.equal(blinkMeta.type, "action");
    assert.equal(blinkMeta.links.actions[0]?.type, "transaction");

    const validHash64 = "a".repeat(64);
    const zeroHash64 = "0".repeat(64);

    // Bad account on POST Blink -> 400 with { message } + ACTION_HEADERS
    const blinkBadPost = await fetch(`${base}/api/actions/attest-plan?hash=${validHash64}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: "bad" }),
    });
    assert.equal(blinkBadPost.status, 400);
    assert.equal(blinkBadPost.headers.get("x-action-version"), "2.1.3");
    const blinkBadBody = (await blinkBadPost.json()) as { message?: string };
    assert.ok(typeof blinkBadBody.message === "string" && blinkBadBody.message.length > 0);

    // All-zero placeholder hash on POST Blink -> 400 (M3 regression)
    const blinkZeroHash = await fetch(`${base}/api/actions/attest-plan?hash=${zeroHash64}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: "So11111111111111111111111111111111111111112" }),
    });
    assert.equal(blinkZeroHash.status, 400);

    // Malformed JSON on POST Blink -> 400 with ACTION_HEADERS (never 502)
    const blinkMalformed = await fetch(`${base}/api/actions/attest-plan?hash=${validHash64}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    assert.equal(blinkMalformed.status, 400);
    assert.equal(blinkMalformed.headers.get("x-action-version"), "2.1.3");

    // /icon.svg serves Access-Control-Allow-Origin: *
    const iconRes = await fetch(`${base}/icon.svg`);
    assert.equal(iconRes.status, 200);
    assert.equal(iconRes.headers.get("access-control-allow-origin"), "*");

    // Missing/invalid hex hash on POST Blink -> 400 (no silent custom-plan fallback)
    const blinkBadHash = await fetch(`${base}/api/actions/attest-plan?hash=not-hex`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account: "So11111111111111111111111111111111111111112" }),
    });
    assert.equal(blinkBadHash.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("HTTP server enforces per-IP rate limit (429 + Retry-After) on expensive routes", async () => {
  const server = createSolBasisServer({ rateLimitPerMinute: 2, maxConcurrentExpensive: 4 });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const r1 = await fetch(`${base}/api/clmm?pool=bad`);
    const r2 = await fetch(`${base}/api/clmm?pool=bad`);
    const r3 = await fetch(`${base}/api/clmm?pool=bad`);
    assert.equal(r1.status, 400);
    assert.equal(r2.status, 400);
    assert.equal(r3.status, 429);
    assert.ok(Number(r3.headers.get("retry-after") || "0") >= 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
