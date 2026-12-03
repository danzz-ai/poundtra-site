# Poundtra — Vercel deploy

Poundtra is Danz's Funded Meme clone: prop trading for Montra memecoins on
Elysium. This directory is a static + serverless deploy of the Poundtra web
artifact (React/Vite client + server actions), built for Vercel.

## Contents

- `index.html` + `assets/` — exact copy of the artifact's built client
  (`client/dist/`). Relative asset paths, so it serves from the project root.
- `api/actions.js` — zero-dependency Node serverless function. The client
  POSTs `{ action, args, actionCallId }` to `/actions` (rewritten here to
  `/api/actions`) and expects `{ data: <result> }`; rule/validation failures
  return HTTP 200 with `{ error: "<message>" }`, exactly like the artifact.
  Actions: `getBoard`, `createAccount`, `getMyAccounts`, `buyPosition`,
  `sellPosition`, `requestPayout`. The live board is fetched server-side
  from `https://api.montramarkets.xyz/api/tokens?sort=volume&limit=100`
  (15s cache) — never from the browser, because Danz's phone blocks direct
  third-party API calls from the webview.
- `vercel.json` — rewrites `/actions` → `/api/actions`.

## Deploy

```bash
cd poundtra-deploy
vercel --prod        # or: import this folder as a Vercel project (Framework: Other)
```

No build step, no environment variables, no secrets.

## Persistence caveat

**Simulated accounts, positions and trades live only in memory.** Vercel
serverless functions have no durable disk and this deploy has no external
database (none was invented). `api/actions.js` keeps them in module-level
Maps: they survive while a function instance stays warm and **reset on cold
start** — an evaluation account opened today may be gone after the instance
is recycled (minutes to hours of idleness). The live board is unaffected: it
is re-fetched from Montra on every call and never depends on stored state.
If durable accounts are ever wanted, only `api/actions.js` needs to change:
swap the three Maps for a real store (e.g. Vercel KV / Postgres / Upstash)
behind the same helpers.

## Rules ported from the artifact (server/src/actions.ts)

- Board: MC ≥ $100k AND holders ≥ 300 AND volume24h ≥ $50k AND age ≥ 24h;
  "close" = not board but ≥ 3 of 4 checks. Board fetch failure returns
  `{ ok: false, ... }` data, never a thrown error.
- Accounts: $5,000/$49, $10,000/$89, $25,000/$199. Wallet must match
  `^0x[a-fA-F0-9]{40}$`.
- Max 10% of account per coin; max 5 open coins; open positions total max
  60% of account; only board coins can be bought.
- Loss limits: 10% total / 5% daily → failed. 10% target + ≥ 3 trading days
  → passed → funded.
- Payout: funded + ≥ 1% up; payout = 70% of profit, capped at 10% of size.
- Sells execute at the live Montra price at the moment of the trade (not a
  15-minute average); no real USDC ever leaves the wallet — trading is
  simulated.
