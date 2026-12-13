import crypto from "node:crypto";
import { fetchPoolOhlcv, fetchSolanaPoolByAddress, fetchSolanaTokenPools, searchSolanaPools } from "../clients/coingecko.js";
import { isValidSolanaAddress, verifyPoolOnchain } from "../clients/solana.js";
import type { ClmmCurvePoint, ClmmPlanReport, ClmmPoolComparison, DataCitation, OhlcvBar, PoolRecord, RiskFlag } from "../types.js";

export interface ClmmPositionMath {
  virtualLiquidityL: number;
  capitalEfficiencyMultiplier: number;
  initialBaseUnits: number;
  initialQuoteUnits: number;
  initialBaseSharePct: number;
  initialQuoteSharePct: number;
}

/**
 * Computes exact Uniswap v3 / Raydium CLMM / Orca Whirlpool active-range virtual liquidity
 * and initial token split in quote-denominated units (where `capitalQuote` is capital in quote tokens
 * and prices are in quote-per-base units).
 */
export function computeClmmInitialPosition(
  capitalQuote: number,
  spotPrice: number,
  lowerPrice: number,
  upperPrice: number
): ClmmPositionMath {
  if (![capitalQuote, spotPrice, lowerPrice, upperPrice].every(Number.isFinite)) {
    throw new Error("Non-finite input to CLMM position math");
  }
  if (capitalQuote <= 0 || spotPrice <= 0 || lowerPrice <= 0 || upperPrice <= 0) {
    throw new Error("Capital and prices must be strictly positive");
  }
  if (!(lowerPrice < spotPrice && spotPrice < upperPrice)) {
    throw new Error("Spot price must lie strictly inside (lowerPrice, upperPrice) for active two-sided LP planning");
  }

  const sqrtP = Math.sqrt(spotPrice);
  const sqrtPa = Math.sqrt(lowerPrice);
  const sqrtPb = Math.sqrt(upperPrice);
  const denom = 2 * sqrtP - spotPrice / sqrtPb - sqrtPa;
  if (denom <= 0) {
    throw new Error("Degenerate CLMM price range");
  }

  const L = capitalQuote / denom;
  const fullRangeL = capitalQuote / (2 * sqrtP);
  const capitalEfficiencyMultiplier = L / fullRangeL;
  const initialBaseUnits = L * (1 / sqrtP - 1 / sqrtPb);
  const initialQuoteUnits = L * (sqrtP - sqrtPa);
  const baseValueQuote = initialBaseUnits * spotPrice;
  const totalCheck = baseValueQuote + initialQuoteUnits;

  return {
    virtualLiquidityL: L,
    capitalEfficiencyMultiplier,
    initialBaseUnits,
    initialQuoteUnits,
    initialBaseSharePct: (baseValueQuote / totalCheck) * 100,
    initialQuoteSharePct: (initialQuoteUnits / totalCheck) * 100,
  };
}

export function evaluateClmmAtPrice(
  pos: ClmmPositionMath,
  lowerPrice: number,
  upperPrice: number,
  targetPrice: number,
  quotePriceUsd = 1
): { lpValueUsd: number; hodlValueUsd: number; ilUsd: number; ilPct: number } {
  if (!Number.isFinite(targetPrice) || targetPrice <= 0 || !Number.isFinite(quotePriceUsd) || quotePriceUsd <= 0) {
    throw new Error("Target price and quote USD price must be strictly positive");
  }
  const sqrtPa = Math.sqrt(lowerPrice);
  const sqrtPb = Math.sqrt(upperPrice);
  const L = pos.virtualLiquidityL;

  let lpValueQuote: number;
  if (targetPrice <= lowerPrice) {
    const xOut = L * (1 / sqrtPa - 1 / sqrtPb);
    lpValueQuote = xOut * targetPrice;
  } else if (targetPrice >= upperPrice) {
    const yOut = L * (sqrtPb - sqrtPa);
    lpValueQuote = yOut;
  } else {
    const sqrtP = Math.sqrt(targetPrice);
    const x = L * (1 / sqrtP - 1 / sqrtPb);
    const y = L * (sqrtP - sqrtPa);
    lpValueQuote = x * targetPrice + y;
  }

  const hodlValueQuote = pos.initialBaseUnits * targetPrice + pos.initialQuoteUnits;
  const rawIlQuote = lpValueQuote - hodlValueQuote;
  const ilQuote = Math.abs(rawIlQuote) < 1e-9 ? 0 : rawIlQuote;
  const ilPct = hodlValueQuote > 0 ? (ilQuote / hodlValueQuote) * 100 : 0;

  return {
    lpValueUsd: lpValueQuote * quotePriceUsd,
    hodlValueUsd: hodlValueQuote * quotePriceUsd,
    ilUsd: ilQuote * quotePriceUsd,
    ilPct,
  };
}

