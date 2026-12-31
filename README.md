# SpotTerminal

**[spotterminal.com](https://spotterminal.com)** · operated by LiqFlow LLC

An open-source, CEX-style trading terminal for Solana spot. Manifest is the primary venue; the
book view aggregates every Manifest market for a pair (including inverted listings) and shows
Archer's depth alongside it.

![SpotTerminal: the SOL/USDC order book, the real-trades chart and the order form](backend/scripts/og-screenshot.jpg)

- **0% trading fees.** SpotTerminal adds none and Manifest charges none, so limit orders only cost
  Solana's network fee. Market orders go through Jupiter: the pools' own fees are in the price.
- **No account, no custody.** Connect a wallet; only its signature moves your funds.
- **A market for any token.** If a pair has no order book, create one from the app.
- **Three charts per pair:** *Manifest* (its order book only), *All DEXs* (Jupiter's price, the default)
  and *Real trades* (what the pair really traded at, without dust). Your chart, interval, indicators,
  timezone and scale are kept in the browser.
- **Orders on the chart and in the book.** With Advanced Charts, drag an order's line to move it, or
  cancel or collect it from there.
- **Every market at once:** open orders, *Collect all* and *Cancel all* cover all your markets.
- **Your history:** your own trades per market, orders placed through any Manifest app, and CSV
  exports for five tax apps, read from the chain.

## Venues

Jupiter's router lists four on-chain order-book venues: Manifest, Archer, Phoenix and OpenBook V2.
Activity and book quality, measured on-chain from mainnet on October 4, 2026:

| Venue | Activity | Book quality | Retail limit orders | Verdict |
|---|---|---|---|---|
| **Manifest** | ~31k tx/h, 3,830 markets (896 two-sided) | SOL/USDC spread 0.03–0.36%; stables and LSTs at 0.002%; tokenized stocks (NVDAx, AMD…) | Yes, zero fees. Jupiter fills the whole book. | Primary venue |
| **Archer** | ~40k tx/h, 82 markets | Professional market-maker quotes | Yes, but a user's book only gets Jupiter flow if whitelisted in a registry (by Telegram DM). Per-market fees. API needs a key. | Depth shown in the book; liquidity taken through Jupiter; orders never placed there |
| Jupiter Limit V1 | ~78 tx/h | Mostly stale orders from 2024–25 | Via API, 0.1% fee on fill. Proceeds go straight to the wallet. | Not used (deprecated) |
| Phoenix (spot) | ~8 tx/h | Abandoned: JitoSOL/USDC 50 / 195, EURC 1.11 / 1.20 | Technically yes | Skip. Ellipsis pivoted Phoenix to perps (late 2025); imperial.space aggregates those perps. |
| OpenBook v1 / v2 | v1 ~1.7k tx/h (cranks), v2 ~26 tx/h | SOL/USDC 50 / 600 | Yes | Skip |

## Routing

- **Market orders** go through Jupiter's Swap API v2 (`/build`).
- **Limit orders** take Jupiter's better price first when Jupiter can beat the limit after the
  swap's network and priority fee. The rest rests on Manifest (no fees, and Jupiter routes
  through every order on the book), in the busiest Manifest market for the pair.
- **Archer** depth and trades are shown (trades marked with the A badge). Its liquidity is taken
  through Jupiter, which routes to it. Resting orders never go there: a user's Archer book only
  gets aggregator flow if Archer whitelists it, and fills stay in that book until withdrawn.
- **Pairs with no Manifest market** trade with market orders only, through Jupiter, or anyone can
  create a Manifest market for the pair (~0.007 SOL; SOL and USDC are the preset quotes). The
  market search finds existing empty markets first, so nobody creates a duplicate.

## Wallet abstraction

Users never wrap SOL or deposit by hand. Every approval is one ordinary transaction, valid for
half a minute; nothing is signed in advance or kept for later. Unlocking a wallet and a Ledger can
take longer than that: an approval that comes too late is never sent, and the app asks the wallet
again with a fresh request for the same thing (`hooks/useSign.js`). A wallet may also refresh the
blockhash itself after the review (Ledger's two-step signing); nothing else in it may change.

- **Placing an order** creates token accounts, wraps SOL if needed, claims a Manifest seat, deposits
  what the order locks (using what already waits in that market first), places it, and sends
  everything else waiting there back to the wallet (SOL unwrapped).
- **Fills** are credited by Manifest to the trader's balance inside the market, and only the owner's
  signature can move them. A filled order shows as *Filled · withdraw* in Open orders (with a push
  notification if they're on) until its owner collects it: with Withdraw, or by cancelling or
  placing any order on that market.
- **Partial fills** can be withdrawn while the order keeps resting. An order filled all but a sliver
  nobody will take offers Collect, which cancels the rest and moves everything to the wallet.
- **Collect all** (Open orders) does that for every market at once: it lists what will arrive, with a
  tick box per market, then sends one transaction per market under a single approval. Expired orders
  and slivers are closed; orders still trading are left alone. A fill is only offered once the order is known to have filled, by the same check
  that records it (`orders/keeper.js`), so what's collected and what's in the history can't disagree.
- **Cancel all** works the same way, for every market or only the open one.
- **Cancelling** also collects what's waiting in that market. **Editing** only moves the order: what it had
  filled stays in the market, still recorded as that order's (`leftWaiting`), until it's collected.
  On the book an edit is a new order, but it's shown as the same one (`orderTotals`): its amount and fills
  include what it filled before, and it keeps its original time. Open orders and the edit window show what
  remains next to how much of the whole has filled.

Until December 29, 2026 each order also signed a durable-nonce *claim* that the keeper submitted
when it filled, so proceeds arrived by themselves. Wallets warn about durable nonces, rightly: such a
transaction never expires. It was removed. Orders placed with one keep it until they fill, are
cancelled or are edited (the last two are ordinary transactions and discard it: a claim can't be sent
without the keeper's signature). The **Account** page (`/account`) refunds the rent of the nonce
accounts created back then (`SystemProgram.nonceWithdraw`), the one place that still touches a nonce.

Verified against the real Manifest program on a local validator (`test/localnet-e2e.mjs` plus a
UI test with a mock wallet):

- a filled order (sell and buy) is withdrawn in full, and SOL proceeds arrive as native SOL;
- a partial fill then cancel returns everything;
- the next order uses what a filled one left, and returns the rest;
- cancelling one order isn't mistaken for another's fill, and neither is cancelling elsewhere;
- no order, cancel, edit or withdraw contains a nonce instruction;
- orders placed with a claim still pay out by themselves.

Bugs in Manifest's SDK this has to route around:

- The SDK's core deposit/withdraw builders add a byte the program rejects, so those two
  instructions are hand-encoded (`venues/manifest/instructions.js`).
- The program no longer emits `PlaceOrderLog`. Sequence numbers are read from the batch-update
  return data instead (`venues/manifest/fills.js`).

## Open risks

As of December 30, 2026:

- **Transactions expire in about 33 seconds** (150 blocks, at 0.22 s a block), which is short for a
  hardware wallet. The app asks again when an approval comes too late (above), but can't make one
  transaction last longer.
- **Proceeds wait for their owner.** A filled order's proceeds stay in the market until the user
  withdraws them, so users have to come back (or turn notifications on).
- **Keeper needs SOL** (~0.00001 per claim) while orders placed with a claim are still open. If it runs
  dry, their owners withdraw by hand.
- **Global orders.** Some Manifest liquidity is "global" (capital shared across markets) and may
  be unbacked at match time, so the book can overstate depth slightly.
- **Custody posture.** The server stores the pre-signed claims of orders from before December 29,
  2026 that are still open. A leaked claim can only ever pay its own user, but treat the store as
  sensitive anyway.

## Layout

- `backend/` Node API (Express, ESM)
  - `venues/manifest/markets.js` incremental market scan (Helius getProgramAccountsV2), polled
    live books (one getMultipleAccounts per tick for all viewed markets), 24h volume from on-chain
    counters. No RPC websockets: Helius bills streaming at 20 credits/MB, and Manifest's log
    stream alone is ~0.9 GB/hour (it exhausted the plan on Oct 5, 2026).
  - `venues/manifest/inferFills.js` trades inferred from successive market snapshots
  - `venues/manifest/fills.js` FillLog / batch-update return-data parsing for our own transactions
  - `venues/manifest/instructions.js` core-program instructions and exact price/claim math
  - `venues/archer/archer.js` Archer market list (one filtered program-accounts call every few
    hours) and books from Archer's public WebSocket, subscribed only while a pair is viewed
  - `marketdata/` trades and 1m candles (saved; GeckoTerminal backfill), aggregated books, all-DEX chart,
    real-trades chart (direct trades plus the price through SOL or USDC, which is held inside
    the pair's Manifest bid and ask: `realPools.js` from the busiest pools when opened,
    `realChart.js` minute by minute for pairs that barely move), and `matchFills.js`, which gives
    your own fills the time and transaction of the market's trades
  - `orders/` order service (prepare/verify/submit/cancel, Jupiter swaps), order store, keeper,
    ledger (what moved into / out of SpotTerminal and every fill, per wallet)
  - `history/chainHistory.js` a wallet's history from its own transactions on-chain: Manifest
    orders placed through any app (placements, cancels, deposits, withdrawals, fills on arrival),
    Jupiter swaps and payout accounts. `data/history/` only caches parsed transactions.
  - `tax/exports.js` CSV exports for Koinly, CoinTracker, CoinLedger, Awaken and CoinTracking
  - `test/localnet-e2e.mjs` end-to-end tests against the real Manifest program on a local validator
  - `test/tx-e2e.mjs` transaction failure modes (slow/rejected/changed approvals, stale state)
  - `scripts/make-og-image.mjs` the link-preview image
- `frontend/` React + Vite; charts by TradingView Advanced Charts when its licensed bundle is
  installed, Lightweight Charts otherwise
- `deploy/` example nginx config
- `scripts/` the one-command runner behind `npm start`, charting-library setup, the deploy script

## Run it locally

You need [Node.js](https://nodejs.org) 20 or newer and git. A wallet browser extension (Phantom,
Solflare, Backpack, ...) to trade.

```bash
git clone https://github.com/liqflow-llc/spot-terminal.git
cd spot-terminal
npm start
```

Then open http://localhost:5180. The first run installs the packages (a minute or two); after
that it starts in seconds. `npm start` runs the API (port 3020) and the app (port 5180) together
in one terminal; Ctrl+C stops both. To run them separately instead: `npm start` in `backend/`,
and `npm run dev` in `frontend/` (each after `npm install`).

That's it. Notes:

- **Settings are optional.** There's no `.env` to create: every setting has a working default.
  To change one, copy [`.env.example`](.env.example) to `.env` and edit it (`.env` is never
  committed, so your keys stay on your machine and `git pull` never conflicts with it).
- **RPC.** No key needed: without a `.env` the backend uses a shared free-plan
  [Helius](https://helius.dev) key that ships with the project. Everyone running the app without
  their own key shares its monthly credits, so if it runs out (or is rotated), put your own free
  key from [dashboard.helius.dev](https://dashboard.helius.dev) in `.env` as `HELIUS_API_KEY`. Any
  other provider works through `RPC_URL` / `WS_URL`. Every setting is described in
  [`.env.example`](.env.example).
- **It trades on mainnet with real funds.** Orders you place locally are real Manifest orders.
- **Keeper keypair.** On first start the backend creates one at `data/keeper.json`. It only pays the
  fee for orders placed with a pre-signed claim (before December 29, 2026): a new install doesn't
  need to fund it.
- **Charts.** The app draws charts with TradingView's open-source
  [Lightweight Charts](https://github.com/tradingview/lightweight-charts). spotterminal.com uses
  TradingView's [Advanced Charts](https://www.tradingview.com/advanced-charts/) (drawing tools,
  indicators, draggable order lines), which is free but licensed: it can't be in this repo. If
  you have access, put their `charting_library` repository next to this one (or set
  `CHARTING_LIBRARY_SRC`) and run `./scripts/setup-charting-library.sh`; the app picks it up.
- **Data.** Market data needs no keys: Jupiter (prices, token list, routing, the all-DEX chart),
  DexScreener and GeckoTerminal (fallbacks). Everything the server stores is in `data/`.

## Self-hosting

```bash
./scripts/deploy.sh     # installs, builds frontend/dist, (re)starts the server under pm2
```

The backend serves the built frontend itself (`frontend/dist`), so one Node process on one port
is the whole site; put nginx or another proxy with HTTPS in front (an example config is in
`deploy/`). Settings for your host go in `.env`, or in `ecosystem.local.js` (pm2: Node binary,
port, keeper keypair) and `scripts/deploy.local.sh` (build environment), which aren't committed.
Run exactly one instance: two keepers would submit the same payouts.

Running it under your own name? Change `frontend/src/brand.js` (name and domain), the title and
analytics domain in `frontend/index.html`, and who operates it in
`frontend/src/legal/legalMeta.js`. Then make your own link-preview image with
`backend/scripts/make-og-image.mjs`. The Terms and Privacy pages describe spotterminal.com's
operator (LiqFlow LLC): rewrite them for yours.

## Tests

These need the [Solana CLI](https://docs.anza.xyz/cli/install) 4.x (Manifest's program is SBPF v3,
which older validators can't load) and, for the UI suites, Chrome.

```bash
solana-test-validator --reset --ledger /tmp/ledger \
  --url https://api.mainnet-beta.solana.com \
  --clone-upgradeable-program MNFSTqtC93rEfYHB6hF82sKdZpUDFWkViLByLd1k1Ms
cd backend && node test/localnet-e2e.mjs   # order/fill/withdraw/cancel mechanics
cd frontend && npm run build:test && cd ../backend && node test/ui-e2e.mjs
                                            # the real UI in Chrome with a mock wallet (builds to dist-test, never dist)
```

Transaction failure modes have their own suite, which starts its own validator with 50 ms slots
(a blockhash dies in ~8 s instead of ~30 s) so slow approvals reproduce in seconds:

```bash
cd frontend && npm run build:test && cd ../backend && node test/tx-e2e.mjs
```

The tax CSV formats (each app's exact template headers, dates, currencies) have a quick unit test,
and localnet-e2e reconciles the tax ledger against what SpotTerminal holds on chain:

```bash
cd backend && node test/tax-exports.test.mjs
cd backend && node test/match-fills.test.mjs  # My trades and Market trades show the same trade at the same time
cd backend && node test/trade-store.test.mjs  # the trades list: kept across a restart, earlier trades filled in once
cd backend && node test/real-chart.test.mjs   # the real-trades chart: dust, the price through SOL, collecting history
cd backend && node test/real-pools.test.mjs   # the same for every other market: which pools, how they combine
cd backend && node test/gecko-queue.test.mjs  # the shared price-data queue: charts first, background work never starved
cd backend && node test/near-claim.test.mjs   # when the keeper counts an order as filled, and older orders' payouts
```

The UI and transaction suites fail on any request that ends in "Something went wrong" (an internal error).

## License

[MIT](LICENSE) © LiqFlow LLC. TradingView's Advanced Charts, when installed, is under
TradingView's own license; Lightweight Charts is Apache-2.0.
