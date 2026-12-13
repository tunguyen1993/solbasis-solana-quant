import type { DataCitation, OhlcvBar, PoolRecord } from "../types.js";

const DEFAULT_TIMEOUT_MS = 14_000;
const CACHE_TTL_MS = 90_000;

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
}

const responseCache = new Map<string, CacheEntry<unknown>>();
const inflightRequests = new Map<string, Promise<unknown>>();
let nextPublicSlotMs = 0;

async function waitPublicPacingSlot(cfg: CoinGeckoConfig): Promise<void> {
  if (cfg.plan === "pro") return;
  const now = Date.now();
  const waitUntil = Math.max(now, nextPublicSlotMs);
  nextPublicSlotMs = waitUntil + 650;
  const delta = waitUntil - now;
  if (delta > 0) {
    await new Promise((r) => setTimeout(r, delta));
  }
}

export interface CoinGeckoConfig {
  apiKey: string;
  plan: "public" | "demo" | "pro";
  coreBaseUrl: string;
  onchainBaseUrl: string;
}

export function getCoinGeckoConfig(): CoinGeckoConfig {
  const apiKey = (process.env.COINGECKO_API_KEY || "").trim();
  const rawPlan = (process.env.COINGECKO_PLAN || (apiKey ? "pro" : "public")).trim().toLowerCase();
  const plan: "public" | "demo" | "pro" =
    rawPlan === "pro" || rawPlan === "analyst" || rawPlan === "lite"
      ? "pro"
      : rawPlan === "demo"
      ? "demo"
      : "public";

  if (plan === "pro" && apiKey) {
    return {
      apiKey,
      plan: "pro",
      coreBaseUrl: "https://pro-api.coingecko.com/api/v3",
      onchainBaseUrl: "https://pro-api.coingecko.com/api/v3/onchain",
    };
  }
  if (plan === "demo" && apiKey) {
    return {
      apiKey,
      plan: "demo",
      coreBaseUrl: "https://api.coingecko.com/api/v3",
      onchainBaseUrl: "https://api.geckoterminal.com/api/v2",
    };
  }
  return {
    apiKey: "",
    plan: "public",
    coreBaseUrl: "https://api.coingecko.com/api/v3",
    onchainBaseUrl: "https://api.geckoterminal.com/api/v2",
  };
}

export function safeHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "invalid-host";
  }
}

function buildHeaders(cfg: CoinGeckoConfig, targetUrl: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "SolBasis-Quant/1.0 (+https://github.com/tunguyen1993/solbasis-solana-quant)",
  };
  if (cfg.apiKey && targetUrl.startsWith("https://pro-api.coingecko.com")) {
    headers["x-cg-pro-api-key"] = cfg.apiKey;
  } else if (cfg.apiKey && targetUrl.startsWith("https://api.coingecko.com")) {
    headers["x-cg-demo-api-key"] = cfg.apiKey;
  }
  return headers;
}