/**
 * Time-step-normalized annualized realized volatility (%).
 * Handles sparse long-tail OHLCV candles accurately by scaling each log-return by sqrt(dtHours).
 */
export function computeAnnualizedVolatilityPct(bars: OhlcvBar[]): number {
  if (bars.length < 3) return 0;
  const normalizedRets: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const prev = bars[i - 1]!;
    const curr = bars[i]!;
    const dtHours = (curr.timestampSec - prev.timestampSec) / 3600;
    if (prev.close > 0 && curr.close > 0 && dtHours > 0) {
      normalizedRets.push(Math.log(curr.close / prev.close) / Math.sqrt(dtHours));
    }
  }
  if (normalizedRets.length < 2) return 0;
  const mean = normalizedRets.reduce((a, b) => a + b, 0) / normalizedRets.length;
  const variance = normalizedRets.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (normalizedRets.length - 1);
  return Math.sqrt(Math.max(0, variance) * 8760) * 100;
}

export function estimateHorizonFeeUsd(
  capitalUsd: number,
  poolReserveUsd: number,
  volume24hUsd: number,
  feeBps: number,
  horizonDays: number,
  timeInRangeFrac: number,
  capitalEfficiencyMultiplier: number,
  activeLiquidityShare: number
): number {
  if (
    !Number.isFinite(activeLiquidityShare) ||
    poolReserveUsd <= 0 ||
    volume24hUsd <= 0 ||
    feeBps <= 0 ||
    capitalUsd <= 0 ||
    horizonDays <= 0 ||
    timeInRangeFrac <= 0
  ) {
    return 0;
  }
  const safeActiveShare = Math.max(0.1, Math.min(1.0, activeLiquidityShare));
  const effectiveMultiplier = Math.min(capitalEfficiencyMultiplier, 1 / safeActiveShare);
  const dailyPoolFeesUsd = volume24hUsd * (feeBps / 10_000);
  const myCapitalShare = capitalUsd / (poolReserveUsd + capitalUsd);
  return dailyPoolFeesUsd * myCapitalShare * effectiveMultiplier * timeInRangeFrac * horizonDays;
}

export interface ClmmPlanInput {
  poolAddress: string;
  capitalUsd: number;
  rangeLowerPct: number;
  rangeUpperPct: number;
  horizonDays: number;
  feeBpsOverride: number | null;
  activeLiquidityShare: number;
}

