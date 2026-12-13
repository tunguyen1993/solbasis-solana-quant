import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCoinGeckoConfig, safeHostname } from "./clients/coingecko.js";
import { buildZeroSolMemoAttestationTx, getSolanaRpcUrl, isValidSolanaAddress } from "./clients/solana.js";
import { runDexBacktest } from "./engine/backtest.js";
import { runBasisMonitor } from "./engine/basis.js";
import { runClmmPlan } from "./engine/clmm.js";
import { runExecutionQualityAudit } from "./engine/execution.js";
import { loadLocalEnv } from "./env.js";
import type { BacktestStrategyId, BacktestTimeframe } from "./types.js";

loadLocalEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = fs.realpathSync(path.resolve(__dirname, "../public"));

export const CURATED_PRESETS = {
  pools: [
    {
      label: "SOL / USDC — Orca Whirlpool (CLMM)",
      address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
      dex: "orca",
      note: "Deepest blue-chip Solana CLMM pool",
    },
    {
      label: "SOL / USDC — Raydium CLMM",
      address: "3ucNos4NbumPLZNWztqGHNFFgkHeRMBQAVemeeomsUxv",
      dex: "raydium-clmm",
      note: "High-turnover Raydium concentrated pool",
    },
    {
      label: "SOL / USDC — Meteora DLMM",
      address: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
      dex: "meteora",
      note: "Dynamic Liquidity Market Maker bin pool",
    },
    {
      label: "JUP / SOL — Meteora DLMM",
      address: "C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg",
      dex: "meteora",
      note: "Major Solana governance token pair",
    },
    {
      label: "JUP / USDC — Orca Whirlpool",
      address: "4Ui9QdDNuUaAGqCPcDSp191QrixLzQiLxJ1Gnqvz3szP",
      dex: "orca",
      note: "Mid-depth stable-quoted JUP pool",
    },
  ],
  basisAssets: [
    { id: "SOL", label: "SOL (Solana Perpetuals + Jupiter Spot)" },
    { id: "BTC", label: "BTC (Bitcoin Perpetuals + WBTC Solana Spot)" },
    { id: "ETH", label: "ETH (Ether Perpetuals + WETH Solana Spot)" },
    { id: "HYPE", label: "HYPE (1h Funding Cadence Perps)" },
    { id: "XAU", label: "XAU (Tokenized Gold Commodity Perps)" },
    { id: "NVDA", label: "NVDA (Tokenized Stock Equity Perps)" },
    { id: "ALL", label: "ALL (Cross-Market Top 25 Venues)" },
  ],
};

const ACTION_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Accept-Action-Version, X-Accept-Blockchain-Ids",
  "Access-Control-Expose-Headers": "X-Action-Version, X-Blockchain-Ids",
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

function parseNumberParam(raw: string | null, fallback: number, name: string): number {
  if (raw === null || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Query parameter '${name}' must be a valid finite number`);
  }
  return n;
}

function parseOptionalNumberParam(raw: string | null, name: string): number | null {
  if (raw === null || raw.trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Query parameter '${name}' must be a valid finite number`);
  }
  return n;
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 16_384): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpPayloadError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpPayloadError(400, "Malformed JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpPayloadError(400, "Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
}

function serveStaticFile(reqPath: string, method: string, res: http.ServerResponse): void {
  let cleanRel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
  if (cleanRel.includes("\0")) {
    sendJson(res, 400, { error: "Invalid path" });
    return;
  }
  const candidate = path.resolve(PUBLIC_DIR, cleanRel);
  if (!candidate.startsWith(PUBLIC_DIR + path.sep) && candidate !== PUBLIC_DIR) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  if (!realTarget.startsWith(PUBLIC_DIR + path.sep) && realTarget !== PUBLIC_DIR) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }
  const ext = path.extname(realTarget).toLowerCase();
  const extraCors: Record<string, string> = realTarget.endsWith("icon.svg") ? { "Access-Control-Allow-Origin": "*" } : {};
  res.writeHead(200, {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Content-Length": String(stat.size),
    "Cache-Control": "no-cache",
    ...extraCors,
  });
  if (method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(realTarget);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end();
  });
  stream.pipe(res);
}

