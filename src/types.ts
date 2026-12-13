export type RiskSeverity = "PASS" | "INFO" | "WARN" | "CRITICAL";

export interface RiskFlag {
  code: string;
  severity: RiskSeverity;
  title: string;
  detail: string;
}

export interface DataCitation {
  id: string;
  source: "CoinGecko Onchain API" | "CoinGecko Core API" | "Solana Mainnet RPC" | "Jupiter Swap v1";
  endpoint: string;
  observedAt: string;
}

export interface PoolRecord {
  address: string;
  name: string;
  dexId: string;
  baseMint: string;
  quoteMint: string;
  baseSymbol: string;
  quoteSymbol: string;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  reserveUsd: number | null;
  volume24hUsd: number | null;
  volume1hUsd: number | null;
  txns24hBuys: number | null;
  txns24hSells: number | null;
  priceChange24hPct: number | null;
  poolCreatedAt: string | null;
  feeBps: number;
  feeSource: "parsed_pool_name" | "dex_default_assumption";
  spoofedTvlFlag: boolean;
  spoofedTvlReason: string | null;
}

export interface OhlcvBar {
  timestampSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
}

export interface OnchainPoolVerification {
  poolAddress: string;
  existsOnChain: boolean;
  ownerProgram: string | null;
  dexProgramLabel: string;
  lamports: number | null;
  dataBytes: number | null;
  baseMintDecimals: number | null;
  quoteMintDecimals: number | null;
  rpcEndpointHost: string;
  error: string | null;
}

export interface ClmmCurvePoint {
  price: number;
  priceChangePct: number;
  lpValueUsd: number;
  hodlValueUsd: number;
  ilUsd: number;
  ilPct: number;
  netWithEstFeesUsd: number;
}

export interface ClmmPoolComparison {
  poolAddress: string;
  name: string;
  dexId: string;
  reserveUsd: number;
  volume24hUsd: number;
  dailyTurnover: number;
  feeBps: number;
  feeSource: "parsed_pool_name" | "dex_default_assumption";
  estDailyFeeYieldPct: number;
  estHorizonFeeUsd: number;
  spoofedTvlFlag: boolean;
  spoofedTvlReason: string | null;
}

export interface ClmmPlanReport {
  generatedAt: string;
  reportHash: string;
  input: {
    poolAddress: string;
    capitalUsd: number;
    rangeLowerPct: number;
    rangeUpperPct: number;
    horizonDays: number;
    feeBpsOverride: number | null;
    activeLiquidityShare: number;
  };
  pool: PoolRecord;
  onchain: OnchainPoolVerification;
  position: {
    priceUnit: string;
    quoteIsStable: boolean;
    quotePriceUsd: number;
    spotPriceQuote: number;
    lowerPriceQuote: number;
    upperPriceQuote: number;
    spotPriceUsd: number;
    lowerPriceUsd: number;
    upperPriceUsd: number;
    virtualLiquidityL: number;
    capitalEfficiencyMultiplier: number;
    initialBaseUnits: number;
    initialQuoteUnits: number;
    initialQuoteUsd: number;
    initialBaseSharePct: number;
    initialQuoteSharePct: number;
  };
  historicalReplay: {
    barsAnalyzed: number;
    windowHours: number;
    actualReplayDays: number;
    startPriceUsd: number;
    endPriceUsd: number;
    minPriceUsd: number;
    maxPriceUsd: number;
    annualizedVolatilityPct: number;
    timeInRangePct: number;
    inRangeBars: number;
    estFeeIncomeUsd: number;
    realizedIlUsd: number;
    realizedIlPct: number;
    netPnlVsHodlUsd: number;
    netPnlVsInitialUsd: number;
    breakevenDailyTurnover: number | null;
  };
  payoffCurve: ClmmCurvePoint[];
  multiDexComparison: ClmmPoolComparison[];
  riskFlags: RiskFlag[];
  assumptions: string[];
  citations: DataCitation[];
}

export type BacktestStrategyId = "sma_cross" | "ema_momentum" | "zscore_reversion" | "donchian_breakout";
export type BacktestTimeframe = "hour" | "day";

export interface BacktestTrade {
  entryTime: string;
  exitTime: string;
  entryPrice: number;
  exitPrice: number;
  grossReturnPct: number;
  feeCostUsd: number;
  slippageCostUsd: number;
  netPnlUsd: number;
  netReturnPct: number;
  exitReason: "signal" | "stop_loss" | "end_of_window";
}

export interface BacktestEquityPoint {
  timestampSec: number;
  closePrice: number;
  strategyEquityUsd: number;
  grossEquityUsd: number;
  buyHoldEquityUsd: number;
  inPosition: boolean;
}

