import crypto from "node:crypto";
import { fetchPoolOhlcv, fetchPoolTrades, fetchSolanaPoolByAddress } from "../clients/coingecko.js";
import { isValidSolanaAddress, verifyPoolOnchain, verifySampleTransactionsOnchain } from "../clients/solana.js";
import type { DataCitation, ExecutionBucket, ExecutionQualityReport, ExecutionTradeRow, OhlcvBar, RiskFlag } from "../types.js";

function quantile(sortedAsc: number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = (sortedAsc.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo]!;
  return sortedAsc[lo]! + (sortedAsc[hi]! - sortedAsc[lo]!) * (idx - lo);
}

/**
 * Matches the strictly PRIOR 1-minute candle close (`b.timestampSec < containingTs`,
 * within 15 minutes before the trade) as an uncontaminated pre-trade arrival price.
 * Never includes the trade's own candle (avoiding self-referential 0 bps on thin pools)
 * and never uses any future candle after the trade.
 */
export function findPriorArrivalBenchmark(bars: OhlcvBar[], tradeTsSec: number): number | null {
  if (bars.length === 0 || !Number.isFinite(tradeTsSec) || tradeTsSec <= 0) return null;
  const containingTs = Math.floor(tradeTsSec / 60) * 60;
  let bestBar: OhlcvBar | null = null;
  for (const b of bars) {
    if (b.timestampSec < containingTs && containingTs - b.timestampSec <= 900) {
      if (!bestBar || b.timestampSec > bestBar.timestampSec) {
        bestBar = b;
      }
    }
  }
  return bestBar ? bestBar.close : null;
}

