import type { DataCitation } from "../types.js";
import { safeHostname } from "./coingecko.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_MINT_MAP: Record<string, { mint: string; decimals: number; label: string }> = {
  SOL: { mint: "So11111111111111111111111111111111111111112", decimals: 9, label: "SOL (Wrapped SOL)" },
  BTC: { mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh", decimals: 8, label: "WBTC (Wormhole Solana)" },
  ETH: { mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", decimals: 8, label: "WETH (Wormhole Solana)" },
  JUP: { mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals: 6, label: "JUP" },
};

export interface JupiterSpotQuote {
  supported: boolean;
  executionPriceUsd: number | null;
  priceImpactBps: number | null;
  routeLabel: string | null;
  citation: DataCitation | null;
}

export async function fetchJupiterSpotEntryQuote(assetSymbol: string, notionalUsd = 10_000): Promise<JupiterSpotQuote> {
  const entry = SOLANA_MINT_MAP[assetSymbol.toUpperCase()];
  if (!entry) {
    return { supported: false, executionPriceUsd: null, priceImpactBps: null, routeLabel: null, citation: null };
  }
  const amountAtomic = Math.max(1_000_000, Math.round(notionalUsd * 1e6));
  const url = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC_MINT}&outputMint=${entry.mint}&amount=${amountAtomic}&slippageBps=50`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "SolBasis-Quant/1.0" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      return { supported: true, executionPriceUsd: null, priceImpactBps: null, routeLabel: null, citation: null };
    }
    const q = (await resp.json()) as {
      outAmount?: string;
      priceImpactPct?: string;
      routePlan?: Array<{ swapInfo?: { label?: string } }>;
    };
    const outAtomic = Number(q.outAmount || "0");
    if (!Number.isFinite(outAtomic) || outAtomic <= 0) {
      return { supported: true, executionPriceUsd: null, priceImpactBps: null, routeLabel: null, citation: null };
    }
    const outTokens = outAtomic / 10 ** entry.decimals;
    const executionPriceUsd = notionalUsd / outTokens;
    const impactPct = Number(q.priceImpactPct);
    const priceImpactBps = Number.isFinite(impactPct) ? Math.abs(impactPct) * 10_000 : null;
    const labels = (q.routePlan || [])
      .map((r) => r.swapInfo?.label)
      .filter((s): s is string => Boolean(s));

    return {
      supported: true,
      executionPriceUsd,
      priceImpactBps,
      routeLabel: labels.length > 0 ? Array.from(new Set(labels)).join(" -> ") : "Jupiter Aggregator",
      citation: {
        id: "JUP-SPOT",
        source: "Jupiter Swap v1",
        endpoint: `${safeHostname(url)}/swap/v1/quote`,
        observedAt: new Date().toISOString(),
      },
    };
  } catch {
    return { supported: true, executionPriceUsd: null, priceImpactBps: null, routeLabel: null, citation: null };
  } finally {
    clearTimeout(timer);
  }
}
