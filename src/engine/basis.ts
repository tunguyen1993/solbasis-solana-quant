import crypto from "node:crypto";
import { fetchDerivativesTickers, fetchSimplePrices } from "../clients/coingecko.js";
import { fetchJupiterSpotEntryQuote } from "../clients/jupiter.js";
import type { BasisMonitorReport, DataCitation, DerivativeVenueRow, RiskFlag } from "../types.js";

const ONE_HOUR_VENUES = ["hyperliquid", "dydx", "drift", "aevo", "vertex", "backpack", "paradex", "kraken"];
const EIGHT_HOUR_VENUES = ["binance", "okx", "bybit", "gate", "bitget", "kucoin", "htx", "mexc", "deribit", "kcex", "toobit", "bingx", "xt.com", "coinw", "tapbit"];

const ASSET_COINGECKO_ID: Record<string, string> = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  HYPE: "hyperliquid",
  JUP: "jupiter-exchange-solana",
  XAU: "tether-gold",
};

const COMMODITY_ASSETS = new Set(["XAU", "XAG", "CL", "WTI", "BRENT"]);
const EQUITY_ASSETS = new Set(["NVDA", "TSLA", "AAPL", "MSTR", "MSFT", "SKHYNIX", "AMZN", "META", "GOOG", "COIN", "SPY", "QQQ"]);

export function resolveVenueFundingCadence(marketName: string): { intervalHours: number; cadenceSource: "venue_verified_1h" | "venue_default_8h" | "default_8h_assumed" } {
  const m = marketName.toLowerCase();
  if (ONE_HOUR_VENUES.some((v) => m.includes(v))) {
    return { intervalHours: 1, cadenceSource: "venue_verified_1h" };
  }
  if (EIGHT_HOUR_VENUES.some((v) => m.includes(v))) {
    return { intervalHours: 8, cadenceSource: "venue_default_8h" };
  }
  return { intervalHours: 8, cadenceSource: "default_8h_assumed" };
}

export function classifyDerivativeAsset(indexId: string): "crypto" | "commodity_rwa" | "equity_rwa" {
  const up = indexId.toUpperCase();
  if (COMMODITY_ASSETS.has(up)) return "commodity_rwa";
  if (EQUITY_ASSETS.has(up)) return "equity_rwa";
  return "crypto";
}

export function computeAnnualizedFundingPct(rawFundingPct: number, intervalHours: number): number {
  if (!Number.isFinite(rawFundingPct) || !Number.isFinite(intervalHours) || intervalHours <= 0) return 0;
  return rawFundingPct * (8760 / intervalHours);
}

export function computeSignedShortPerpCarryApr(annualizedFundingPct: number, annualizedCarryFrictionPct: number): number {
  if (!Number.isFinite(annualizedFundingPct) || !Number.isFinite(annualizedCarryFrictionPct)) return 0;
  // Long-spot / short-perp cash-and-carry: positive funding is earned by shorts, negative funding is paid by shorts.
  return annualizedFundingPct - annualizedCarryFrictionPct;
}

