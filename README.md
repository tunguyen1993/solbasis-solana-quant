# SolBasis

**Solana Quantitative LP Planner, Survivorship-Bias-Free DEX Backtester, Perpetual Funding & Basis Monitor, and Swap Execution-Quality Workbench — powered by CoinGecko API and Solana Mainnet RPC.**

Built for the **Superteam × CoinGecko Long Tail Hackathon — Trading & Financial Markets with CoinGecko Data**.

> **Data Attribution:** All market prices, Solana DEX pool reserves, multi-timeframe OHLCV candles, on-chain pool trades, and perpetual derivatives feeds are **[powered by CoinGecko API](https://www.coingecko.com/en/api)**.

---

## Live Demo & Screenshots

- **Demo Video (1080p HD, 02:14):** https://youtu.be/-OTqElMyY8w
- **License:** MIT

### 1. Concentrated Liquidity (CLMM) LP Position Planner & Multi-DEX Comparator
![SolBasis CLMM LP Position Planner](screenshots/01_clmm_planner.png)

### 2. Survivorship-Bias-Free Solana DEX Strategy Backtester
![SolBasis Survivorship-Free DEX Backtester](screenshots/02_dex_backtester.png)

### 3. Perpetual Funding & Spot-Perp Basis Monitor (Crypto + Tokenized Gold & Equities)
![SolBasis Perpetual Funding and Basis Monitor](screenshots/03_basis_monitor.png)

### 4. Solana Swap Execution-Quality & Hidden Slippage Audit
![SolBasis Swap Execution-Quality Audit](screenshots/04_execution_quality.png)

---

## Why SolBasis? ("Are the numbers right, and is the risk handled?")

Retail and quantitative Solana traders face four recurring numerical traps that turn seemingly profitable strategies into net losses:

1. **Overstated CLMM LP yields & spoofed-TVL scam pools:** Naive calculators extrapolate single-tick concentration multipliers (`50x`) blindly or rank wash-inflated `$1.6B`-TVL / `$50`-TVL churn pools at the top. **SolBasis** runs exact Uniswap v3 / Raydium CLMM / Orca Whirlpool piecewise liquidity math in **pool-native `quote/base` ratio** (`&currency=token`, crucial for non-stable pairs like `JUP / SOL`), matches projected fees and realized impermanent loss strictly to the identical replayed CoinGecko OHLCV window, caps concentration multipliers conservatively via `activeLiquidityShare`, and automatically flags both wash-inflated TVL and micro-TVL churn anomalies.
2. **Survivorship-biased, zero-friction DEX backtests:** Strategies that look profitable on cherry-picked winners without slippage often collapse net of real Solana DEX friction. **SolBasis** evaluates any Solana pool address CoinGecko indexes (including illiquid/collapsed pools), enforces strict **signal-on-close → fill-at-next-open zero-lookahead** execution, models constant-product pool-depth slippage scaled by `orderSizeUsd / (2 × poolReserveUsd)`, prevents stop-loss whipsaw re-entry loops, and displays Gross vs. Net equity side by side.
3. **Miscalculated perpetual carry & inverted basis conventions:** Mixing 1-hour (`Hyperliquid`, `Drift`, `dYdX`) and 8-hour (`Binance`, `OKX`, `Gate`, etc.) funding cadences—or taking `abs(funding)` on negative-funding markets—produces wildly wrong carry yields. **SolBasis** normalizes explicit venue funding cadences across crypto (`SOL`, `BTC`, `ETH`, `HYPE`) **and tokenized commodity/equity perpetuals** (`XAU` gold, `NVDA` stock), computes standard signed `(perp - index) / index` basis, and deducts 30-day amortized perp taker fees **plus round-trip (`2×`) live Solana Jupiter `$10k` spot-leg execution impact**.
4. **Hidden execution slippage on native-SOL DEX fills:** Benchmarking native-SOL swaps against static USD oracle quotes masks real AMM price impact. **SolBasis** computes true on-chain execution fill ratios directly from token amounts (`fromTokenAmount / toTokenAmount`), benchmarks each fill against CoinGecko's **containing 1-minute native pool OHLCV mid-price** (`&currency=token`, never falling back to self-referential trade VWAP), buckets hidden slippage cost by order size, and independently confirms sample transaction fees and Compute Units via Solana Mainnet RPC `getTransaction`.

---

## How CoinGecko API Is Used

SolBasis routes automatically between **CoinGecko Pro / Analyst / Lite** (`pro-api.coingecko.com/api/v3` + `pro-api.coingecko.com/api/v3/onchain`), **CoinGecko Demo**, and **Public** tiers via `.env` (with in-flight request deduplication, bounded TTL caching, and `429`-aware pacing so judges can run immediately even without an API key):

| Module | CoinGecko Endpoints Used | Analytical Output |
| :--- | :--- | :--- |
| **LP Position Planner** | `/onchain/networks/solana/pools/{pool}`, `/onchain/networks/solana/pools/{pool}/ohlcv/{hour\|day}?currency=token&token={base}`, `/onchain/search/pools`, `/onchain/networks/solana/tokens/{mint}/pools` | Exact piecewise CLMM liquidity $L$, empirical time-in-range %, `dt`-normalized volatility, matched-horizon fee vs. IL replay, breakeven Vol/TVL, same-pair Multi-DEX comparison, spoofed-TVL & micro-TVL wash screening |
| **DEX Backtester** | `/onchain/networks/solana/pools/{pool}`, `/onchain/networks/solana/pools/{pool}/ohlcv/{hour\|day}?currency=usd&token={base}` | Zero-lookahead SMA/EMA/Z-Score/Donchian replay, reserve-scaled depth slippage, Gross vs. Net friction drag, Max Drawdown, post-warmup Sharpe, dead-pool survivorship flags |
| **Funding & Basis Monitor** | `/api/v3/derivatives?include_tickers=unexpired`, `/api/v3/simple/price` | Cross-venue annualized funding APR (explicit 1h vs. 8h cadence), signed `(perp - index)/index` basis across crypto + tokenized gold (`XAU`) & stocks (`NVDA`), signed short-perp carry net of fees & Solana Jupiter spot leg |
| **Execution-Quality Audit** | `/onchain/networks/solana/pools/{pool}/trades`, `/onchain/networks/solana/pools/{pool}/ohlcv/minute?currency=token&token={base}` | Up to 300 live Solana fills benchmarked against containing 1-minute native mid-prices, median & P90 slippage bps, size-bucketed hidden USD slippage cost, MEV/anomalous fill flags |

---

## How Solana Is Used

1. **Direct Solana Mainnet RPC Pool & Mint Verification (`getMultipleAccounts`):** Confirms every analyzed pool exists on Solana mainnet, verifies its exact DEX program owner (`Orca Whirlpool`, `Raydium CLMM`, `Raydium AMM v4`, `Raydium CPMM`, `Meteora DLMM`, `PumpSwap`, `HumidiFi`), and extracts authoritative on-chain mint decimals (`parsed.type === "mint"`).
2. **Direct On-Chain Transaction Telemetry (`getTransaction`):** Verifies the top sampled DEX swaps directly against Solana Mainnet RPC to report exact transaction fees (lamports) and `computeUnitsConsumed`.
3. **Live Solana Spot Leg via Jupiter Swap v1 (`lite-api.jup.ag/swap/v1/quote`):** Quotes live `$10,000` `USDC -> SOL / WBTC / WETH / JUP` spot execution routes on Solana so cash-and-carry traders see real round-trip spot-leg price impact against perpetual funding.
4. **Phantom / Solflare Wallet Connect & Solana Actions / Blinks v2.1.3 (`/actions.json`, `GET/POST /api/actions/attest-plan`):** Constructs a spec-compliant, unsigned **0-SOL Solana Memo v2** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) transaction anchoring the SHA-256 `reportHash` of any LP Plan or Backtest Run on-chain as an immutable decision log. **Zero funds are ever moved.**

