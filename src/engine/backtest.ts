import crypto from "node:crypto";
import { fetchPoolOhlcv, fetchSolanaPoolByAddress } from "../clients/coingecko.js";
import { isValidSolanaAddress, verifyPoolOnchain } from "../clients/solana.js";
import type {
  BacktestEquityPoint,
  BacktestReport,
  BacktestStrategyId,
  BacktestTimeframe,
  BacktestTrade,
  DataCitation,
  OhlcvBar,
  RiskFlag,
} from "../types.js";

export interface BacktestCoreInput {
  strategy: BacktestStrategyId;
  timeframe: BacktestTimeframe;
  capitalUsd: number;
  feeBps: number;
  baseSlippageBps: number;
  poolReserveUsd: number;
  stopLossPct: number;
  fastPeriod: number;
  slowPeriod: number;
}

export interface BacktestCoreOutput {
  depthImpactBps: number;
  effectiveSlippagePerSideBps: number;
  roundTripFrictionBps: number;
  metrics: BacktestReport["metrics"];
  trades: BacktestTrade[];
  equityCurve: BacktestEquityPoint[];
}

function computeSma(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= period) sum -= values[i - period]!;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function computeEma(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

function computeMaxDrawdownPct(series: number[]): number {
  let peak = 0;
  let maxDd = 0;
  for (const v of series) {
    if (v > peak) peak = v;
    if (peak > 0) {
      const dd = ((peak - v) / peak) * 100;
      if (dd > maxDd) maxDd = dd;
    }
  }
  return maxDd;
}

/**
 * Pure deterministic, zero-lookahead DEX strategy simulator.
 * Signal is evaluated strictly on bar `t` close; orders fill at bar `t+1` open
 * with explicit DEX fee + constant-product pool-depth slippage.
 */
export function simulateDexBacktest(bars: OhlcvBar[], cfg: BacktestCoreInput): BacktestCoreOutput {
  if (bars.length < Math.max(cfg.slowPeriod + 3, 12)) {
    throw new Error(`Not enough OHLCV bars (${bars.length}) for slowPeriod=${cfg.slowPeriod}`);
  }
  if (!Number.isFinite(cfg.feeBps) || cfg.feeBps < 0 || cfg.feeBps > 500) {
    throw new Error("feeBps must be between 0 and 500");
  }
  const closes = bars.map((b) => b.close);
  const fastSma = computeSma(closes, cfg.fastPeriod);
  const slowSma = computeSma(closes, cfg.slowPeriod);
  const fastEma = computeEma(closes, cfg.fastPeriod);
  const slowEma = computeEma(closes, cfg.slowPeriod);

  // Exact constant-product AMM single-side depth impact: each side holds ~R/2, so average impact is Δ/(R/2) = 2Δ/R
  const safeReserve = Math.max(cfg.poolReserveUsd, 100);
  const depthImpactBps = Math.min(2500, ((2 * cfg.capitalUsd) / safeReserve) * 10_000);
  const effectiveSlippagePerSideBps = cfg.baseSlippageBps + depthImpactBps;
  const feeFrac = cfg.feeBps / 10_000;
  const slipFrac = effectiveSlippagePerSideBps / 10_000;
  if (feeFrac + slipFrac >= 0.95) {
    throw new Error("Combined per-side fee and slippage exceeds executable limit");
  }
  const roundTripFrictionBps = 2 * (cfg.feeBps + effectiveSlippagePerSideBps);

  // Compute desired target position (0 or 1) at close of bar i using ONLY bars [0..i]
  const desiredSignal: number[] = new Array(bars.length).fill(0);
  for (let i = 0; i < bars.length; i++) {
    if (cfg.strategy === "sma_cross") {
      const f = fastSma[i];
      const s = slowSma[i];
      if (f != null && s != null) desiredSignal[i] = f > s ? 1 : 0;
    } else if (cfg.strategy === "ema_momentum") {
      const f = fastEma[i];
      const s = slowEma[i];
      if (f != null && s != null) desiredSignal[i] = f > s ? 1 : 0;
    } else if (cfg.strategy === "zscore_reversion") {
      const s = slowSma[i];
      if (s != null && i >= cfg.slowPeriod - 1) {
        let sq = 0;
        for (let j = i - cfg.slowPeriod + 1; j <= i; j++) {
          sq += (closes[j]! - s) ** 2;
        }
        const std = Math.sqrt(sq / cfg.slowPeriod);
        const z = std > 0 ? (closes[i]! - s) / std : 0;
        const prev = i > 0 ? desiredSignal[i - 1]! : 0;
        if (z <= -1.25) desiredSignal[i] = 1;
        else if (z >= 0.25) desiredSignal[i] = 0;
        else desiredSignal[i] = prev;
      }
    } else if (cfg.strategy === "donchian_breakout") {
      if (i >= cfg.slowPeriod) {
        let hi = 0;
        let lo = Infinity;
        for (let j = i - cfg.slowPeriod; j < i; j++) {
          if (bars[j]!.high > hi) hi = bars[j]!.high;
          if (bars[j]!.low < lo) lo = bars[j]!.low;
        }
        const prev = desiredSignal[i - 1]!;
        if (closes[i]! > hi) desiredSignal[i] = 1;
        else if (closes[i]! < lo) desiredSignal[i] = 0;
        else desiredSignal[i] = prev;
      }
    }
  }

  // Track both Net Equity (after fee + slippage) and Gross Equity (frictionless counterfactual)
  let netCash = cfg.capitalUsd;
  let netUnits = 0;
  let grossCash = cfg.capitalUsd;
  let grossUnits = 0;

  let inPos = false;
  let waitForSignalReset = false;
  let entryTime = "";
  let entryRefPrice = 0;
  let entryFillPrice = 0;
  let entryFeeUsd = 0;
  let entrySlipUsd = 0;
  let entryCapitalUsd = 0;

  const trades: BacktestTrade[] = [];
  const equityCurve: BacktestEquityPoint[] = [];
  let totalFeesPaidUsd = 0;
  let totalSlippagePaidUsd = 0;

  const startPrice = bars[0]!.open;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    // Signal decided on previous bar's close executes at THIS bar's open (strict zero lookahead!)
    const prevDesired = i > 0 ? desiredSignal[i - 1]! : 0;
    if (waitForSignalReset && prevDesired === 0) {
      waitForSignalReset = false;
    }

    if (!inPos && !waitForSignalReset && prevDesired === 1 && netCash > 0) {
      const feeUsd = netCash * feeFrac;
      const netDeploy = netCash - feeUsd;
      const fillPx = bar.open * (1 + slipFrac);
      const slipUsd = netDeploy * (slipFrac / (1 + slipFrac));
      netUnits = netDeploy / fillPx;
      netCash = 0;

      grossUnits = grossCash / bar.open;
      grossCash = 0;

      inPos = true;
      entryTime = new Date(bar.timestampSec * 1000).toISOString();
      entryRefPrice = bar.open;
      entryFillPrice = fillPx;
      entryFeeUsd = feeUsd;
      entrySlipUsd = slipUsd;
      entryCapitalUsd = netDeploy + feeUsd;
      totalFeesPaidUsd += feeUsd;
      totalSlippagePaidUsd += slipUsd;
    } else if (inPos && prevDesired === 0) {
      const rawGrossExit = netUnits * bar.open;
      const fillExitPx = bar.open * (1 - slipFrac);
      const preFeeExit = netUnits * fillExitPx;
      const exitSlipUsd = rawGrossExit - preFeeExit;
      const exitFeeUsd = preFeeExit * feeFrac;
      const netProceeds = preFeeExit - exitFeeUsd;

      totalFeesPaidUsd += exitFeeUsd;
      totalSlippagePaidUsd += exitSlipUsd;

      const grossReturnPct = ((bar.open - entryRefPrice) / entryRefPrice) * 100;
      const netPnlUsd = netProceeds - entryCapitalUsd;
      const netReturnPct = entryCapitalUsd > 0 ? (netPnlUsd / entryCapitalUsd) * 100 : 0;

      trades.push({
        entryTime,
        exitTime: new Date(bar.timestampSec * 1000).toISOString(),
        entryPrice: entryFillPrice,
        exitPrice: fillExitPx,
        grossReturnPct,
        feeCostUsd: entryFeeUsd + exitFeeUsd,
        slippageCostUsd: entrySlipUsd + exitSlipUsd,
        netPnlUsd,
        netReturnPct,
        exitReason: "signal",
      });

      netCash = netProceeds;
      netUnits = 0;
      grossCash = grossUnits * bar.open;
      grossUnits = 0;
      inPos = false;
    }

    // Check intrabar stop-loss if currently in position (conservative fill at min(bar.open, stopTrigger))
    if (inPos && cfg.stopLossPct > 0) {
      const stopTrigger = entryRefPrice * (1 - cfg.stopLossPct / 100);
      if (bar.low <= stopTrigger) {
        const stopRef = Math.min(bar.open, stopTrigger);
        const rawGrossExit = netUnits * stopRef;
        const fillExitPx = stopRef * (1 - slipFrac);
        const preFeeExit = netUnits * fillExitPx;
        const exitSlipUsd = rawGrossExit - preFeeExit;
        const exitFeeUsd = preFeeExit * feeFrac;
        const netProceeds = preFeeExit - exitFeeUsd;

        totalFeesPaidUsd += exitFeeUsd;
        totalSlippagePaidUsd += exitSlipUsd;

        const grossReturnPct = ((stopRef - entryRefPrice) / entryRefPrice) * 100;
        const netPnlUsd = netProceeds - entryCapitalUsd;
        const netReturnPct = entryCapitalUsd > 0 ? (netPnlUsd / entryCapitalUsd) * 100 : 0;

        trades.push({
          entryTime,
          exitTime: new Date(bar.timestampSec * 1000).toISOString(),
          entryPrice: entryFillPrice,
          exitPrice: fillExitPx,
          grossReturnPct,
          feeCostUsd: entryFeeUsd + exitFeeUsd,
          slippageCostUsd: entrySlipUsd + exitSlipUsd,
          netPnlUsd,
          netReturnPct,
          exitReason: "stop_loss",
        });

        netCash = netProceeds;
        netUnits = 0;
        grossCash = grossUnits * stopRef;
        grossUnits = 0;
        inPos = false;
        // Prevent immediate next-bar whipsaw re-entry until signal resets to flat (0) and re-triggers
        waitForSignalReset = true;
      }
    }

    const markNet = inPos ? netUnits * bar.close * (1 - slipFrac) * (1 - feeFrac) : netCash;
    const markGross = inPos ? grossUnits * bar.close : grossCash;
    const markBh = cfg.capitalUsd * (bar.close / startPrice);

    equityCurve.push({
      timestampSec: bar.timestampSec,
      closePrice: bar.close,
      strategyEquityUsd: markNet,
      grossEquityUsd: markGross,
      buyHoldEquityUsd: markBh,
      inPosition: inPos,
    });
  }

  // Close open position at final close for honest trade accounting
  const lastBar = bars[bars.length - 1]!;
  if (inPos && netUnits > 0) {
    const rawGrossExit = netUnits * lastBar.close;
    const fillExitPx = lastBar.close * (1 - slipFrac);
    const preFeeExit = netUnits * fillExitPx;
    const exitSlipUsd = rawGrossExit - preFeeExit;
    const exitFeeUsd = preFeeExit * feeFrac;
    const netProceeds = preFeeExit - exitFeeUsd;
    totalFeesPaidUsd += exitFeeUsd;
    totalSlippagePaidUsd += exitSlipUsd;

    const grossReturnPct = ((lastBar.close - entryRefPrice) / entryRefPrice) * 100;
    const netPnlUsd = netProceeds - entryCapitalUsd;
    const netReturnPct = entryCapitalUsd > 0 ? (netPnlUsd / entryCapitalUsd) * 100 : 0;

    trades.push({
      entryTime,
      exitTime: new Date(lastBar.timestampSec * 1000).toISOString(),
      entryPrice: entryFillPrice,
      exitPrice: fillExitPx,
      grossReturnPct,
      feeCostUsd: entryFeeUsd + exitFeeUsd,
      slippageCostUsd: entrySlipUsd + exitSlipUsd,
      netPnlUsd,
      netReturnPct,
      exitReason: "end_of_window",
    });
    netCash = netProceeds;
    grossCash = grossUnits * lastBar.close;
  }

  const finalNet = equityCurve[equityCurve.length - 1]!.strategyEquityUsd;
  const finalGross = equityCurve[equityCurve.length - 1]!.grossEquityUsd;
  const finalBh = equityCurve[equityCurve.length - 1]!.buyHoldEquityUsd;

  const netReturnPct = ((finalNet - cfg.capitalUsd) / cfg.capitalUsd) * 100;
  const grossReturnPct = ((finalGross - cfg.capitalUsd) / cfg.capitalUsd) * 100;
  const buyHoldReturnPct = ((finalBh - cfg.capitalUsd) / cfg.capitalUsd) * 100;

  const wins = trades.filter((t) => t.netPnlUsd > 0);
  const losses = trades.filter((t) => t.netPnlUsd < 0);
  const grossProfit = wins.reduce((a, t) => a + t.netPnlUsd, 0);
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.netPnlUsd, 0));
  // Never fabricate a synthetic profitFactor (e.g. 99); return null when zero losses
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : null;

  // Bar-by-bar annualized Sharpe on post-warmup net equity (exclude slowPeriod warmup bars)
  const barRets: number[] = [];
  const sharpeStart = Math.min(cfg.slowPeriod, Math.max(1, equityCurve.length - 6));
  for (let i = sharpeStart; i < equityCurve.length; i++) {
    const p0 = equityCurve[i - 1]!.strategyEquityUsd;
    const p1 = equityCurve[i]!.strategyEquityUsd;
    if (p0 > 0 && p1 > 0) barRets.push((p1 - p0) / p0);
  }
  let sharpeRatio: number | null = null;
  if (barRets.length > 5) {
    const mean = barRets.reduce((a, b) => a + b, 0) / barRets.length;
    const variance = barRets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (barRets.length - 1);
    const std = Math.sqrt(variance);
    const periodsPerYear = cfg.timeframe === "day" ? 365 : 8760;
    if (std > 1e-10) {
      sharpeRatio = (mean / std) * Math.sqrt(periodsPerYear);
    }
  }

  return {
    depthImpactBps,
    effectiveSlippagePerSideBps,
    roundTripFrictionBps,
    metrics: {
      barsAnalyzed: bars.length,
      tradesCount: trades.length,
      winRatePct: trades.length > 0 ? (wins.length / trades.length) * 100 : 0,
      grossReturnPct,
      netReturnPct,
      buyHoldReturnPct,
      excessVsBuyHoldPct: netReturnPct - buyHoldReturnPct,
      totalFeesPaidUsd,
      totalSlippagePaidUsd,
      frictionDragPct: grossReturnPct - netReturnPct,
      maxDrawdownPct: computeMaxDrawdownPct(equityCurve.map((p) => p.strategyEquityUsd)),
      buyHoldMaxDrawdownPct: computeMaxDrawdownPct(equityCurve.map((p) => p.buyHoldEquityUsd)),
      sharpeRatio,
      profitFactor,
    },
    trades,
    equityCurve,
  };
}