async function fetchJsonWithRetry<T>(url: string, cfg: CoinGeckoConfig, cacheTtlMs = CACHE_TTL_MS): Promise<T> {
  const now = Date.now();
  const cached = responseCache.get(url);
  if (cached && cached.expiresAt > now) {
    return cached.value as T;
  }

  const existing = inflightRequests.get(url);
  if (existing) {
    return (await existing) as T;
  }

  const task = (async (): Promise<T> => {
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      await waitPublicPacingSlot(cfg);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
      try {
        const resp = await fetch(url, {
          headers: buildHeaders(cfg, url),
          signal: controller.signal,
        });
        if (resp.ok) {
          const json = (await resp.json()) as T;
          if (responseCache.size >= 250) {
            const cutoff = Date.now();
            for (const [k, v] of responseCache.entries()) {
              if (v.expiresAt <= cutoff) responseCache.delete(k);
            }
            if (responseCache.size >= 250) {
              const firstKey = responseCache.keys().next().value;
              if (firstKey !== undefined) responseCache.delete(firstKey);
            }
          }
          responseCache.set(url, { expiresAt: Date.now() + cacheTtlMs, value: json });
          return json;
        }
        const retryable = resp.status === 429 || resp.status >= 500;
        lastErr = new Error(`HTTP ${resp.status} from ${safeHostname(url)}`);
        if (!retryable) {
          throw lastErr;
        }
        const retryAfterSec = Number(resp.headers.get("retry-after") || "0");
        const baseWait = resp.status === 429 ? 2500 * (attempt + 1) : 700 * (attempt + 1);
        const delayMs = retryAfterSec > 0 ? Math.min(retryAfterSec * 1000, 12000) : Math.min(baseWait, 10000);
        await new Promise((r) => setTimeout(r, delayMs));
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("HTTP 4") && !err.message.startsWith("HTTP 429")) {
          throw err;
        }
        lastErr = err instanceof Error ? new Error(`${err.name}: request to ${safeHostname(url)} failed`) : new Error("Network failure");
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error(`Failed to fetch from ${safeHostname(url)}`);
  })();

  inflightRequests.set(url, task);
  try {
    return await task;
  } finally {
    inflightRequests.delete(url);
  }
}

function toFiniteNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function inferPoolFeeBps(poolName: string, dexId: string): { feeBps: number; feeSource: "parsed_pool_name" | "dex_default_assumption" } {
  const pctMatch = poolName.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct) && pct > 0 && pct <= 10) {
      return { feeBps: Math.round(pct * 100 * 100) / 100, feeSource: "parsed_pool_name" };
    }
  }
  const d = dexId.toLowerCase();
  if (d.includes("orca")) return { feeBps: 4, feeSource: "dex_default_assumption" };
  if (d.includes("meteora")) return { feeBps: 20, feeSource: "dex_default_assumption" };
  if (d.includes("raydium-clmm")) return { feeBps: 25, feeSource: "dex_default_assumption" };
  if (d.includes("raydium")) return { feeBps: 25, feeSource: "dex_default_assumption" };
  if (d.includes("pumpswap")) return { feeBps: 25, feeSource: "dex_default_assumption" };
  return { feeBps: 25, feeSource: "dex_default_assumption" };
}

export function detectSpoofedTvl(reserveUsd: number | null, volume24hUsd: number | null, poolName: string): { spoofed: boolean; reason: string | null } {
  if (reserveUsd === null || !Number.isFinite(reserveUsd)) {
    return { spoofed: false, reason: null };
  }
  const vol = volume24hUsd !== null && Number.isFinite(volume24hUsd) ? volume24hUsd : 0;
  const turnover = reserveUsd > 0 ? vol / reserveUsd : vol > 0 ? Infinity : 0;
  if (reserveUsd > 250_000_000) {
    return {
      spoofed: true,
      reason: `Reported reserve ($${(reserveUsd / 1e6).toFixed(1)}M) exceeds realistic Solana single-pool TVL ceiling ($250M); likely inflated/unbacked reserve on "${poolName}".`,
    };
  }
  if (reserveUsd > 25_000_000 && turnover < 0.01) {
    return {
      spoofed: true,
      reason: `Reported reserve ($${(reserveUsd / 1e6).toFixed(1)}M) has abnormally low 24h turnover (${(turnover * 100).toFixed(2)}%); potential wash-inflated liquidity.`,
    };
  }
  if ((reserveUsd < 5_000 && vol > 50_000) || (Number.isFinite(turnover) && turnover > 100 && reserveUsd < 250_000)) {
    return {
      spoofed: true,
      reason: `Micro-TVL / extreme turnover anomaly ($${reserveUsd.toFixed(0)} reserve vs $${(vol / 1e6).toFixed(2)}M 24h volume); unsafe for naive fee-yield extrapolation on "${poolName}".`,
    };
  }
  return { spoofed: false, reason: null };
}