export async function runExecutionQualityAudit(poolAddress: string, walletFilterRaw: string | null = null): Promise<ExecutionQualityReport> {
  if (!isValidSolanaAddress(poolAddress)) {
    throw new Error("Invalid Solana pool address");
  }
  const walletFilter = walletFilterRaw && walletFilterRaw.trim() ? walletFilterRaw.trim() : null;
  if (walletFilter && !isValidSolanaAddress(walletFilter)) {
    throw new Error("Invalid Solana wallet filter address");
  }

  const citations: DataCitation[] = [];
  const { pool, citation: poolCit } = await fetchSolanaPoolByAddress(poolAddress);
  citations.push(poolCit);

  // Use currency=token (pool-native quote/base ratio) so native SOL USD oracle rounding never masks real DEX fill slippage
  const [tradesRes, minuteBarsRes, onchainRes] = await Promise.all([
    fetchPoolTrades(pool.address),
    fetchPoolOhlcv(pool.address, "minute", 180, pool.baseMint, "token").catch(() => ({ bars: [] as OhlcvBar[], citation: null })),
    verifyPoolOnchain(pool.address, pool.baseMint, pool.quoteMint),
  ]);
  citations.push(tradesRes.citation, onchainRes.citation);
  if (minuteBarsRes.citation) citations.push(minuteBarsRes.citation);

  const rawFiltered = walletFilter
    ? tradesRes.trades.filter((t) => t.maker === walletFilter)
    : tradesRes.trades;

  const quoteUsd = pool.quotePriceUsd && pool.quotePriceUsd > 0 ? pool.quotePriceUsd : 1;

  interface Enriched {
    txHash: string;
    blockNumber: number;
    blockTimestamp: string;
    tsSec: number;
    maker: string;
    side: "buy" | "sell";
    volumeUsd: number;
    impliedRatioQuotePerBase: number;
    impliedPriceUsd: number;
    isAnomalous: boolean;
  }

  const enriched: Enriched[] = [];
  for (const t of rawFiltered) {
    // Derive side strictly from on-chain mint direction when available
    const side: "buy" | "sell" =
      t.toTokenAddress === pool.baseMint
        ? "buy"
        : t.fromTokenAddress === pool.baseMint
        ? "sell"
        : t.kind;

    // Exact on-chain execution fill ratio in quote-tokens per 1 base-token
    let ratio: number | null = null;
    if (side === "buy" && t.toTokenAmount > 0 && t.fromTokenAmount > 0) {
      ratio = t.fromTokenAmount / t.toTokenAmount;
    } else if (side === "sell" && t.fromTokenAmount > 0 && t.toTokenAmount > 0) {
      ratio = t.toTokenAmount / t.fromTokenAmount;
    }
    if (!ratio || !Number.isFinite(ratio) || ratio <= 0) continue;

    const tsMs = Date.parse(t.blockTimestamp);
    enriched.push({
      txHash: t.txHash,
      blockNumber: t.blockNumber,
      blockTimestamp: t.blockTimestamp,
      tsSec: Number.isFinite(tsMs) ? Math.floor(tsMs / 1000) : 0,
      maker: t.maker,
      side,
      volumeUsd: t.volumeUsd,
      impliedRatioQuotePerBase: ratio,
      impliedPriceUsd: ratio * quoteUsd,
      isAnomalous: t.isAnomalous,
    });
  }

  const totalVolumeUsd = enriched.reduce((a, t) => a + t.volumeUsd, 0);
  const vwapPriceUsd =
    totalVolumeUsd > 0
      ? enriched.reduce((a, t) => a + t.impliedPriceUsd * t.volumeUsd, 0) / totalVolumeUsd
      : pool.basePriceUsd || 0;

  const topByVol = [...enriched].sort((a, b) => b.volumeUsd - a.volumeUsd).slice(0, 3);
  const rpcChecks = await verifySampleTransactionsOnchain(
    topByVol.map((t) => t.txHash),
    3
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const independentPoolRatio =
    pool.basePriceUsd && pool.basePriceUsd > 0 && quoteUsd > 0 ? pool.basePriceUsd / quoteUsd : null;

  const rows: ExecutionTradeRow[] = enriched.map((t) => {
    const priorCloseRatio = findPriorArrivalBenchmark(minuteBarsRes.bars, t.tsSec);
    let benchmarkRatio: number | null = null;
    let benchmarkSource: "minute_ohlc_mid" | "pool_spot_ref" | "unavailable" = "unavailable";

    if (priorCloseRatio !== null) {
      benchmarkRatio = priorCloseRatio;
      benchmarkSource = "minute_ohlc_mid";
    } else if (independentPoolRatio !== null && t.tsSec > 0 && Math.abs(nowSec - t.tsSec) <= 300) {
      benchmarkRatio = independentPoolRatio;
      benchmarkSource = "pool_spot_ref";
    }

    let slippageBps: number | null = null;
    let estimatedSlippageCostUsd: number | null = null;
    if (benchmarkRatio !== null && benchmarkRatio > 0) {
      // Scale-invariant slippage in native pool quote/base units: positive bps = trader got worse fill than mid
      const rawSlipBps =
        t.side === "buy"
          ? ((t.impliedRatioQuotePerBase - benchmarkRatio) / benchmarkRatio) * 10_000
          : ((benchmarkRatio - t.impliedRatioQuotePerBase) / benchmarkRatio) * 10_000;
      if (Number.isFinite(rawSlipBps)) {
        slippageBps = Math.max(-2000, Math.min(2000, rawSlipBps));
        estimatedSlippageCostUsd = slippageBps > 0 ? t.volumeUsd * (slippageBps / 10_000) : 0;
      }
    }

    return {
      txHash: t.txHash,
      blockNumber: t.blockNumber,
      blockTimestamp: t.blockTimestamp,
      maker: t.maker,
      side: t.side,
      volumeUsd: t.volumeUsd,
      impliedPriceUsd: t.impliedPriceUsd,
      benchmarkPriceUsd: benchmarkRatio !== null ? benchmarkRatio * quoteUsd : null,
      benchmarkSource,
      slippageBps,
      estimatedSlippageCostUsd,
      isAnomalous: t.isAnomalous || (slippageBps !== null && Math.abs(slippageBps) >= 150),
      onchainRpcCheck: rpcChecks.get(t.txHash) || null,
    };
  });

  const benchmarkedRows = rows.filter((r): r is ExecutionTradeRow & { slippageBps: number } => r.slippageBps !== null);
  const unbenchmarkedCount = rows.length - benchmarkedRows.length;
  const slipSorted = benchmarkedRows.map((r) => r.slippageBps).sort((a, b) => a - b);
  const medianSlippageBps = quantile(slipSorted, 0.5);
  const p90SlippageBps = quantile(slipSorted, 0.9);
  const totalHiddenSlippageUsd = benchmarkedRows.reduce((a, r) => a + (r.estimatedSlippageCostUsd || 0), 0);
  const anomalousTradesCount = rows.filter((r) => r.isAnomalous).length;

  const rpcVerified = Array.from(rpcChecks.values()).filter((v) => v.verified);
  const feeSamples = rpcVerified.map((v) => v.feeLamports).filter((n): n is number => n !== null);
  const cuSamples = rpcVerified.map((v) => v.computeUnits).filter((n): n is number => n !== null);

  const bucketDefs: Array<{ label: string; min: number; max: number }> = [
    { label: "< $500", min: 0, max: 500 },
    { label: "$500 – $5,000", min: 500, max: 5_000 },
    { label: "$5,000 – $25,000", min: 5_000, max: 25_000 },
    { label: "> $25,000", min: 25_000, max: Infinity },
  ];
  const sizeBuckets: ExecutionBucket[] = bucketDefs.map((bd) => {
    const group = rows.filter((r) => r.volumeUsd >= bd.min && r.volumeUsd < bd.max);
    const bench = group.filter((r): r is ExecutionTradeRow & { slippageBps: number } => r.slippageBps !== null);
    const s = bench.map((r) => r.slippageBps).sort((a, b) => a - b);
    return {
      label: bd.label,
      tradesCount: group.length,
      totalVolumeUsd: group.reduce((a, r) => a + r.volumeUsd, 0),
      medianSlippageBps: quantile(s, 0.5),
      meanSlippageBps: s.length ? s.reduce((a, x) => a + x, 0) / s.length : 0,
      totalSlippageCostUsd: bench.reduce((a, r) => a + (r.estimatedSlippageCostUsd || 0), 0),
    };
  });

  const riskFlags: RiskFlag[] = [];
  if (rows.length === 0) {
    riskFlags.push({
      code: "NO_MATCHING_TRADES",
      severity: "WARN",
      title: walletFilter ? "No Recent Pool Trades Found for Wallet Filter" : "No Recent Trades Returned",
      detail: walletFilter
        ? `Wallet ${walletFilter} had 0 fills in the latest ${tradesRes.trades.length} pool trades.`
        : "Pool returned zero active trades in CoinGecko's recent feed.",
    });
  } else {
    if (unbenchmarkedCount > 0) {
      riskFlags.push({
        code: "BENCHMARK_UNAVAILABLE",
        severity: "WARN",
        title: `${unbenchmarkedCount}/${rows.length} Fill(s) Lacked an Independent Contemporaneous Market Benchmark`,
        detail: "Excluded from slippage quantiles rather than falling back to self-referential trade VWAP.",
      });
    }
    if (benchmarkedRows.length > 0 && p90SlippageBps > 50) {
      riskFlags.push({
        code: "HIGH_TAIL_SLIPPAGE",
        severity: "WARN",
        title: `P90 Tail Execution Slippage Reached ${p90SlippageBps.toFixed(1)} bps`,
        detail: "10% of benchmarked fills paid >50 bps worse than contemporaneous 1m native pool mid-price; consider splitting large orders.",
      });
    } else if (benchmarkedRows.length > 0) {
      riskFlags.push({
        code: "TIGHT_EXECUTION_QUALITY",
        severity: "PASS",
        title: `Tight Median Fill Quality (${medianSlippageBps.toFixed(1)} bps median, ${p90SlippageBps.toFixed(1)} bps P90)`,
        detail: `Across ${benchmarkedRows.length} benchmarked fills ($${totalVolumeUsd.toFixed(0)} pool volume), fill ratios closely tracked contemporaneous 1m native pool mid-prices.`,
      });
    }
    if (anomalousTradesCount > 0) {
      riskFlags.push({
        code: "ANOMALOUS_OR_MEV_FILLS",
        severity: "WARN",
        title: `${anomalousTradesCount} Anomalous / High-Slippage Fill(s) Detected`,
        detail: "Flagged by CoinGecko is_anomalous or >=150 bps deviation from contemporaneous market price (possible sandwich/MEV or thin-tick sweep).",
      });
    }
  }

  const generatedAt = new Date().toISOString();
  const reportHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        pool: pool.address,
        walletFilter,
        tradesAnalyzed: rows.length,
        benchmarkedTradesCount: benchmarkedRows.length,
        medianSlippageBps: Number(medianSlippageBps.toFixed(2)),
        totalHiddenSlippageUsd: Number(totalHiddenSlippageUsd.toFixed(2)),
      })
    )
    .digest("hex");

  return {
    generatedAt,
    reportHash,
    pool,
    onchain: onchainRes.onchain,
    walletFilter,
    summary: {
      tradesAnalyzed: rows.length,
      benchmarkedTradesCount: benchmarkedRows.length,
      unbenchmarkedTradesCount: unbenchmarkedCount,
      buyCount: rows.filter((r) => r.side === "buy").length,
      sellCount: rows.filter((r) => r.side === "sell").length,
      totalVolumeUsd,
      vwapPriceUsd,
      medianSlippageBps,
      p90SlippageBps,
      totalHiddenSlippageUsd,
      anomalousTradesCount,
      rpcVerifiedSampleCount: rpcVerified.length,
      avgTxFeeLamports: feeSamples.length ? feeSamples.reduce((a, b) => a + b, 0) / feeSamples.length : null,
      avgComputeUnits: cuSamples.length ? cuSamples.reduce((a, b) => a + b, 0) / cuSamples.length : null,
    },
    sizeBuckets,
    trades: rows.slice(0, 60),
    riskFlags,
    citations,
  };
}
