import { loadLocalEnv } from "./env.js";
import { runDexBacktest } from "./engine/backtest.js";
import { runBasisMonitor } from "./engine/basis.js";
import { runClmmPlan } from "./engine/clmm.js";
import { runExecutionQualityAudit } from "./engine/execution.js";
import type { BacktestStrategyId, BacktestTimeframe } from "./types.js";

loadLocalEnv();

const DEFAULT_SOL_USDC_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string> } {
  const cmd = (argv[0] || "help").toLowerCase();
  const flags: Record<string, string> = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = "true";
      }
    }
  }
  return { cmd, flags };
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));

  if (cmd === "lp" || cmd === "clmm") {
    const report = await runClmmPlan({
      poolAddress: flags.pool || DEFAULT_SOL_USDC_POOL,
      capitalUsd: Number(flags.capital || "10000"),
      rangeLowerPct: Number(flags.lower || "12"),
      rangeUpperPct: Number(flags.upper || "12"),
      horizonDays: Number(flags.days || "7"),
      feeBpsOverride: flags.fee ? Number(flags.fee) : null,
      activeLiquidityShare: Number(flags.activeShare || "0.35"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "backtest") {
    const report = await runDexBacktest({
      poolAddress: flags.pool || DEFAULT_SOL_USDC_POOL,
      strategy: (flags.strategy || "sma_cross") as BacktestStrategyId,
      timeframe: (flags.timeframe || "hour") as BacktestTimeframe,
      capitalUsd: Number(flags.capital || "10000"),
      feeBps: flags.fee ? Number(flags.fee) : null,
      baseSlippageBps: Number(flags.slippage || "8"),
      stopLossPct: Number(flags.stop || "8"),
      fastPeriod: Number(flags.fast || "6"),
      slowPeriod: Number(flags.slow || "24"),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "basis") {
    const report = await runBasisMonitor(flags.asset || "SOL", Number(flags.takerBps || "10"));
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (cmd === "execution") {
    const report = await runExecutionQualityAudit(flags.pool || DEFAULT_SOL_USDC_POOL, flags.wallet || null);
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(`SolBasis CLI — Solana Quantitative Trading, LP & Execution Workbench (Powered by CoinGecko API)

Usage:
  npm run cli -- lp        [--pool <solana_pool>] [--capital 10000] [--lower 12] [--upper 12] [--days 7]
  npm run cli -- backtest  [--pool <solana_pool>] [--strategy sma_cross|ema_momentum|zscore_reversion|donchian_breakout] [--timeframe hour|day]
  npm run cli -- basis     [--asset SOL|BTC|ETH|HYPE|XAU|NVDA|ALL] [--takerBps 10]
  npm run cli -- execution [--pool <solana_pool>] [--wallet <solana_pubkey>]
`);
}

main().catch((err) => {
  console.error("SolBasis CLI error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