function stripNetworkPrefix(tokenId: string): string {
  return tokenId.startsWith("solana_") ? tokenId.slice("solana_".length) : tokenId;
}

function parsePoolItem(item: Record<string, unknown>, includedMap: Map<string, Record<string, unknown>>): PoolRecord {
  const attr = (item.attributes || {}) as Record<string, unknown>;
  const rel = (item.relationships || {}) as Record<string, Record<string, Record<string, string>>>;
  const dexId = rel.dex?.data?.id || "unknown";
  const baseId = rel.base_token?.data?.id || "";
  const quoteId = rel.quote_token?.data?.id || "";
  const baseMint = stripNetworkPrefix(baseId);
  const quoteMint = stripNetworkPrefix(quoteId);
  const baseMeta = (includedMap.get(baseId)?.attributes || {}) as Record<string, unknown>;
  const quoteMeta = (includedMap.get(quoteId)?.attributes || {}) as Record<string, unknown>;

  const name = String(attr.name || "Unknown Pool");
  const nameParts = name.split("/").map((s) => s.trim().split(/\s+/)[0] || "");
  const baseSymbol = String(baseMeta.symbol || nameParts[0] || "BASE");
  const quoteSymbol = String(quoteMeta.symbol || nameParts[1] || "QUOTE");

  const reserveUsd = toFiniteNumber(attr.reserve_in_usd);
  const volObj = (attr.volume_usd || {}) as Record<string, unknown>;
  const volume24hUsd = toFiniteNumber(volObj.h24);
  const volume1hUsd = toFiniteNumber(volObj.h1);
  const txObj = ((attr.transactions || {}) as Record<string, Record<string, unknown>>).h24 || {};
  const pcObj = (attr.price_change_percentage || {}) as Record<string, unknown>;

  const { feeBps, feeSource } = inferPoolFeeBps(name, dexId);
  const { spoofed, reason } = detectSpoofedTvl(reserveUsd, volume24hUsd, name);

  return {
    address: String(attr.address || ""),
    name,
    dexId,
    baseMint,
    quoteMint,
    baseSymbol,
    quoteSymbol,
    basePriceUsd: toFiniteNumber(attr.base_token_price_usd),
    quotePriceUsd: toFiniteNumber(attr.quote_token_price_usd),
    reserveUsd,
    volume24hUsd,
    volume1hUsd,
    txns24hBuys: toFiniteNumber(txObj.buys),
    txns24hSells: toFiniteNumber(txObj.sells),
    priceChange24hPct: toFiniteNumber(pcObj.h24),
    poolCreatedAt: typeof attr.pool_created_at === "string" ? attr.pool_created_at : null,
    feeBps,
    feeSource,
    spoofedTvlFlag: spoofed,
    spoofedTvlReason: reason,
  };
}

function indexIncluded(included: unknown): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (Array.isArray(included)) {
    for (const row of included) {
      if (row && typeof row === "object" && typeof (row as Record<string, unknown>).id === "string") {
        map.set(String((row as Record<string, unknown>).id), row as Record<string, unknown>);
      }
    }
  }
  return map;
}

export async function fetchSolanaPoolByAddress(poolAddress: string): Promise<{ pool: PoolRecord; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const pathPart = `/networks/solana/pools/${encodeURIComponent(poolAddress)}?include=base_token,quote_token,dex`;
  const url = `${cfg.onchainBaseUrl}${pathPart}`;
  const raw = await fetchJsonWithRetry<{ data?: Record<string, unknown>; included?: unknown[] }>(url, cfg);
  if (!raw?.data) {
    throw new Error("Solana pool not found on CoinGecko Onchain API");
  }
  const inc = indexIncluded(raw.included);
  const pool = parsePoolItem(raw.data, inc);
  return {
    pool,
    citation: {
      id: "CG-POOL",
      source: "CoinGecko Onchain API",
      endpoint: `${safeHostname(url)}${pathPart.split("?")[0]}`,
      observedAt: new Date().toISOString(),
    },
  };
}