export interface BacktestReport {
  generatedAt: string;
  reportHash: string;
  input: {
    poolAddress: string;
    strategy: BacktestStrategyId;
    timeframe: BacktestTimeframe;
    capitalUsd: number;
    feeBps: number;
    baseSlippageBps: number;
    stopLossPct: number;
    fastPeriod: number;
    slowPeriod: number;
  };
  pool: PoolRecord;
  onchain: OnchainPoolVerification;
  executionModel: {
    orderSizeUsd: number;
    poolReserveUsd: number;
    depthImpactBps: number;
    effectiveSlippagePerSideBps: number;
    roundTripFrictionBps: number;
    antiLookaheadRule: string;
  };
  metrics: {
    barsAnalyzed: number;
    tradesCount: number;
    winRatePct: number;
    grossReturnPct: number;
    netReturnPct: number;
    buyHoldReturnPct: number;
    excessVsBuyHoldPct: number;
    totalFeesPaidUsd: number;
    totalSlippagePaidUsd: number;
    frictionDragPct: number;
    maxDrawdownPct: number;
    buyHoldMaxDrawdownPct: number;
    sharpeRatio: number | null;
    profitFactor: number | null;
  };
  trades: BacktestTrade[];
  equityCurve: BacktestEquityPoint[];
  riskFlags: RiskFlag[];
  citations: DataCitation[];
}

export interface DerivativeVenueRow {
  market: string;
  symbol: string;
  indexId: string;
  assetClass: "crypto" | "commodity_rwa" | "equity_rwa";
  perpPriceUsd: number;
  indexPriceUsd: number;
  basisPct: number;
  basisBps: number;
  rawFundingPct: number;
  fundingRateUnit: "pct_per_interval";
  fundingIntervalHours: number;
  cadenceSource: "venue_verified_1h" | "venue_default_8h" | "default_8h_assumed";
  annualizedFundingPct: number;
  openInterestUsd: number;
  volume24hUsd: number;
  estCarryNetAprPct: number;
  crowdingFlag: boolean;
}

export interface BasisMonitorReport {
  generatedAt: string;
  reportHash: string;
  assetFilter: string;
  takerRoundTripBps: number;
  spotReference: {
    asset: string;
    coingeckoSpotUsd: number | null;
    jupiterSpotSolanaUsd: number | null;
    jupiterSpotImpactBps: number | null;
    jupiterRouteLabel: string | null;
  };
  summary: {
    venuesAnalyzed: number;
    meanAnnualizedFundingPct: number;
    maxAnnualizedFundingPct: number;
    minAnnualizedFundingPct: number;
    fundingDispersionPct: number;
    meanBasisBps: number;
    totalOpenInterestUsd: number;
    highCarryVenuesCount: number;
  };
  venues: DerivativeVenueRow[];
  riskFlags: RiskFlag[];
  citations: DataCitation[];
}

export interface ExecutionTradeRow {
  txHash: string;
  blockNumber: number;
  blockTimestamp: string;
  maker: string;
  side: "buy" | "sell";
  volumeUsd: number;
  impliedPriceUsd: number;
  benchmarkPriceUsd: number | null;
  benchmarkSource: "minute_ohlc_mid" | "pool_spot_ref" | "unavailable";
  slippageBps: number | null;
  estimatedSlippageCostUsd: number | null;
  isAnomalous: boolean;
  onchainRpcCheck: {
    verified: boolean;
    feeLamports: number | null;
    computeUnits: number | null;
    err: string | null;
  } | null;
}

export interface ExecutionBucket {
  label: string;
  tradesCount: number;
  totalVolumeUsd: number;
  medianSlippageBps: number;
  meanSlippageBps: number;
  totalSlippageCostUsd: number;
}

export interface ExecutionQualityReport {
  generatedAt: string;
  reportHash: string;
  pool: PoolRecord;
  onchain: OnchainPoolVerification;
  walletFilter: string | null;
  summary: {
    tradesAnalyzed: number;
    benchmarkedTradesCount: number;
    unbenchmarkedTradesCount: number;
    buyCount: number;
    sellCount: number;
    totalVolumeUsd: number;
    vwapPriceUsd: number;
    medianSlippageBps: number;
    p90SlippageBps: number;
    totalHiddenSlippageUsd: number;
    anomalousTradesCount: number;
    rpcVerifiedSampleCount: number;
    avgTxFeeLamports: number | null;
    avgComputeUnits: number | null;
  };
  sizeBuckets: ExecutionBucket[];
  trades: ExecutionTradeRow[];
  riskFlags: RiskFlag[];
  citations: DataCitation[];
}