---

## Quick Start (Judges & Builders)

### Requirements
- Node.js `>= 20` (`v22+` / `v24+` recommended)

### 1. Clone & Install
```bash
git clone https://github.com/tunguyen1993/solbasis-solana-quant.git
cd solbasis-solana-quant
npm install
```

### 2. Configure Environment (Optional — Works Out of the Box!)
```bash
cp .env.example .env
```
Edit `.env` to optionally add your CoinGecko Analyst/Pro/Demo API key or a custom Solana RPC URL (never commit `.env`):
```env
COINGECKO_API_KEY=
COINGECKO_PLAN=public
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
HOST=127.0.0.1
PORT=3094
```

### 3. Run the Web Workbench
```bash
npm start
# Open http://127.0.0.1:3094
```

### 4. Run the Reproducible CLI
```bash
# Concentrated LP planner on Orca SOL/USDC Whirlpool
npm run cli -- lp --pool Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE --capital 10000 --lower 12 --upper 12 --days 7

# Zero-lookahead DEX backtest with pool-depth slippage
npm run cli -- backtest --strategy sma_cross --timeframe hour --slippage 8 --stop 8

# Perpetual funding & spot-perp basis monitor (crypto + tokenized gold/stocks)
npm run cli -- basis --asset SOL
npm run cli -- basis --asset XAU
npm run cli -- basis --asset NVDA

# Swap execution-quality & hidden slippage audit
npm run cli -- execution --pool Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE
```

### 5. Run Verification Suites
```bash
# Strict TypeScript type-check
npm run build

# Offline deterministic mathematical invariants & HTTP security tests (8 tests)
npm test

# Live integration tests against CoinGecko, Solana Mainnet RPC, Jupiter, and Blink Memo v2 (5 tests)
npm run test:live
```

---

## Project Architecture

```text
solbasis-solana-quant/
├── src/
│   ├── env.ts                 # Zero-dependency .env loader
│   ├── types.ts               # Strict domain models
│   ├── clients/
│   │   ├── coingecko.ts       # CoinGecko Core + Onchain API client (Pro/Demo/Public routing, dedup, pacing, spoofed-TVL detector)
│   │   ├── solana.ts          # Solana Mainnet RPC pool/mint/tx verification + 0-SOL Memo v2 Blink builder
│   │   └── jupiter.ts         # Live Jupiter Swap v1 spot-leg impact quoting
│   ├── engine/
│   │   ├── clmm.ts            # Exact CLMM piecewise liquidity, matched-horizon replay, Multi-DEX comparison
│   │   ├── backtest.ts        # Zero-lookahead DEX simulator with reserve-scaled slippage & stop-loss reset
│   │   ├── basis.ts           # Cross-venue funding cadence, signed basis & short-perp carry monitor
│   │   └── execution.ts       # Pool-native quote/base swap slippage audit vs. 1m OHLCV mid-prices
│   ├── server.ts              # HTTP REST API, per-IP rate limiting, static Almanac UI, Solana Actions/Blinks v2.1.3
│   └── cli.ts                 # Headless JSON CLI
├── public/                    # Hallmark Almanac HTML/CSS/JS workbench + real SVG quantitative charts
├── tests/
│   ├── math_and_unit.test.ts  # Mathematical invariant proofs & HTTP fail-closed security tests
│   └── live_integration.test.ts # Live end-to-end integration tests
└── screenshots/               # Rendered live desktop screenshots
```