class HttpPayloadError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function resolvePublicOrigin(req: http.IncomingMessage): string {
  const configured = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (configured && /^https?:\/\/[a-zA-Z0-9._:-]+$/.test(configured)) {
    return configured;
  }
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0]?.trim().toLowerCase();
  const proto = xfProto === "https" ? "https" : "http";
  const rawHost = String(req.headers.host || "127.0.0.1:3094").trim();
  const safeHost = /^[a-zA-Z0-9._:-]+$/.test(rawHost) ? rawHost : "127.0.0.1:3094";
  return `${proto}://${safeHost}`;
}

export interface ServerGuardOptions {
  rateLimitPerMinute?: number;
  maxConcurrentExpensive?: number;
}

export function createSolBasisServer(opts: ServerGuardOptions = {}): http.Server {
  const rateLimitPerMin = opts.rateLimitPerMinute ?? 40;
  const maxConcurrentExpensive = opts.maxConcurrentExpensive ?? 8;
  const ipWindows = new Map<string, number[]>();
  let activeExpensive = 0;

  const EXPENSIVE_ROUTES = new Set(["/api/clmm", "/api/backtest", "/api/basis", "/api/execution", "/api/actions/attest-plan"]);

  function checkRateLimit(clientKey: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const cutoff = now - 60_000;
    const prev = (ipWindows.get(clientKey) || []).filter((ts) => ts > cutoff);
    if (prev.length >= rateLimitPerMin) {
      const oldest = prev[0]!;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000));
      ipWindows.set(clientKey, prev);
      return { allowed: false, retryAfterSec };
    }
    prev.push(now);
    ipWindows.set(clientKey, prev);
    // Prune stale keys periodically to bound memory
    if (ipWindows.size > 1000) {
      for (const [k, v] of ipWindows.entries()) {
        if (v.every((ts) => ts <= cutoff)) ipWindows.delete(k);
      }
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  return http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const hostHeader = req.headers.host || "127.0.0.1:3094";
    let urlObj: URL;
    try {
      urlObj = new URL(req.url || "/", `http://${hostHeader}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }
    const pathname = urlObj.pathname;

    if (method === "OPTIONS" && (pathname === "/actions.json" || pathname.startsWith("/api/actions/"))) {
      res.writeHead(204, ACTION_HEADERS);
      res.end();
      return;
    }

    const isExpensive = EXPENSIVE_ROUTES.has(pathname) && (method === "GET" || method === "POST");
    let acquiredSlot = false;
    if (isExpensive) {
      if (activeExpensive >= maxConcurrentExpensive) {
        const hdrs = pathname.startsWith("/api/actions/") ? { ...ACTION_HEADERS, "Retry-After": "2" } : { "Retry-After": "2" };
        const body = pathname.startsWith("/api/actions/") ? { message: "Server busy (max concurrent upstream requests reached)." } : { error: "Server busy (max concurrent upstream requests reached)." };
        sendJson(res, 429, body, hdrs);
        return;
      }
      const clientIp = req.socket.remoteAddress || "unknown";
      const rl = checkRateLimit(clientIp);
      if (!rl.allowed) {
        const hdrs = pathname.startsWith("/api/actions/") ? { ...ACTION_HEADERS, "Retry-After": String(rl.retryAfterSec) } : { "Retry-After": String(rl.retryAfterSec) };
        const body = pathname.startsWith("/api/actions/") ? { message: "Rate limit exceeded. Try again shortly." } : { error: "Rate limit exceeded. Try again shortly." };
        sendJson(res, 429, body, hdrs);
        return;
      }
      activeExpensive++;
      acquiredSlot = true;
    }

    try {
      if (method === "GET" && pathname === "/actions.json") {
        sendJson(
          res,
          200,
          {
            rules: [
              { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
            ],
          },
          ACTION_HEADERS
        );
        return;
      }

      if (method === "GET" && pathname === "/api/health") {
        const cg = getCoinGeckoConfig();
        sendJson(res, 200, {
          ok: true,
          service: "SolBasis Solana Quantitative Workbench",
          coingeckoPlan: cg.plan,
          coingeckoCoreHost: safeHostname(cg.coreBaseUrl),
          coingeckoOnchainHost: safeHostname(cg.onchainBaseUrl),
          solanaRpcHost: safeHostname(getSolanaRpcUrl()),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (method === "GET" && pathname === "/api/presets") {
        sendJson(res, 200, CURATED_PRESETS);
        return;
      }

      if (method === "GET" && pathname === "/api/clmm") {
        const poolAddress = (urlObj.searchParams.get("pool") || CURATED_PRESETS.pools[0]!.address).trim();
        const capitalUsd = parseNumberParam(urlObj.searchParams.get("capital"), 10_000, "capital");
        const rangeLowerPct = parseNumberParam(urlObj.searchParams.get("lowerPct"), 12, "lowerPct");
        const rangeUpperPct = parseNumberParam(urlObj.searchParams.get("upperPct"), 12, "upperPct");
        const horizonDays = parseNumberParam(urlObj.searchParams.get("horizonDays"), 7, "horizonDays");
        const feeBpsOverride = parseOptionalNumberParam(urlObj.searchParams.get("feeBps"), "feeBps");
        const activeLiquidityShare = parseNumberParam(urlObj.searchParams.get("activeShare"), 0.35, "activeShare");

        const report = await runClmmPlan({
          poolAddress,
          capitalUsd,
          rangeLowerPct,
          rangeUpperPct,
          horizonDays,
          feeBpsOverride,
          activeLiquidityShare,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === "GET" && pathname === "/api/backtest") {
        const poolAddress = (urlObj.searchParams.get("pool") || CURATED_PRESETS.pools[0]!.address).trim();
        const strategy = (urlObj.searchParams.get("strategy") || "sma_cross").trim() as BacktestStrategyId;
        const timeframe = (urlObj.searchParams.get("timeframe") || "hour").trim() as BacktestTimeframe;
        const capitalUsd = parseNumberParam(urlObj.searchParams.get("capital"), 10_000, "capital");
        const feeBps = parseOptionalNumberParam(urlObj.searchParams.get("feeBps"), "feeBps");
        const baseSlippageBps = parseNumberParam(urlObj.searchParams.get("slippageBps"), 8, "slippageBps");
        const stopLossPct = parseNumberParam(urlObj.searchParams.get("stopLossPct"), 8, "stopLossPct");
        const fastPeriod = Math.round(parseNumberParam(urlObj.searchParams.get("fast"), 6, "fast"));
        const slowPeriod = Math.round(parseNumberParam(urlObj.searchParams.get("slow"), 24, "slow"));

        const report = await runDexBacktest({
          poolAddress,
          strategy,
          timeframe,
          capitalUsd,
          feeBps,
          baseSlippageBps,
          stopLossPct,
          fastPeriod,
          slowPeriod,
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === "GET" && pathname === "/api/basis") {
        const asset = (urlObj.searchParams.get("asset") || "SOL").trim();
        const takerRoundTripBps = parseNumberParam(urlObj.searchParams.get("takerBps"), 10, "takerBps");
        const report = await runBasisMonitor(asset, takerRoundTripBps);
        sendJson(res, 200, report);
        return;
      }

      if (method === "GET" && pathname === "/api/execution") {
        const poolAddress = (urlObj.searchParams.get("pool") || CURATED_PRESETS.pools[0]!.address).trim();
        const wallet = urlObj.searchParams.get("wallet");
        const report = await runExecutionQualityAudit(poolAddress, wallet);
        sendJson(res, 200, report);
        return;
      }

      if (pathname === "/api/actions/attest-plan") {
        const planHash = (urlObj.searchParams.get("hash") || "").trim();
        const kind = (urlObj.searchParams.get("kind") || "clmm").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
        const subject = (urlObj.searchParams.get("subject") || "SOL/USDC").trim().replace(/[^a-zA-Z0-9/_-]/g, "").slice(0, 32);

        if (method === "GET") {
          const origin = resolvePublicOrigin(req);
          const hasValidHash = /^[a-fA-F0-9]{64}$/.test(planHash) && !/^0+$/.test(planHash);
          sendJson(
            res,
            200,
            {
              type: "action",
              icon: `${origin}/icon.svg`,
              title: "SolBasis: On-Chain Risk Plan Attestation (0 SOL)",
              description:
                "Sign a zero-SOL Solana Memo v2 transaction to anchor your CoinGecko-verified SolBasis LP plan, backtest, or execution-quality report SHA-256 hash on Solana mainnet. No funds move.",
              label: "Attest Report Hash (0 SOL)",
              links: {
                actions: [
                  {
                    type: "transaction",
                    label: "Attest 0-SOL Memo v2",
                    href: hasValidHash
                      ? `/api/actions/attest-plan?kind=${encodeURIComponent(kind)}&subject=${encodeURIComponent(subject)}&hash=${encodeURIComponent(planHash)}`
                      : `/api/actions/attest-plan?kind=${encodeURIComponent(kind)}&subject=${encodeURIComponent(subject)}&hash={hash}`,
                    ...(hasValidHash
                      ? {}
                      : {
                          parameters: [
                            {
                              name: "hash",
                              label: "64-char SHA-256 reportHash from SolBasis",
                              required: true,
                            },
                          ],
                        }),
                  },
                ],
              },
            },
            ACTION_HEADERS
          );
          return;
        }

        if (method === "POST") {
          const body = await readJsonBody(req);
          const account = typeof body.account === "string" ? body.account.trim() : "";
          if (!isValidSolanaAddress(account)) {
            sendJson(res, 400, { message: "Valid Solana 'account' public key is required" }, ACTION_HEADERS);
            return;
          }
          if (!/^[a-fA-F0-9]{64}$/.test(planHash) || /^0+$/.test(planHash)) {
            sendJson(res, 400, { message: "Valid non-zero 64-char SHA-256 report 'hash' is required for attestation provenance" }, ACTION_HEADERS);
            return;
          }
          const safeHash = planHash.slice(0, 32).toLowerCase();
          const memo = `SolBasis|v1|kind=${kind || "clmm"}|subject=${subject || "SOL"}|sha256=${safeHash}|source=coingecko`;
          const built = await buildZeroSolMemoAttestationTx(account, memo);
          sendJson(
            res,
            200,
            {
              type: "transaction",
              transaction: built.transactionBase64,
              message: `Zero-SOL Memo v2 attestation ready (${built.memoText})`,
            },
            ACTION_HEADERS
          );
          return;
        }
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: `Unknown API route: ${pathname}` });
        return;
      }

      if (method === "GET" || method === "HEAD") {
        serveStaticFile(pathname, method, res);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Internal error";
      const status =
        err instanceof HttpPayloadError
          ? err.status
          : /invalid|must be|unsupported|required|expected|not enough|strictly|between|malformed/i.test(msg)
          ? 400
          : 502;
      if (pathname.startsWith("/api/actions/")) {
        sendJson(res, status, { message: msg }, ACTION_HEADERS);
      } else {
        sendJson(res, status, { error: msg });
      }
    } finally {
      if (acquiredSlot) {
        activeExpensive = Math.max(0, activeExpensive - 1);
      }
    }
  });
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || "3094");
  const server = createSolBasisServer();
  server.listen(port, host, () => {
    console.log(`SolBasis Quantitative Workbench listening at http://${host}:${port}`);
  });
}
