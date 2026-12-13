import assert from "node:assert/strict";
import test from "node:test";
import { Transaction } from "@solana/web3.js";
import { buildZeroSolMemoAttestationTx, MEMO_V2_PROGRAM_ID } from "../src/clients/solana.js";
import { runDexBacktest } from "../src/engine/backtest.js";
import { runBasisMonitor } from "../src/engine/basis.js";
import { runClmmPlan } from "../src/engine/clmm.js";
import { runExecutionQualityAudit } from "../src/engine/execution.js";

const ORCA_SOL_USDC_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE";

test("LIVE 1: CLMM LP Planner against CoinGecko Onchain + Solana Mainnet RPC", async () => {
  const rep = await runClmmPlan({
    poolAddress: ORCA_SOL_USDC_POOL,
    capitalUsd: 10_000,
    rangeLowerPct: 12,
    rangeUpperPct: 12,
    horizonDays: 7,
    feeBpsOverride: null,
    activeLiquidityShare: 0.35,
  });
  assert.equal(rep.onchain.existsOnChain, true);
  assert.match(rep.onchain.dexProgramLabel, /Orca/i);
  assert.ok(rep.historicalReplay.barsAnalyzed >= 24);
  assert.ok(rep.historicalReplay.realizedIlUsd <= 0);
  assert.ok(rep.multiDexComparison.length >= 2);
  assert.equal(rep.reportHash.length, 64);
});

test("LIVE 2: Survivorship-free DEX Backtester against CoinGecko hourly OHLCV", async () => {
  const rep = await runDexBacktest({
    poolAddress: ORCA_SOL_USDC_POOL,
    strategy: "sma_cross",
    timeframe: "hour",
    capitalUsd: 10_000,
    feeBps: null,
    baseSlippageBps: 8,
    stopLossPct: 8,
    fastPeriod: 6,
    slowPeriod: 24,
  });
  assert.ok(rep.metrics.barsAnalyzed >= 30);
  assert.ok(rep.equityCurve.length === rep.metrics.barsAnalyzed);
  assert.ok(rep.executionModel.roundTripFrictionBps > 0);
});

test("LIVE 3: Perpetual Funding & Basis Monitor (SOL + Jupiter Solana Spot Leg)", async () => {
  const rep = await runBasisMonitor("SOL", 10);
  assert.ok(rep.summary.venuesAnalyzed >= 1);
  assert.ok(rep.spotReference.coingeckoSpotUsd && rep.spotReference.coingeckoSpotUsd > 0);
  assert.ok(rep.venues.every((v) => Number.isFinite(v.annualizedFundingPct)));
});

test("LIVE 4: Execution-Quality & Slippage Audit (CoinGecko Pool Trades + Solana RPC getTransaction)", async () => {
  const rep = await runExecutionQualityAudit(ORCA_SOL_USDC_POOL, null);
  assert.ok(rep.summary.tradesAnalyzed >= 10);
  assert.ok(rep.summary.totalVolumeUsd > 0);
  assert.equal(rep.sizeBuckets.length, 4);
});

test("LIVE 5: Zero-SOL Solana Memo v2 Blink Transaction builds and deserializes cleanly", async () => {
  const built = await buildZeroSolMemoAttestationTx(
    "So11111111111111111111111111111111111111112",
    "SolBasis|v1|kind=clmm|subject=SOL/USDC|sha256=deadbeef12345678|source=coingecko"
  );
  const tx = Transaction.from(Buffer.from(built.transactionBase64, "base64"));
  assert.equal(tx.instructions.length, 1);
  assert.equal(tx.instructions[0]!.programId.toBase58(), MEMO_V2_PROGRAM_ID.toBase58());
  assert.match(tx.instructions[0]!.data.toString("utf8"), /SolBasis\|v1\|kind=clmm/);
});