export async function runBasisMonitor(assetFilterRaw = "SOL", takerRoundTripBps = 10): Promise<BasisMonitorReport> {
  const assetFilter = (assetFilterRaw || "SOL").trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,16}$/.test(assetFilter)) {
    throw new Error("Invalid asset filter symbol");
  }
  if (!Number.isFinite(takerRoundTripBps) || takerRoundTripBps < 0 || takerRoundTripBps > 300) {
    throw new Error("takerRoundTripBps must be between 0 and 300");
  }

  const citations: DataCitation[] = [];
  const cgId = ASSET_COINGECKO_ID[assetFilter];
  const [derivRes, spotRes, jupQuote] = await Promise.all([
    fetchDerivativesTickers(),
    cgId ? fetchSimplePrices([cgId]).catch(() => null) : Promise.resolve(null),
    assetFilter === "ALL" ? Promise.resolve(null) : fetchJupiterSpotEntryQuote(assetFilter, 10_000).catch(() => null),
  ]);
  citations.push(derivRes.citation);
  if (spotRes) citations.push(spotRes.citation);
  if (jupQuote?.citation) citations.push(jupQuote.citation);

  const coingeckoSpotUsd = cgId && spotRes ? spotRes.prices[cgId] ?? null : null;
  const jupSpotImpactBps = jupQuote?.priceImpactBps ?? 0;

  const perps = derivRes.tickers.filter((t) => {
    if (String(t.contract_type || "").toLowerCase() !== "perpetual") return false;
    const idx = String(t.index_id || "").toUpperCase();
    if (!idx) return false;
    if (assetFilter !== "ALL" && idx !== assetFilter) return false;
    const px = Number(t.price);
    return Number.isFinite(px) && px > 0;
  });

  // Amortize round-trip perp taker fees + round-trip (2x) Solana spot leg impact over 30-day carry holding horizon
  const totalEntryExitBps = takerRoundTripBps + 2 * (jupSpotImpactBps || 0);
  const annualizedCarryFrictionPct = (totalEntryExitBps / 100) * (365 / 30);

  const venues: DerivativeVenueRow[] = perps.map((t) => {
    const idx = String(t.index_id || "").toUpperCase();
    const perpPx = Number(t.price);
    const hasIndex = typeof t.index === "number" && Number.isFinite(t.index) && t.index > 0;
    const indexPx = hasIndex ? (t.index as number) : coingeckoSpotUsd || perpPx;
    // Standard crypto perp basis convention: >0 = perp trades at premium (contango), <0 = discount (backwardation).
    // Note: CoinGecko t.basis uses commodity sign (spot - perp)/perp, so compute directly from perp & index when available.
    const basisPct =
      hasIndex || (coingeckoSpotUsd !== null && coingeckoSpotUsd > 0)
        ? ((perpPx - indexPx) / indexPx) * 100
        : typeof t.basis === "number" && Number.isFinite(t.basis)
        ? -t.basis
        : 0;
    const rawFundingPct = typeof t.funding_rate === "number" && Number.isFinite(t.funding_rate) ? t.funding_rate : 0;
    const { intervalHours, cadenceSource } = resolveVenueFundingCadence(t.market || "");
    const annFundingPct = computeAnnualizedFundingPct(rawFundingPct, intervalHours);
    const oi = typeof t.open_interest === "number" && Number.isFinite(t.open_interest) ? t.open_interest : 0;
    const vol = typeof t.volume_24h === "number" && Number.isFinite(t.volume_24h) ? t.volume_24h : 0;
    const estCarryNetAprPct = computeSignedShortPerpCarryApr(annFundingPct, annualizedCarryFrictionPct);
    const crowdingFlag = Math.abs(annFundingPct) >= 20 || (oi >= 250_000_000 && Math.abs(basisPct) >= 0.15);

    return {
      market: String(t.market || "Unknown Venue"),
      symbol: String(t.symbol || idx),
      indexId: idx,
      assetClass: classifyDerivativeAsset(idx),
      perpPriceUsd: perpPx,
      indexPriceUsd: indexPx,
      basisPct,
      basisBps: basisPct * 100,
      rawFundingPct,
      fundingRateUnit: "pct_per_interval",
      fundingIntervalHours: intervalHours,
      cadenceSource,
      annualizedFundingPct: annFundingPct,
      openInterestUsd: oi,
      volume24hUsd: vol,
      estCarryNetAprPct,
      crowdingFlag,
    };
  });

  venues.sort((a, b) => b.openInterestUsd - a.openInterestUsd);

  const annList = venues.map((v) => v.annualizedFundingPct);
  const basisList = venues.map((v) => v.basisBps);
  const meanAnn = annList.length ? annList.reduce((a, b) => a + b, 0) / annList.length : 0;
  const maxAnn = annList.length ? Math.max(...annList) : 0;
  const minAnn = annList.length ? Math.min(...annList) : 0;
  const meanBasis = basisList.length ? basisList.reduce((a, b) => a + b, 0) / basisList.length : 0;
  const totalOi = venues.reduce((a, v) => a + v.openInterestUsd, 0);
  const highCarryCount = venues.filter((v) => v.estCarryNetAprPct > 5).length;

  const riskFlags: RiskFlag[] = [];
  if (venues.length === 0) {
    riskFlags.push({
      code: "NO_LIVE_PERP_VENUES",
      severity: "WARN",
      title: `No Active Perpetual Venues Found for ${assetFilter}`,
      detail: "Try SOL, BTC, ETH, HYPE, XAU (Gold), NVDA (Tokenized Stock), or ALL.",
    });
  } else {
    if (maxAnn - minAnn > 15) {
      riskFlags.push({
        code: "CROSS_VENUE_FUNDING_DIVERGENCE",
        severity: "INFO",
        title: `Cross-Venue Funding Spread Reached ${(maxAnn - minAnn).toFixed(2)}% APR`,
        detail: `Highest annualized funding (${maxAnn.toFixed(2)}%) vs lowest (${minAnn.toFixed(2)}%) creates a funding-rate divergence signal.`,
      });
    }
    if (meanAnn < 0) {
      riskFlags.push({
        code: "NEGATIVE_FUNDING_REGIME",
        severity: "WARN",
        title: `Negative Average Funding (${meanAnn.toFixed(2)}% APR)`,
        detail: "Short-perp cash-and-carry pays funding rather than earning it; shorts are paying longs.",
      });
    }
    const crowded = venues.filter((v) => v.crowdingFlag);
    if (crowded.length > 0) {
      riskFlags.push({
        code: "CROWDING_OR_BASIS_STRESS",
        severity: "WARN",
        title: `${crowded.length} Venue(s) Flagged for Crowded OI / Basis Stress`,
        detail: `Venues: ${crowded.slice(0, 3).map((c) => c.market).join(", ")}.`,
      });
    }
    if (jupQuote?.executionPriceUsd && coingeckoSpotUsd) {
      const spotDiffBps = ((jupQuote.executionPriceUsd - coingeckoSpotUsd) / coingeckoSpotUsd) * 10_000;
      riskFlags.push({
        code: "SOLANA_SPOT_LEG_VERIFIED",
        severity: Math.abs(spotDiffBps) > 50 ? "WARN" : "PASS",
        title: `Solana Jupiter $10k Spot Leg: ${spotDiffBps >= 0 ? "+" : ""}${spotDiffBps.toFixed(1)} bps vs CoinGecko`,
        detail: `Executable $10k USDC->${assetFilter} quote via ${jupQuote.routeLabel || "Jupiter"} at $${jupQuote.executionPriceUsd.toFixed(4)} (price impact ${(jupQuote.priceImpactBps ?? 0).toFixed(1)} bps).`,
      });
    }
  }

  const generatedAt = new Date().toISOString();
  const reportHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        assetFilter,
        venuesAnalyzed: venues.length,
        meanAnn: Number(meanAnn.toFixed(3)),
        meanBasis: Number(meanBasis.toFixed(2)),
        totalOi: Math.round(totalOi),
      })
    )
    .digest("hex");

  return {
    generatedAt,
    reportHash,
    assetFilter,
    takerRoundTripBps,
    spotReference: {
      asset: assetFilter,
      coingeckoSpotUsd,
      jupiterSpotSolanaUsd: jupQuote?.executionPriceUsd ?? null,
      jupiterSpotImpactBps: jupQuote?.priceImpactBps ?? null,
      jupiterRouteLabel: jupQuote?.routeLabel ?? null,
    },
    summary: {
      venuesAnalyzed: venues.length,
      meanAnnualizedFundingPct: meanAnn,
      maxAnnualizedFundingPct: maxAnn,
      minAnnualizedFundingPct: minAnn,
      fundingDispersionPct: maxAnn - minAnn,
      meanBasisBps: meanBasis,
      totalOpenInterestUsd: totalOi,
      highCarryVenuesCount: highCarryCount,
    },
    venues: venues.slice(0, 25),
    riskFlags,
    citations,
  };
}