export async function fetchSolanaTokenPools(tokenMint: string): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const pathPart = `/networks/solana/tokens/${encodeURIComponent(tokenMint)}/pools?include=base_token,quote_token,dex&page=1&sort=h24_volume_usd_desc`;
  const url = `${cfg.onchainBaseUrl}${pathPart}`;
  const raw = await fetchJsonWithRetry<{ data?: Record<string, unknown>[]; included?: unknown[] }>(url, cfg);
  const inc = indexIncluded(raw.included);
  const pools = (raw.data || []).map((item) => parsePoolItem(item, inc));
  return {
    pools,
    citation: {
      id: "CG-POOLS",
      source: "CoinGecko Onchain API",
      endpoint: `${safeHostname(url)}/networks/solana/tokens/${tokenMint.slice(0, 8)}.../pools`,
      observedAt: new Date().toISOString(),
    },
  };
}

export async function searchSolanaPools(query: string): Promise<{ pools: PoolRecord[]; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const pathPart = `/search/pools?query=${encodeURIComponent(query)}&network=solana&include=base_token,quote_token,dex&page=1`;
  const url = `${cfg.onchainBaseUrl}${pathPart}`;
  const raw = await fetchJsonWithRetry<{ data?: Record<string, unknown>[]; included?: unknown[] }>(url, cfg);
  const inc = indexIncluded(raw.included);
  const pools = (raw.data || []).map((item) => parsePoolItem(item, inc));
  return {
    pools,
    citation: {
      id: "CG-SEARCH",
      source: "CoinGecko Onchain API",
      endpoint: `${safeHostname(url)}/search/pools`,
      observedAt: new Date().toISOString(),
    },
  };
}

export async function fetchPoolOhlcv(
  poolAddress: string,
  timeframe: "minute" | "hour" | "day",
  limit: number,
  tokenMint?: string,
  currency: "usd" | "token" = "usd"
): Promise<{ bars: OhlcvBar[]; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const safeLimit = Math.max(10, Math.min(300, Math.floor(limit)));
  const tokenQuery = tokenMint ? `&token=${encodeURIComponent(tokenMint)}` : "";
  const currencyQuery = currency === "token" ? "&currency=token" : "&currency=usd";
  const pathPart = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/${timeframe}?aggregate=1&limit=${safeLimit}${currencyQuery}${tokenQuery}`;
  const url = `${cfg.onchainBaseUrl}${pathPart}`;
  const raw = await fetchJsonWithRetry<{
    data?: { attributes?: { ohlcv_list?: unknown[][] } };
  }>(url, cfg, 55_000);

  const list = raw?.data?.attributes?.ohlcv_list || [];
  const byTs = new Map<number, OhlcvBar>();
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const ts = Number(row[0]);
    const o = Number(row[1]);
    const h = Number(row[2]);
    const l = Number(row[3]);
    const c = Number(row[4]);
    const v = Number(row[5]);
    if (![ts, o, h, l, c, v].every(Number.isFinite)) continue;
    if (o <= 0 || h <= 0 || l <= 0 || c <= 0 || v < 0) continue;
    byTs.set(ts, { timestampSec: ts, open: o, high: h, low: l, close: c, volumeUsd: v });
  }
  const bars = Array.from(byTs.values()).sort((a, b) => a.timestampSec - b.timestampSec);
  return {
    bars,
    citation: {
      id: "CG-OHLCV",
      source: "CoinGecko Onchain API",
      endpoint: `${safeHostname(url)}/networks/solana/pools/${poolAddress.slice(0, 8)}.../ohlcv/${timeframe}`,
      observedAt: new Date().toISOString(),
    },
  };
}

export interface RawPoolTrade {
  txHash: string;
  blockNumber: number;
  blockTimestamp: string;
  maker: string;
  kind: "buy" | "sell";
  fromTokenAddress: string;
  toTokenAddress: string;
  fromTokenAmount: number;
  toTokenAmount: number;
  priceFromUsd: number | null;
  priceToUsd: number | null;
  volumeUsd: number;
  isAnomalous: boolean;
}

export async function fetchPoolTrades(poolAddress: string): Promise<{ trades: RawPoolTrade[]; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const pathPart = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/trades`;
  const url = `${cfg.onchainBaseUrl}${pathPart}`;
  const raw = await fetchJsonWithRetry<{ data?: Array<{ attributes?: Record<string, unknown> }> }>(url, cfg, 25_000);
  const trades: RawPoolTrade[] = [];
  for (const row of raw.data || []) {
    const a = row.attributes || {};
    const vol = toFiniteNumber(a.volume_in_usd);
    const fromAmt = toFiniteNumber(a.from_token_amount);
    const toAmt = toFiniteNumber(a.to_token_amount);
    if (vol === null || vol <= 0 || fromAmt === null || toAmt === null || fromAmt <= 0 || toAmt <= 0) continue;
    trades.push({
      txHash: String(a.tx_hash || ""),
      blockNumber: Number(a.block_number || 0),
      blockTimestamp: String(a.block_timestamp || ""),
      maker: String(a.tx_from_address || ""),
      kind: a.kind === "sell" ? "sell" : "buy",
      fromTokenAddress: String(a.from_token_address || ""),
      toTokenAddress: String(a.to_token_address || ""),
      fromTokenAmount: fromAmt,
      toTokenAmount: toAmt,
      priceFromUsd: toFiniteNumber(a.price_from_in_usd),
      priceToUsd: toFiniteNumber(a.price_to_in_usd),
      volumeUsd: vol,
      isAnomalous: Boolean(a.is_anomalous),
    });
  }
  return {
    trades,
    citation: {
      id: "CG-TRADES",
      source: "CoinGecko Onchain API",
      endpoint: `${safeHostname(url)}/networks/solana/pools/${poolAddress.slice(0, 8)}.../trades`,
      observedAt: new Date().toISOString(),
    },
  };
}

