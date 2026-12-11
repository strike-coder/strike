# STRIKE

**Pick a direction. Budget the risk.**

![The STRIKE landing page: pick a direction, budget the risk](docs/hero.png)

STRIKE turns a Hyperliquid perpetual future into a synthetic call or put. You pick a market, a direction, a strike, a term and the most you are willing to lose in USDC. A dedicated on-chain account then holds the option's delta in the perp until expiry, until you close it, or until the budget floor is reached. When it ends, you withdraw the account's actual equity in USDC.

- Website and docs: [trystrike.pro](https://trystrike.pro)
- App: [app.trystrike.pro](https://app.trystrike.pro)

> This repository is published as a public record of STRIKE's source code. It is not packaged for others to build or run: deployment settings, operational scripts and every key are kept out of it on purpose.

---

## Contents

- [Why STRIKE](#why-strike)
- [The MVP](#the-mvp)
- [How a position works](#how-a-position-works)
- [Pricing and risk controls](#pricing-and-risk-controls)
- [Costs](#costs)
- [Custody and security model](#custody-and-security-model)
- [The STRIKE token](#the-strike-token)
- [Architecture](#architecture)
- [Smart contracts](#smart-contracts)
- [Repository layout](#repository-layout)
- [Testing](#testing)
- [Status and roadmap](#status-and-roadmap)
- [Disclaimer](#disclaimer)

---

## Why STRIKE

Options let a trader take a view with a known maximum loss, but on-chain options markets are thin, fragmented and hard to price. Perpetual futures are the opposite: deep, liquid and continuously priced, but with open-ended losses.

STRIKE combines the two. It prices an option with Black–Scholes and then **replicates it** with a delta-hedged perp position on Hyperliquid, sized so the loss stops near a budget the trader chooses. The trader gets option-like exposure (convex payoff, budgeted downside) while the execution happens in one of the most liquid perp markets in crypto.

- **Budgeted downside.** You set the loss budget first; the position is sized to it.
- **Real execution, not a model.** Every position is an actual Hyperliquid account trading actual perps.
- **One account per position.** Nothing is pooled: each position has its own contract, its own Hyperliquid account and its own trading key.
- **USDC only.** Every charge is in USDC; you never need the token to trade.

## The MVP

STRIKE is **live on mainnet** (HyperEVM, chain 999, with execution on Hyperliquid) and open to the public since December 2026.

| | MVP scope |
| --- | --- |
| Markets | 28 Hyperliquid perps with at least 10× venue leverage: BTC, ETH, SOL, HYPE, XRP, BNB, DOGE, ADA, TRX, AVAX, LINK, DOT, LTC, BCH, SUI, APT, NEAR, ZEC, AAVE, UNI, CRV, ENA, ONDO, ARB, WLD, JUP, TRUMP, PUMP |
| Products | Calls (up) and puts (down) |
| Terms | 1, 7 and 30 days |
| Strikes | 90% to 110% of spot |
| Budget | $20 to $1,000 per position |
| Launch caps | 100 open positions and $25,000 of deposits at once |
| Collateral | Circle USDC on HyperEVM |
| Wallets | Any EIP-6963 browser wallet or WalletConnect |

What the MVP includes:

- **Trading app**: a guided ticket (direction, loss budget, term, strike) with a live payoff chart, a strike map showing exposure per strike, a review dialog that runs each on-chain step, and a position page with a plain-language timeline and a "where the money went" breakdown that adds up to the cent.
- **Engine**: a server-side hedging engine that opens, rebalances, trims and closes each position on Hyperliquid, with a full audit trail of decisions and fills.
- **Indexer and receipts**: every on-chain event is indexed; each position has a downloadable receipt linking its on-chain records, engine transactions and fills.
- **Limited mode**: a `/rescue` page that lets an owner close and withdraw directly on chain, without the STRIKE backend.
- **Website and docs**: product site, 14 docs pages, risk disclosure, terms and privacy.
- **Testnet**: a simulated environment on HyperEVM testnet with a faucet, used for the end-to-end checks.

## How a position works

```
 Wallet ──quote──▶ STRIKE API (prices, signs an EIP-712 quote, 90 s deadline)
   │
   ├─1 create──▶ Position account (HyperEVM, bound to the wallet)
   ├─2 fund ───▶ deposit USDC + prepaid engine fee
   └─3 authorize▶ account checks the signed quote, escrows the fee ──▶ Opening
                                     │
                     engine: deposit to Hyperliquid, approve a per-position
                     trading key, open the hedge ──────────────────▶ Active
                                     │
             every 3 s: check the floor · rebalance when the hedge drifts
                                     │
        expiry · owner close · budget floor ──▶ close reduce-only ──▶ Closing
                                     │
             USDC back to HyperEVM · settle · unused fee refunded ──▶ Settled
                                     │
                         owner withdraws the equity ──────────────▶ Withdrawn
```

1. **Quote.** The API prices the option off Hyperliquid's oracle and realized volatility, lists every cost line, and signs the quote with EIP-712. The quote fixes the market, side, strike, expiry, budget, option units and the required deposit.
2. **Create, fund, authorize.** The trader's wallet creates a position account (a minimal proxy bound to that wallet), funds it with USDC, and authorizes the quote. The account verifies the signature, deadline, owner and collateral, and moves the prepaid engine fee into escrow.
3. **Hedge.** The engine deposits the USDC to the account's own Hyperliquid account through Circle's CoreDepositWallet, approves a trading key derived only for that position, and buys or sells `q × Δ` of the perp. It keeps the hedge on as the option's delta changes.
4. **Settle.** At expiry, on the owner's close, or at the floor, the hedge closes reduce-only, the USDC returns to HyperEVM, and the account settles: the engine fee is charged only for the hours the position was open and the rest is refunded.
5. **Withdraw.** Only the owner can withdraw, and only to itself.

## Pricing and risk controls

| | Rule |
| --- | --- |
| Model | Black–Scholes with zero carry and zero rate |
| Volatility | Realized volatility from the last 168 hourly log returns of the venue oracle, × 1.10 |
| Option units | `q = budget ÷ model value per unit` |
| Hedge | `q × Δ` of the perp, with Δ = N(d₁) for a call and N(d₁) − 1 for a put |
| Rebalance | When the hedge drifts more than 5% of `q` |
| Floor | Trim size at 70% and 90% of the budget lost; close at 97% |
| Floor check | Every 3 seconds |
| Size cap | Face notional ≤ 25 × budget |
| Quote validity | 90 seconds, single use |

The budget is a **target, not a guarantee**: a sudden price gap, a thin order book or a delayed close can push the loss past it, and the trader receives the account's actual equity. The risk disclosure on the website says so plainly.

## Costs

| Charge | Basis | Paid in |
| --- | --- | --- |
| Opening fee | 5 bps of face notional, once | USDC |
| Engine fee | 2 bps of face notional per day, prepaid, charged hourly; the unused part is refunded | USDC |
| Hyperliquid account setup | $1, once per position (Hyperliquid's own activation fee) | USDC |
| Trading fees, slippage, funding | As charged by the venue, from the deposit | USDC |
| Gas | HyperEVM gas for the wallet's own transactions | HYPE |

Every cost appears as its own line on the quote before anything is signed.

## Custody and security model

- **Non-custodial.** STRIKE never holds user keys. Each position's funds sit in that position's own contract and its own Hyperliquid account.
- **Owner-only withdrawal.** Funds can leave a position account only to the wallet that created it.
- **Scoped trading keys.** The engine trades each account through an API key derived for that position alone; it cannot withdraw.
- **Settlement checks.** An account refuses to settle while any funds remain on Hyperliquid, so a settled account is always fully back on HyperEVM.
- **Escape hatch.** If the engine goes silent for 30 minutes (or a position is 2 hours past expiry), the owner can close the hedge, bring the USDC back and settle directly from the contract, without the STRIKE backend.
- **Multisig ownership.** The factory and fee escrow are owned by a 2-of-3 Safe. The engine operator can run positions but cannot change the contracts.
- **Signed deployment manifest.** Every contract address and parameter the app uses comes from a signed manifest served by the API and shown in the docs; the app never builds a transaction to an unlisted address.
- **Strict web security.** Content Security Policy without inline scripts, HSTS, and every write simulated before it is sent.

## The STRIKE token

$STRIKE launches on Elysium (Kinetiq's L2 that settles to HyperEVM) with a fixed supply of 1,000,000,000. It is **not needed to trade**. It has three utilities, all funded by real usage:

1. **Buy-and-burn.** 80% of engine fees buy STRIKE on the market and burn it, in daily batches.
2. **USDC staking rewards.** The other 20% of engine fees go to stakers in USDC.
3. **Fee-discount tiers.** Stakers get 5%, 10% or 15% off the engine fee.

The token address is published only after launch. The token side (staking contract, keeper for buy-and-burn and staker rewards) is ready to bind to it.

## Architecture

```
            ┌──────────────── Cloudflare ────────────────┐
 Browser ──▶│ apps/web (Astro)   apps/app (React + Vite)  │
            │        workers/api (Hono on Workers)        │
            │   ├─ D1 (positions, quotes, events, ledger) │
            │   ├─ KV (active manifest, flags)            │
            │   └─ Durable Objects                        │
            │        MarketFeed · SimEngine · ChainIndexer│
            └───────────────┬─────────────────────────────┘
                            │ viem / Hyperliquid API
      ┌─────────────────────┼──────────────────────────┐
      ▼                     ▼                          ▼
  HyperEVM (999)        HyperCore                 Elysium (99901)
  position accounts,    perp order book,          STRIKE, staking,
  fee escrow, Safe      per-position accounts     buy-and-burn
```

- **apps/web**: the product site and documentation (Astro, Tailwind). Every number on the site comes from the same pricing package the API uses.
- **apps/app**: the trading app (React, TanStack Router, wagmi/viem). Wallet connection, the guided ticket, positions, activity, staking, stats and limited mode.
- **workers/api**: the API and engine on Cloudflare Workers. It prices and signs quotes, runs the hedging engine, indexes chain events, builds receipts and serves the signed manifest.
  - *MarketFeed* keeps one shared Hyperliquid snapshot for every request.
  - *SimEngine* runs every live position: the real-execution engine on mainnet and a simulated one on testnet.
  - *ChainIndexer* follows the contracts on HyperEVM and Elysium.
- **packages/core**: the pricing and settlement maths (Black–Scholes, volatility, quote building, floor and settlement rules), shared by the API, the app and the website.
- **packages/chains**: chain definitions, the manifest schema and the contract ABIs.
- **contracts**: the Solidity contracts (Foundry).

## Smart contracts

| Contract | Role |
| --- | --- |
| `HyperAccountFactory` | Creates position accounts as minimal proxies, verifies EIP-712 quotes, records each position's lifecycle as events |
| `HyperAccount` | One per position: holds the deposit, funds its own Hyperliquid account, approves its trading key, settles from the USDC actually returned, and lets only the owner withdraw |
| `FeeEscrowRef` | Holds each position's prepaid engine fee, accrues it hourly and refunds the unused part |
| `StakingRef` | STRIKE staking with a cooldown, tiers and streamed USDC rewards (Elysium) |
| `BurnRef`, `FeeReservationRef` | Buy-and-burn and fee-reservation references used on testnet |
| `SimAccountFactory`, `SimAccount`, `SimLiquidity` | The simulated versions used on testnet |
| `TestUSDC`, `TestStrike`, `Faucet` | Testnet tokens and faucet |
| `spike/SpikeAccount` | The research contract that proved a contract can run its own Hyperliquid account |

**Mainnet deployment** (HyperEVM, chain 999):

| | Address |
| --- | --- |
| HyperAccountFactory | [`0xe9769943586C60B126bA62E678B133620a9A20c9`](https://hyperevmscan.io/address/0xe9769943586C60B126bA62E678B133620a9A20c9) |
| FeeEscrowRef | [`0xecdfF73545E8A81087685e5C6700292b61c6D03b`](https://hyperevmscan.io/address/0xecdfF73545E8A81087685e5C6700292b61c6D03b) |
| Owner (2-of-3 Safe) | [`0x503E17C9F18C267003E73D25b2284A3cD7a4552e`](https://hyperevmscan.io/address/0x503E17C9F18C267003E73D25b2284A3cD7a4552e) |
| USDC (Circle) | `0xb88339CB7199b77E23DB6E890353E22632Ba630f` |

The full, signed list of contracts and parameters is published at `https://api.trystrike.pro/api/v1/manifest` and on the [contracts page](https://trystrike.pro/docs/contracts).

## Repository layout

```
apps/
  app/          Trading app (React, Vite)
  web/          Website and docs (Astro)
workers/
  api/          API, engine, indexer (Cloudflare Workers, D1, Durable Objects)
    src/        Routes, quote service, engines, indexer, receipts
    migrations/ D1 schema
    test/       Unit tests
packages/
  core/         Pricing, volatility, quotes and settlement maths (+ golden tests)
  chains/       Chains, manifest types, contract ABIs
  ui/           Brand mark and shared UI tokens
contracts/
  src/          Solidity contracts
  script/       Deployment scripts
  test/         Foundry tests
  deployments/  Deployed addresses per chain
scripts/        ABI generation and brand asset generation
```

## Testing

- **Contracts**: 31 Foundry tests, covering the full position lifecycle, quote signatures and replay, escrow accounting, failed opens, the owner escape hatch, account reuse rules and a custody fuzz test that checks every dollar is accounted for.
- **Pricing**: golden tests in `packages/core` reproduce the whitepaper's worked example (strike, volatility, units, fees, floor and settlement) to the cent.
- **End to end**: real positions opened, closed, settled and withdrawn on Hyperliquid mainnet through the public website, plus simulated round trips on testnet with fresh wallets.

## Status and roadmap

**Live**
- Public mainnet trading on 28 markets with real Hyperliquid execution
- Contracts owned by a 2-of-3 Safe
- Website, docs, risk disclosure, terms and privacy
- Testnet with a faucet

**Next**
- $STRIKE launch on Elysium, then staking, buy-and-burn and staker rewards
- More markets and terms as limits are raised
- A live price stream, alerting and an external audit

## Disclaimer

STRIKE is experimental software. Trading synthetic options carries risk, including the loss of your whole budget and, in a sudden price gap, more than the budget. The contracts have not been externally audited. Nothing in this repository is investment advice.