export async function runClmmPlan(input: ClmmPlanInput): Promise<ClmmPlanReport> {
  if (!isValidSolanaAddress(input.poolAddress)) {
    throw new Error("Invalid Solana pool address (expected valid Base58 public key)");
  }
  if (!Number.isFinite(input.capitalUsd) || input.capitalUsd < 10 || input.capitalUsd > 100_000_000) {
    throw new Error("capitalUsd must be between 10 and 100,000,000");
  }
  if (!Number.isFinite(input.rangeLowerPct) || input.rangeLowerPct <= 0.5 || input.rangeLowerPct >= 95) {
    throw new Error("rangeLowerPct must be between 0.5 and 95");
  }
  if (!Number.isFinite(input.rangeUpperPct) || input.rangeUpperPct <= 0.5 || input.rangeUpperPct > 500) {
    throw new Error("rangeUpperPct must be between 0.5 and 500");
  }
  if (!Number.isFinite(input.horizonDays) || input.horizonDays < 1 || input.horizonDays > 90) {
    throw new Error("horizonDays must be between 1 and 90");
  }
  if (input.feeBpsOverride !== null && (!Number.isFinite(input.feeBpsOverride) || input.feeBpsOverride < 0.1 || input.feeBpsOverride > 500)) {
    throw new Error("feeBpsOverride must be between 0.1 and 500 bps");
  }
  if (!Number.isFinite(input.activeLiquidityShare) || input.activeLiquidityShare < 0.1 || input.activeLiquidityShare > 1.0) {
    throw new Error("activeLiquidityShare must be between 0.10 and 1.00");
  }

  const citations: DataCitation[] = [];
  const { pool, citation: poolCit } = await fetchSolanaPoolByAddress(input.poolAddress);
  citations.push(poolCit);

  // Match OHLCV granularity strictly to requested horizon: hourly for <=10d, daily for 11..90d
  const useDaily = input.horizonDays > 10;
  const ohlcvTf: "hour" | "day" = useDaily ? "day" : "hour";
  const requestedBars = useDaily ? Math.ceil(input.horizonDays) + 1 : Math.ceil(input.horizonDays * 24) + 1;

  // Run CLMM ticks/range strictly in pool-native quote/base price units (&currency=token)
  const [ohlcvRes, onchainRes, pairSearchRes] = await Promise.all([
    fetchPoolOhlcv(pool.address, ohlcvTf, Math.min(250, Math.max(24, requestedBars)), pool.baseMint, "token"),
    verifyPoolOnchain(pool.address, pool.baseMint, pool.quoteMint),
    searchSolanaPools(`${pool.baseSymbol} ${pool.quoteSymbol}`).catch(() => ({ pools: [] as PoolRecord[], citation: null })),
  ]);

  citations.push(ohlcvRes.citation, onchainRes.citation);
  if (pairSearchRes.citation) citations.push(pairSearchRes.citation);

  const matchPair = (cand: PoolRecord): boolean => {
    if (!cand.baseMint || !cand.quoteMint || !pool.baseMint || !pool.quoteMint) return false;
    return (
      (cand.baseMint === pool.baseMint && cand.quoteMint === pool.quoteMint) ||
      (cand.baseMint === pool.quoteMint && cand.quoteMint === pool.baseMint)
    );
  };

  let tokenPoolsRes: { pools: PoolRecord[]; citation: DataCitation | null } = { pools: [], citation: null };
  if (pairSearchRes.pools.filter(matchPair).length < 2 && pool.baseMint) {
    tokenPoolsRes = await fetchSolanaTokenPools(pool.baseMint).catch(() => ({ pools: [] as PoolRecord[], citation: null }));
    if (tokenPoolsRes.citation) citations.push(tokenPoolsRes.citation);
  }

  // Slice to exact requested horizon window so fees and IL share the identical replay span
  const allBars = ohlcvRes.bars;
  const bars = allBars.length > requestedBars ? allBars.slice(-requestedBars) : allBars;
  if (bars.length < 6) {
    throw new Error("Insufficient CoinGecko historical OHLCV bars for this pool (need at least 6 bars)");
  }

  const firstBar = bars[0]!;
  const latestBar = bars[bars.length - 1]!;
  const windowHours = Math.max(1, (latestBar.timestampSec - firstBar.timestampSec) / 3600);
  const actualReplayDays = windowHours / 24;

  if (pool.quotePriceUsd === null || !Number.isFinite(pool.quotePriceUsd) || pool.quotePriceUsd <= 0) {
    throw new Error("Missing live quote token USD price from CoinGecko; refusing to assume $1.00");
  }
  const quotePriceUsd = pool.quotePriceUsd;
  const quoteIsStable = quotePriceUsd >= 0.97 && quotePriceUsd <= 1.03;
  const spotPriceQuote =
    pool.basePriceUsd && pool.basePriceUsd > 0 && quotePriceUsd > 0
      ? pool.basePriceUsd / quotePriceUsd
      : latestBar.close;

  const lowerPriceQuote = spotPriceQuote * (1 - input.rangeLowerPct / 100);
  const upperPriceQuote = spotPriceQuote * (1 + input.rangeUpperPct / 100);
  const capitalQuote = input.capitalUsd / quotePriceUsd;

  const pos = computeClmmInitialPosition(capitalQuote, spotPriceQuote, lowerPriceQuote, upperPriceQuote);

  // Historical replay centered on window start price in pool-native quote/base ratio
  const histStartQuote = firstBar.close;
  const histLowerQuote = histStartQuote * (1 - input.rangeLowerPct / 100);
  const histUpperQuote = histStartQuote * (1 + input.rangeUpperPct / 100);
  const histPos = computeClmmInitialPosition(capitalQuote, histStartQuote, histLowerQuote, histUpperQuote);

  let inRangeBars = 0;
  let minPriceQuote = Infinity;
  let maxPriceQuote = 0;
  for (const b of bars) {
    if (b.low < minPriceQuote) minPriceQuote = b.low;
    if (b.high > maxPriceQuote) maxPriceQuote = b.high;
    if (b.close >= histLowerQuote && b.close <= histUpperQuote) {
      inRangeBars++;
    }
  }
  const timeInRangeFrac = inRangeBars / bars.length;
  const timeInRangePct = timeInRangeFrac * 100;
  const realizedEval = evaluateClmmAtPrice(histPos, histLowerQuote, histUpperQuote, latestBar.close, quotePriceUsd);

  const activeFeeBps = input.feeBpsOverride !== null ? input.feeBpsOverride : pool.feeBps;
  const effectiveReserve = pool.reserveUsd && pool.reserveUsd > 0 ? pool.reserveUsd : 0;
  const effectiveVol24h = pool.volume24hUsd && pool.volume24hUsd > 0 ? pool.volume24hUsd : 0;

  // Match fee horizon strictly to actualReplayDays (and suppress fake fees on spoofed-TVL pools)
  const estFeeIncomeUsd = pool.spoofedTvlFlag
    ? 0
    : estimateHorizonFeeUsd(
        input.capitalUsd,
        effectiveReserve,
        effectiveVol24h,
        activeFeeBps,
        actualReplayDays,
        timeInRangeFrac,
        pos.capitalEfficiencyMultiplier,
        input.activeLiquidityShare
      );

  const realizedIlUsd = realizedEval.ilUsd;
  const netPnlVsHodlUsd = estFeeIncomeUsd + realizedIlUsd;
  const netPnlVsInitialUsd = realizedEval.lpValueUsd - input.capitalUsd + estFeeIncomeUsd;

  let breakevenDailyTurnover: number | null = null;
  if (!pool.spoofedTvlFlag && Math.abs(realizedIlUsd) > 1e-6 && activeFeeBps > 0 && timeInRangeFrac > 0 && effectiveReserve > 0) {
    const safeShare = Math.max(0.1, Math.min(1.0, input.activeLiquidityShare));
    const effMult = Math.min(pos.capitalEfficiencyMultiplier, 1 / safeShare);
    const feeRate = activeFeeBps / 10_000;
    const capShare = input.capitalUsd / (effectiveReserve + input.capitalUsd);
    const denom = feeRate * capShare * effMult * timeInRangeFrac * actualReplayDays * effectiveReserve;
    if (denom > 0) {
      breakevenDailyTurnover = Math.abs(realizedIlUsd) / denom;
    }
  }

  // Dynamically span full [min(0.5*spot, 0.8*lower), max(1.65*spot, 1.2*upper)] so wide ranges never flatten into a chord
  const curveMin = Math.max(1e-12, Math.min(spotPriceQuote * 0.5, lowerPriceQuote * 0.8));
  const curveMax = Math.max(spotPriceQuote * 1.65, upperPriceQuote * 1.2);
  const priceSet = new Set<number>();
  const steps = 28;
  for (let i = 0; i <= steps; i++) {
    priceSet.add(curveMin + ((curveMax - curveMin) * i) / steps);
  }
  priceSet.add(lowerPriceQuote);
  priceSet.add(spotPriceQuote);
  priceSet.add(upperPriceQuote);
  const sortedPrices = Array.from(priceSet)
    .filter((p) => p > 0 && Number.isFinite(p))
    .sort((a, b) => a - b);

  const payoffCurve: ClmmCurvePoint[] = sortedPrices.map((pQuote) => {
    const ev = evaluateClmmAtPrice(pos, lowerPriceQuote, upperPriceQuote, pQuote, quotePriceUsd);
    return {
      price: pQuote * quotePriceUsd,
      priceChangePct: ((pQuote - spotPriceQuote) / spotPriceQuote) * 100,
      lpValueUsd: ev.lpValueUsd,
      hodlValueUsd: ev.hodlValueUsd,
      ilUsd: ev.ilUsd,
      ilPct: ev.ilPct,
      netWithEstFeesUsd: ev.lpValueUsd + estFeeIncomeUsd,
    };
  });

  // Multi-DEX peer comparison: strictly match same canonical token pair (base+quote in either order)
  const combinedPeers = [...pairSearchRes.pools, ...tokenPoolsRes.pools];
  const samePairPeers = combinedPeers.filter((cand) => {
    if (!cand.baseMint || !cand.quoteMint || !pool.baseMint || !pool.quoteMint) return false;
    return (
      (cand.baseMint === pool.baseMint && cand.quoteMint === pool.quoteMint) ||
      (cand.baseMint === pool.quoteMint && cand.quoteMint === pool.baseMint)
    );
  });
  const seenAddr = new Set<string>();
  const allPeers: PoolRecord[] = [];
  for (const cand of [pool, ...samePairPeers]) {
    if (!cand.address || seenAddr.has(cand.address)) continue;
    seenAddr.add(cand.address);
    allPeers.push(cand);
  }
  allPeers.sort((a, b) => {
    if (a.address === pool.address) return -1;
    if (b.address === pool.address) return 1;
    if (a.spoofedTvlFlag !== b.spoofedTvlFlag) return a.spoofedTvlFlag ? 1 : -1;
    return (b.volume24hUsd || 0) - (a.volume24hUsd || 0);
  });

  const multiDexComparison: ClmmPoolComparison[] = allPeers.slice(0, 8).map((cand) => {
    const res = cand.reserveUsd || 0;
    const vol = cand.volume24hUsd || 0;
    const turnover = res > 0 ? vol / res : 0;
    const estHorizon = cand.spoofedTvlFlag
      ? 0
      : estimateHorizonFeeUsd(
          input.capitalUsd,
          res,
          vol,
          cand.feeBps,
          actualReplayDays,
          timeInRangeFrac,
          pos.capitalEfficiencyMultiplier,
          input.activeLiquidityShare
        );
    const estDailyYield = input.capitalUsd > 0 && actualReplayDays > 0 ? (estHorizon / actualReplayDays / input.capitalUsd) * 100 : 0;
    return {
      poolAddress: cand.address,
      name: cand.name,
      dexId: cand.dexId,
      reserveUsd: res,
      volume24hUsd: vol,
      dailyTurnover: turnover,
      feeBps: cand.feeBps,
      feeSource: cand.feeSource,
      estDailyFeeYieldPct: estDailyYield,
      estHorizonFeeUsd: estHorizon,
      spoofedTvlFlag: cand.spoofedTvlFlag,
      spoofedTvlReason: cand.spoofedTvlReason,
    };
  });

  const riskFlags: RiskFlag[] = [];
  if (pool.spoofedTvlFlag) {
    riskFlags.push({
      code: "SPOOFED_TVL_ANOMALY",
      severity: "CRITICAL",
      title: "Suspicious / Spoofed Pool TVL Detected",
      detail: pool.spoofedTvlReason || "Reported pool TVL fails volume/depth sanity check; projected fees suppressed to $0.",
    });
  }
  if (!quoteIsStable) {
    riskFlags.push({
      code: "VOLATILE_QUOTE_ASSET",
      severity: "INFO",
      title: `Non-Stable Quote Asset (${pool.quoteSymbol} ≈ $${quotePriceUsd.toFixed(4)})`,
      detail: `CLMM range bounds, time-in-range, and IL are computed strictly in native ${pool.baseSymbol}/${pool.quoteSymbol} pool price ratio; USD figures scale linearly with ${pool.quoteSymbol} USD value.`,
    });
  }
  if (!onchainRes.onchain.existsOnChain) {
    riskFlags.push({
      code: "POOL_UNVERIFIED_ONCHAIN",
      severity: "CRITICAL",
      title: "Pool Account Not Confirmed on Solana Mainnet RPC",
      detail: onchainRes.onchain.error || "Could not verify pool program owner on-chain.",
    });
  } else {
    riskFlags.push({
      code: "POOL_VERIFIED_ONCHAIN",
      severity: "PASS",
      title: `Verified ${onchainRes.onchain.dexProgramLabel} Account`,
      detail: `Owner program ${onchainRes.onchain.ownerProgram} confirmed live via ${onchainRes.onchain.rpcEndpointHost}.`,
    });
  }
  if (effectiveReserve > 0 && effectiveReserve < 100_000) {
    riskFlags.push({
      code: "THIN_POOL_LIQUIDITY",
      severity: "WARN",
      title: "Thin Pool Liquidity (< $100k TVL)",
      detail: `Live TVL is $${effectiveReserve.toFixed(0)}. Adding $${input.capitalUsd.toFixed(0)} causes material pool-share dilution and slippage sensitivity.`,
    });
  }
  if (timeInRangePct < 55) {
    riskFlags.push({
      code: "HIGH_OUT_OF_RANGE_RISK",
      severity: "WARN",
      title: `Narrow Range Spent Only ${timeInRangePct.toFixed(1)}% Time In Range`,
      detail: `Across ${bars.length} ${ohlcvTf} bars (${actualReplayDays.toFixed(1)}d), price exited [-${input.rangeLowerPct}%, +${input.rangeUpperPct}%] frequently, halting fee accrual.`,
    });
  }
  if (netPnlVsHodlUsd < 0) {
    riskFlags.push({
      code: "IL_EXCEEDS_ESTIMATED_FEES",
      severity: "WARN",
      title: "Historical Impermanent Loss Exceeded Projected Fees",
      detail: `Estimated fees ($${estFeeIncomeUsd.toFixed(2)}) did not cover realized concentrated IL ($${realizedIlUsd.toFixed(2)}) over the ${actualReplayDays.toFixed(1)}-day replayed window.`,
    });
  }

  const annVolPct = computeAnnualizedVolatilityPct(bars);
  const generatedAt = new Date().toISOString();
  const payloadForHash = {
    poolAddress: pool.address,
    capitalUsd: input.capitalUsd,
    horizonDays: input.horizonDays,
    feeBpsOverride: input.feeBpsOverride,
    activeLiquidityShare: input.activeLiquidityShare,
    lowerPriceQuote: Number(lowerPriceQuote.toFixed(8)),
    upperPriceQuote: Number(upperPriceQuote.toFixed(8)),
    actualReplayDays: Number(actualReplayDays.toFixed(2)),
    timeInRangePct: Number(timeInRangePct.toFixed(2)),
    estFeeIncomeUsd: Number(estFeeIncomeUsd.toFixed(2)),
    realizedIlUsd: Number(realizedIlUsd.toFixed(2)),
    barsAnalyzed: bars.length,
  };
  const reportHash = crypto.createHash("sha256").update(JSON.stringify(payloadForHash)).digest("hex");

  return {
    generatedAt,
    reportHash,
    input: { ...input },
    pool,
    onchain: onchainRes.onchain,
    position: {
      priceUnit: `${pool.quoteSymbol} per ${pool.baseSymbol}`,
      quoteIsStable,
      quotePriceUsd,
      spotPriceQuote,
      lowerPriceQuote,
      upperPriceQuote,
      spotPriceUsd: spotPriceQuote * quotePriceUsd,
      lowerPriceUsd: lowerPriceQuote * quotePriceUsd,
      upperPriceUsd: upperPriceQuote * quotePriceUsd,
      virtualLiquidityL: pos.virtualLiquidityL,
      capitalEfficiencyMultiplier: pos.capitalEfficiencyMultiplier,
      initialBaseUnits: pos.initialBaseUnits,
      initialQuoteUnits: pos.initialQuoteUnits,
      initialQuoteUsd: pos.initialQuoteUnits * quotePriceUsd,
      initialBaseSharePct: pos.initialBaseSharePct,
      initialQuoteSharePct: pos.initialQuoteSharePct,
    },
    historicalReplay: {
      barsAnalyzed: bars.length,
      windowHours,
      actualReplayDays,
      startPriceUsd: histStartQuote * quotePriceUsd,
      endPriceUsd: latestBar.close * quotePriceUsd,
      minPriceUsd: minPriceQuote * quotePriceUsd,
      maxPriceUsd: maxPriceQuote * quotePriceUsd,
      annualizedVolatilityPct: annVolPct,
      timeInRangePct,
      inRangeBars,
      estFeeIncomeUsd,
      realizedIlUsd,
      realizedIlPct: realizedEval.ilPct,
      netPnlVsHodlUsd,
      netPnlVsInitialUsd,
      breakevenDailyTurnover,
    },
    payoffCurve,
    multiDexComparison,
    riskFlags,
    assumptions: [
      `Fee tier: ${activeFeeBps} bps (${input.feeBpsOverride !== null ? "user override" : pool.feeSource.replace(/_/g, " ")}).`,
      `Concentration fee boost capped at min(E=${pos.capitalEfficiencyMultiplier.toFixed(2)}x, 1/activeLiquidityShare=${(1 / input.activeLiquidityShare).toFixed(2)}x) to reflect competing concentrated LPs.`,
      `Replay span matched strictly to ${actualReplayDays.toFixed(1)} days (${bars.length} real CoinGecko ${ohlcvTf} bars in native ${pool.baseSymbol}/${pool.quoteSymbol} pool price ratio) for both fee projection and realized IL.`,
      "Impermanent loss is computed with exact Uniswap v3 / Raydium CLMM / Orca Whirlpool piecewise liquidity math relative to holding the exact initial two-sided deposit basket without rebalancing.",
    ],
    citations,
  };
}