export interface RawDerivativeTicker {
  market: string;
  symbol: string;
  index_id: string;
  price: string | number;
  index: number | null;
  basis: number | null;
  spread: number | null;
  funding_rate: number | null;
  open_interest: number | null;
  volume_24h: number | null;
  contract_type: string;
}

export async function fetchDerivativesTickers(): Promise<{ tickers: RawDerivativeTicker[]; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const url = `${cfg.coreBaseUrl}/derivatives?include_tickers=unexpired`;
  const raw = await fetchJsonWithRetry<RawDerivativeTicker[]>(url, cfg, 35_000);
  return {
    tickers: Array.isArray(raw) ? raw : [],
    citation: {
      id: "CG-DERIV",
      source: "CoinGecko Core API",
      endpoint: `${safeHostname(url)}/api/v3/derivatives`,
      observedAt: new Date().toISOString(),
    },
  };
}

export async function fetchSimplePrices(coinIds: string[]): Promise<{ prices: Record<string, number>; citation: DataCitation }> {
  const cfg = getCoinGeckoConfig();
  const ids = coinIds.filter(Boolean).join(",");
  const url = `${cfg.coreBaseUrl}/simple/price?ids=${encodeURIComponent(ids)}&vs_currencies=usd`;
  const raw = await fetchJsonWithRetry<Record<string, { usd?: number }>>(url, cfg, 30_000);
  const prices: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw || {})) {
    if (v && typeof v.usd === "number" && Number.isFinite(v.usd) && v.usd > 0) {
      prices[k] = v.usd;
    }
  }
  return {
    prices,
    citation: {
      id: "CG-SPOT",
      source: "CoinGecko Core API",
      endpoint: `${safeHostname(url)}/api/v3/simple/price`,
      observedAt: new Date().toISOString(),
    },
  };
}