export interface BacktestRunInput {
  poolAddress: string;
  strategy: BacktestStrategyId;
  timeframe: BacktestTimeframe;
  capitalUsd: number;
  feeBps: number | null;
  baseSlippageBps: number;
  stopLossPct: number;
  fastPeriod: number;
  slowPeriod: number;
}

export async function runDexBacktest(input: BacktestRunInput): Promise<BacktestReport> {
  if (!isValidSolanaAddress(input.poolAddress)) {
    throw new Error("Invalid Solana pool address");
  }
  if (!["sma_cross", "ema_momentum", "zscore_reversion", "donchian_breakout"].includes(input.strategy)) {
    throw new Error("Unsupported strategy");
  }
  if (!["hour", "day"].includes(input.timeframe)) {
    throw new Error("timeframe must be 'hour' or 'day'");
  }
  if (!Number.isFinite(input.capitalUsd) || input.capitalUsd < 10 || input.capitalUsd > 10_000_000) {
    throw new Error("capitalUsd must be between 10 and 10,000,000");
  }
  if (!Number.isFinite(input.baseSlippageBps) || input.baseSlippageBps < 0 || input.baseSlippageBps > 500) {
    throw new Error("baseSlippageBps must be between 0 and 500");
  }
  if (!Number.isFinite(input.stopLossPct) || input.stopLossPct < 0 || input.stopLossPct > 80) {
    throw new Error("stopLossPct must be between 0 and 80");
  }
  if (!Number.isInteger(input.fastPeriod) || !Number.isInteger(input.slowPeriod) || input.fastPeriod < 2 || input.slowPeriod <= input.fastPeriod || input.slowPeriod > 100) {
    throw new Error("fastPeriod and slowPeriod must satisfy 2 <= fastPeriod < slowPeriod <= 100");
  }
  if (input.feeBps !== null && (!Number.isFinite(input.feeBps) || input.feeBps < 0 || input.feeBps > 500)) {
    throw new Error("feeBps must be between 0 and 500");
  }

  const citations: DataCitation[] = [];
  const { pool, citation: poolCit } = await fetchSolanaPoolByAddress(input.poolAddress);
  citations.push(poolCit);

  const limit = input.timeframe === "day" ? 120 : 240;
  const [ohlcvRes, onchainRes] = await Promise.all([
    fetchPoolOhlcv(pool.address, input.timeframe, limit, pool.baseMint),
    verifyPoolOnchain(pool.address, pool.baseMint, pool.quoteMint),
  ]);
  citations.push(ohlcvRes.citation, onchainRes.citation);

  const feeBps = input.feeBps !== null && Number.isFinite(input.feeBps) ? input.feeBps : pool.feeBps;
  const poolReserveUsd = pool.reserveUsd && pool.reserveUsd > 0 ? pool.reserveUsd : 10_000;

  const sim = simulateDexBacktest(ohlcvRes.bars, {
    strategy: input.strategy,
    timeframe: input.timeframe,
    capitalUsd: input.capitalUsd,
    feeBps,
    baseSlippageBps: input.baseSlippageBps,
    poolReserveUsd,
    stopLossPct: input.stopLossPct,
    fastPeriod: input.fastPeriod,
    slowPeriod: input.slowPeriod,
  });

  const riskFlags: RiskFlag[] = [];
  if (pool.spoofedTvlFlag) {
    riskFlags.push({
      code: "SPOOFED_TVL_ANOMALY",
      severity: "CRITICAL",
      title: "Pool Reserve May Be Wash-Inflated",
      detail: pool.spoofedTvlReason || "Verify true orderbook/LP depth before trusting slippage estimates.",
    });
  }
  if ((pool.reserveUsd || 0) < 25_000) {
    riskFlags.push({
      code: "DEAD_OR_ILLIQUID_POOL",
      severity: "CRITICAL",
      title: "Illiquid / Dead-Pool Survivorship Warning (< $25k TVL)",
      detail: `Pool reserve is only $${(pool.reserveUsd || 0).toFixed(0)}. Depth-scaled slippage adds +${sim.depthImpactBps.toFixed(1)} bps per side on $${input.capitalUsd.toFixed(0)} orders.`,
    });
  }
  if (sim.metrics.buyHoldMaxDrawdownPct > 65) {
    riskFlags.push({
      code: "EXTREME_DRAWDOWN_REGIME",
      severity: "WARN",
      title: `Severe Underlying Drawdown (${sim.metrics.buyHoldMaxDrawdownPct.toFixed(1)}%)`,
      detail: "Historical window includes a deep collapse (>65% peak-to-trough), validating survivorship-bias-free stress testing.",
    });
  }
  if (sim.metrics.grossReturnPct > 0 && sim.metrics.netReturnPct <= 0) {
    riskFlags.push({
      code: "FRICTION_KILLS_ALPHA",
      severity: "WARN",
      title: "Execution Friction Turned Gross Profit Into Net Loss",
      detail: `Gross return was +${sim.metrics.grossReturnPct.toFixed(2)}%, but DEX fees + pool-depth slippage erased ${sim.metrics.frictionDragPct.toFixed(2)}%.`,
    });
  }
  if (onchainRes.onchain.existsOnChain) {
    riskFlags.push({
      code: "POOL_VERIFIED_ONCHAIN",
      severity: "PASS",
      title: `Verified ${onchainRes.onchain.dexProgramLabel} Pool On-Chain`,
      detail: `Program ${onchainRes.onchain.ownerProgram} confirmed live on Solana mainnet.`,
    });
  }

  const generatedAt = new Date().toISOString();
  const reportHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        pool: pool.address,
        strategy: input.strategy,
        timeframe: input.timeframe,
        bars: sim.metrics.barsAnalyzed,
        trades: sim.metrics.tradesCount,
        netReturnPct: Number(sim.metrics.netReturnPct.toFixed(4)),
        maxDdPct: Number(sim.metrics.maxDrawdownPct.toFixed(4)),
      })
    )
    .digest("hex");

  return {
    generatedAt,
    reportHash,
    input: {
      poolAddress: pool.address,
      strategy: input.strategy,
      timeframe: input.timeframe,
      capitalUsd: input.capitalUsd,
      feeBps,
      baseSlippageBps: input.baseSlippageBps,
      stopLossPct: input.stopLossPct,
      fastPeriod: input.fastPeriod,
      slowPeriod: input.slowPeriod,
    },
    pool,
    onchain: onchainRes.onchain,
    executionModel: {
      orderSizeUsd: input.capitalUsd,
      poolReserveUsd,
      depthImpactBps: sim.depthImpactBps,
      effectiveSlippagePerSideBps: sim.effectiveSlippagePerSideBps,
      roundTripFrictionBps: sim.roundTripFrictionBps,
      antiLookaheadRule: "Signals computed strictly on bar[t].close; entries & exits execute on bar[t+1].open with intrabar stop-loss capped at min(bar.open, stopPrice).",
    },
    metrics: sim.metrics,
    trades: sim.trades,
    equityCurve: sim.equityCurve,
    riskFlags,
    citations,
  };
}
