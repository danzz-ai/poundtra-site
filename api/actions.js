// Vercel serverless shim for Poundtra's server actions.
//
// The static Poundtra bundle calls its actions by POSTing
// `{ action, args, actionCallId }` to `./actions` (see vercel.json, which
// rewrites `/actions` to this function) and expects a JSON body of
// `{ data: <result> }`; if the body carries a truthy `error` field the
// client throws `action <name> error: <error>`. This function reproduces
// the artifact's server actions (server/src/actions.ts in the
// ts-spaces/pound artifact) exactly: the live board is fetched server-side
// from Montra's public API, and simulated accounts/positions/trades are
// enforced with the same rules.
//
// ---------------------------------------------------------------------------
// PERSISTENCE CAVEAT — READ THIS BEFORE DEPLOYING
// ---------------------------------------------------------------------------
// Vercel serverless functions have NO durable disk, and this deploy has NO
// external database (none was invented). Accounts, positions and trades
// therefore live in module-level in-memory Maps in this file: they survive
// only while the function instance stays warm and RESET ON COLD START — a
// user who opens an evaluation account may find it gone after the instance
// is recycled (minutes to hours of idleness). The live board is unaffected:
// it is re-fetched from Montra on every call (15s cache) and never depends
// on stored state. If durable accounts are ever wanted, this file is the
// only place that needs to change: swap the three Maps for a real store
// (e.g. Vercel KV / Postgres / Upstash) behind the same helpers.
// ---------------------------------------------------------------------------
//
// No dependencies, no API key. Node 18+ runtime (global fetch).
// Written as CommonJS (module.exports) so it loads on Vercel with no
// package.json and is directly require()-able for local testing.

const MONTRA_API = "https://api.montramarkets.xyz/api/tokens";
const BOARD_CACHE_MS = 15_000;

const ACCOUNT_SIZES = [
  { sizeUsd: 5000, feeUsd: 49 },
  { sizeUsd: 10000, feeUsd: 89 },
  { sizeUsd: 25000, feeUsd: 199 },
];

const WALLET_RE = /^0x[a-fA-F0-9]{40}$/;

// ---- in-memory store (see persistence caveat above) ----
const accounts = new Map(); // id -> account row
const positions = new Map(); // id -> position row
const trades = new Map(); // id -> trade row
let nextAccountId = 1;
let nextPositionId = 1;
let nextTradeId = 1;

function dayKeyUTC(d) {
  return d.toISOString().slice(0, 10);
}

function numOrNull(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ---- board (ported 1:1 from actions.ts) ----

let boardCache = null;
let boardInflight = null;

function normalizeToken(t, nowMs) {
  if (!t || typeof t !== "object") return null;
  const r = t;
  if (typeof r.address !== "string" || !r.address) return null;
  const mc = numOrNull(r.marketCapUsd);
  const holders = numOrNull(r.holders);
  const vol = numOrNull(r.volume24hUsd);
  const launchedAtMs = numOrNull(r.launchedAt);
  const ageMs = launchedAtMs != null ? nowMs - launchedAtMs : 0;
  const board =
    mc != null && mc >= 100_000 &&
    holders != null && holders >= 300 &&
    vol != null && vol >= 50_000 &&
    ageMs >= 24 * 3600 * 1000;
  const checks = [
    mc != null && mc >= 100_000,
    holders != null && holders >= 300,
    vol != null && vol >= 50_000,
    ageMs >= 24 * 3600 * 1000,
  ].filter(Boolean).length;
  return {
    address: r.address.toLowerCase(),
    name: typeof r.name === "string" ? r.name : "",
    symbol: typeof r.symbol === "string" ? r.symbol : "",
    imageUrl: typeof r.imageUrl === "string" && r.imageUrl ? r.imageUrl : null,
    priceUsd: numOrNull(r.priceUsd),
    change24hPct: numOrNull(r.change24hPct),
    marketCapUsd: mc,
    volume24hUsd: vol,
    holders,
    launchedAtMs,
    board,
    close: !board && checks >= 3,
  };
}

async function fetchBoardFresh() {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12_000);
  try {
    const res = await fetch(`${MONTRA_API}?sort=volume&limit=100`, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Montra API answered HTTP ${res.status}`);
    const j = await res.json();
    if (!j || typeof j !== "object") {
      throw new Error("Montra API returned an unexpected response");
    }
    const raw = Array.isArray(j.tokens) ? j.tokens : [];
    const nowMs = Date.now();
    const coins = [];
    for (const t of raw) {
      const c = normalizeToken(t, nowMs);
      if (c) coins.push(c);
    }
    const open = coins.filter((c) => c.board);
    return {
      coins,
      openCount: open.length,
      closeCount: coins.filter((c) => c.close).length,
      totalVolume24hUsd: coins.reduce((s, c) => s + (c.volume24hUsd ?? 0), 0),
      fetchedAtMs: nowMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function getBoardSnapshot() {
  if (boardCache && Date.now() - boardCache.fetchedAtMs < BOARD_CACHE_MS) {
    return { snap: boardCache, stale: false };
  }
  if (!boardInflight) {
    boardInflight = fetchBoardFresh()
      .then((snap) => {
        boardCache = snap;
        return snap;
      })
      .finally(() => {
        boardInflight = null;
      });
  }
  try {
    const snap = await boardInflight;
    return { snap, stale: false };
  } catch (e) {
    if (boardCache) return { snap: boardCache, stale: true };
    throw e;
  }
}

async function fetchToken(address) {
  const { snap } = await getBoardSnapshot().catch(() => ({ snap: null }));
  const hit = snap && snap.coins.find((c) => c.address === address.toLowerCase());
  if (hit) return hit;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10_000);
  try {
    const res = await fetch(`${MONTRA_API}/${address}`, {
      signal: ctl.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const j = await res.json();
    if (!j || typeof j !== "object") return null;
    const tok = j.token ?? j;
    return normalizeToken(tok, Date.now());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- account views + rules (ported 1:1 from actions.ts) ----

async function loadAccountView(row) {
  const posViews = [];
  let posValue = 0;
  for (const p of [...positions.values()].filter((x) => x.accountId === row.id)) {
    const coin = await fetchToken(p.tokenAddress);
    const price = coin ? coin.priceUsd : null;
    const value = price != null ? p.qty * price : null;
    if (value != null) posValue += value;
    posViews.push({
      id: p.id,
      tokenAddress: p.tokenAddress,
      symbol: p.symbol,
      name: p.name,
      imageUrl: p.imageUrl,
      qty: p.qty,
      costUsd: p.costUsd,
      priceUsd: price,
      valueUsd: value,
      pnlUsd: value != null ? value - p.costUsd : null,
      pnlPct:
        value != null && p.costUsd > 0
          ? ((value - p.costUsd) / p.costUsd) * 100
          : null,
    });
  }
  const equity = row.cashUsd + posValue;
  const today = dayKeyUTC(new Date());
  const dayStart = row.dayKey === today ? row.dayStartEquityUsd : equity;
  return {
    account: {
      id: row.id,
      wallet: row.wallet,
      sizeUsd: row.sizeUsd,
      feeUsd: row.feeUsd,
      status: row.status,
      cashUsd: row.cashUsd,
      equityUsd: equity,
      pnlUsd: equity - row.sizeUsd,
      pnlPct: ((equity - row.sizeUsd) / row.sizeUsd) * 100,
      dayPnlPct: dayStart > 0 ? ((equity - dayStart) / row.sizeUsd) * 100 : 0,
      tradingDays: row.tradingDays,
      targetUsd: row.sizeUsd * 0.1,
      createdAt: row.createdAt.toISOString(),
    },
    positions: posViews,
  };
}

// Applies day rollover + loss-limit / target checks after any equity change.
// Returns the (possibly updated) status string. Mutates the stored row.
function settleAccountRules(row, equityUsd) {
  const today = dayKeyUTC(new Date());
  let status = row.status;
  let dayStart = row.dayStartEquityUsd;
  let dayKey = row.dayKey;
  if (dayKey !== today) {
    dayKey = today;
    dayStart = equityUsd;
  }
  if (status === "evaluation" || status === "funded") {
    const totalLossPct = ((row.sizeUsd - equityUsd) / row.sizeUsd) * 100;
    const dayLossPct = ((dayStart - equityUsd) / row.sizeUsd) * 100;
    if (totalLossPct >= 10 || dayLossPct >= 5) {
      status = "failed";
    } else if (
      status === "evaluation" &&
      equityUsd - row.sizeUsd >= row.sizeUsd * 0.1 &&
      row.tradingDays >= 3
    ) {
      status = "passed";
    }
  }
  if (status !== row.status || dayKey !== row.dayKey) {
    row.status = status;
    row.dayKey = dayKey;
    row.dayStartEquityUsd = dayStart;
    row.updatedAt = new Date();
  }
  return status;
}

function findAccount(id, walletLower) {
  const row = accounts.get(id);
  return row && row.wallet === walletLower ? row : null;
}

// ---- validation helpers ----
// The TS source validates with zod; a failed check there surfaces as an
// action error. These helpers reproduce the same rejections with the same
// messages the TS throws carry where one exists, and a plain descriptive
// message where zod itself would have produced the error.
function needWallet(wallet) {
  if (typeof wallet !== "string" || !WALLET_RE.test(wallet)) {
    throw new Error("Invalid wallet address.");
  }
  return wallet.toLowerCase();
}
function needPositiveInt(v, label) {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return v;
}

// ---- actions ----

async function getBoard() {
  try {
    const { snap, stale } = await getBoardSnapshot();
    return {
      ok: true,
      stale,
      coins: snap.coins,
      openCount: snap.openCount,
      closeCount: snap.closeCount,
      totalVolume24hUsd: snap.totalVolume24hUsd,
      fetchedAtMs: snap.fetchedAtMs,
      error: null,
    };
  } catch (e) {
    // Never throws: the client renders the board error state from this.
    return {
      ok: false,
      stale: false,
      coins: [],
      openCount: 0,
      closeCount: 0,
      totalVolume24hUsd: 0,
      fetchedAtMs: null,
      error: e instanceof Error ? e.message : "Montra board unavailable",
    };
  }
}

async function createAccount(args) {
  const wallet = needWallet(args.wallet);
  if (typeof args.sizeUsd !== "number" || !Number.isInteger(args.sizeUsd)) {
    throw new Error("Pick a $5,000, $10,000 or $25,000 account.");
  }
  const tier = ACCOUNT_SIZES.find((t) => t.sizeUsd === args.sizeUsd);
  if (!tier) throw new Error("Pick a $5,000, $10,000 or $25,000 account.");
  const now = new Date();
  const id = nextAccountId++;
  accounts.set(id, {
    id,
    wallet,
    sizeUsd: tier.sizeUsd,
    feeUsd: tier.feeUsd,
    status: "evaluation",
    cashUsd: tier.sizeUsd,
    dayStartEquityUsd: tier.sizeUsd,
    dayKey: dayKeyUTC(now),
    tradingDays: 0,
    lastTradeDayKey: null,
    payoutNote: null,
    createdAt: now,
    updatedAt: now,
  });
  return { accountId: id };
}

async function getMyAccounts(args) {
  const wallet = needWallet(args.wallet);
  const rows = [...accounts.values()]
    .filter((r) => r.wallet === wallet)
    .sort((a, b) => b.id - a.id);
  const views = [];
  const allTrades = [];
  for (const row of rows) {
    const view = await loadAccountView(row);
    const status = settleAccountRules(row, view.account.equityUsd);
    view.account.status = status;
    // Passing an evaluation opens the funded account of the same size.
    if (status === "passed") {
      row.status = "funded";
      row.updatedAt = new Date();
      view.account.status = "funded";
    }
    views.push(view);
    const trs = [...trades.values()]
      .filter((t) => t.accountId === row.id)
      .sort((a, b) => b.id - a.id)
      .slice(0, 20);
    for (const t of trs) {
      allTrades.push({
        id: t.id,
        tokenAddress: t.tokenAddress,
        symbol: t.symbol,
        side: t.side,
        amountUsd: t.amountUsd,
        priceUsd: t.priceUsd,
        pnlUsd: t.pnlUsd,
        createdAt: t.createdAt.toISOString(),
      });
    }
  }
  allTrades.sort((a, b) => b.id - a.id);
  return { accounts: views, trades: allTrades.slice(0, 30) };
}

async function buyPosition(args) {
  const wallet = needWallet(args.wallet);
  const accountId = needPositiveInt(args.accountId, "accountId");
  if (typeof args.tokenAddress !== "string" || !WALLET_RE.test(args.tokenAddress)) {
    throw new Error("Invalid token address.");
  }
  if (
    typeof args.amountUsd !== "number" ||
    !(args.amountUsd > 0) ||
    args.amountUsd > 25000
  ) {
    throw new Error("Amount must be more than $0 and at most $25,000.");
  }
  const acct = findAccount(accountId, wallet);
  if (!acct) throw new Error("Account not found for this wallet.");
  if (acct.status !== "evaluation" && acct.status !== "funded") {
    throw new Error("This account is closed. Open a new evaluation to trade.");
  }
  const coin = await fetchToken(args.tokenAddress);
  if (!coin || coin.priceUsd == null || coin.priceUsd <= 0) {
    throw new Error("Live price unavailable for this coin right now.");
  }
  if (!coin.board) {
    throw new Error(
      "This coin is not on the board yet — only board coins can be bought. It can still be sold if you hold it.",
    );
  }
  const maxPerCoin = acct.sizeUsd * 0.1;
  if (args.amountUsd > maxPerCoin) {
    throw new Error(
      `One coin can take at most 10% of the account ($${maxPerCoin.toLocaleString()}).`,
    );
  }
  if (args.amountUsd > acct.cashUsd) {
    throw new Error("Not enough simulated cash left in this account.");
  }
  const acctPositions = [...positions.values()].filter(
    (p) => p.accountId === acct.id,
  );
  const existing = acctPositions.find(
    (p) => p.tokenAddress === args.tokenAddress.toLowerCase(),
  );
  if (!existing && acctPositions.length >= 5) {
    throw new Error("At most 5 coins open at once.");
  }
  const totalOpen = acctPositions.reduce((s, p) => s + p.costUsd, 0);
  if (totalOpen + args.amountUsd > acct.sizeUsd * 0.6) {
    throw new Error("Open positions can total at most 60% of the account.");
  }
  if (existing && existing.costUsd + args.amountUsd > maxPerCoin) {
    throw new Error(
      `One coin can take at most 10% of the account ($${maxPerCoin.toLocaleString()}).`,
    );
  }
  const qty = args.amountUsd / coin.priceUsd;
  const today = dayKeyUTC(new Date());
  const newTradingDays =
    acct.lastTradeDayKey === today ? acct.tradingDays : acct.tradingDays + 1;
  if (existing) {
    existing.qty += qty;
    existing.costUsd += args.amountUsd;
  } else {
    const pid = nextPositionId++;
    positions.set(pid, {
      id: pid,
      accountId: acct.id,
      tokenAddress: args.tokenAddress.toLowerCase(),
      symbol: coin.symbol,
      name: coin.name,
      imageUrl: coin.imageUrl,
      qty,
      costUsd: args.amountUsd,
      openedAt: new Date(),
    });
  }
  const tid = nextTradeId++;
  trades.set(tid, {
    id: tid,
    accountId: acct.id,
    tokenAddress: args.tokenAddress.toLowerCase(),
    symbol: coin.symbol,
    side: "buy",
    amountUsd: args.amountUsd,
    priceUsd: coin.priceUsd,
    pnlUsd: null,
    createdAt: new Date(),
  });
  acct.cashUsd -= args.amountUsd;
  acct.tradingDays = newTradingDays;
  acct.lastTradeDayKey = today;
  acct.updatedAt = new Date();
  return { ok: true };
}

async function sellPosition(args) {
  const wallet = needWallet(args.wallet);
  const accountId = needPositiveInt(args.accountId, "accountId");
  const positionId = needPositiveInt(args.positionId, "positionId");
  const fraction =
    args.fraction === undefined || args.fraction === null ? 1 : args.fraction;
  if (typeof fraction !== "number" || !(fraction > 0) || fraction > 1) {
    throw new Error("Fraction must be more than 0 and at most 1.");
  }
  const acct = findAccount(accountId, wallet);
  if (!acct) throw new Error("Account not found for this wallet.");
  if (acct.status === "failed") throw new Error("This account is closed.");
  const pos = positions.get(positionId);
  if (!pos || pos.accountId !== acct.id) throw new Error("Position not found.");
  const coin = await fetchToken(pos.tokenAddress);
  if (!coin || coin.priceUsd == null || coin.priceUsd <= 0) {
    throw new Error("Live price unavailable for this coin right now.");
  }
  const sellQty = pos.qty * fraction;
  const proceeds = sellQty * coin.priceUsd;
  const costPart = pos.costUsd * fraction;
  const pnl = proceeds - costPart;
  if (fraction >= 0.999999) {
    positions.delete(pos.id);
  } else {
    pos.qty -= sellQty;
    pos.costUsd -= costPart;
  }
  const tid = nextTradeId++;
  trades.set(tid, {
    id: tid,
    accountId: acct.id,
    tokenAddress: pos.tokenAddress,
    symbol: pos.symbol,
    side: "sell",
    amountUsd: proceeds,
    priceUsd: coin.priceUsd,
    pnlUsd: pnl,
    createdAt: new Date(),
  });
  const today = dayKeyUTC(new Date());
  const newTradingDays =
    acct.lastTradeDayKey === today ? acct.tradingDays : acct.tradingDays + 1;
  acct.cashUsd += proceeds;
  acct.tradingDays = newTradingDays;
  acct.lastTradeDayKey = today;
  acct.updatedAt = new Date();
  return { ok: true, pnlUsd: pnl };
}

async function requestPayout(args) {
  const wallet = needWallet(args.wallet);
  const accountId = needPositiveInt(args.accountId, "accountId");
  const acct = findAccount(accountId, wallet);
  if (!acct) throw new Error("Account not found for this wallet.");
  if (acct.status !== "funded") {
    throw new Error(
      "Payouts open once the account is funded — pass the evaluation first.",
    );
  }
  const view = await loadAccountView(acct);
  const profit = view.account.equityUsd - acct.sizeUsd;
  if (profit < acct.sizeUsd * 0.01) {
    throw new Error("A payout needs the funded account at least 1% up.");
  }
  const cappedProfit = Math.min(profit, acct.sizeUsd * 0.1);
  const payout = cappedProfit * 0.7;
  acct.status = "payout_requested";
  acct.payoutNote = `Payout of $${payout.toFixed(2)} requested ${new Date().toISOString()} — 4-day check, then USDC to ${acct.wallet}.`;
  acct.updatedAt = new Date();
  return { ok: true, payoutUsd: payout };
}

const ACTIONS = {
  getBoard,
  createAccount,
  getMyAccounts,
  buyPosition,
  sellPosition,
  requestPayout,
};

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. POST an action call." });
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      body = null;
    }
  }
  const action = body && typeof body === "object" ? body.action : null;
  const args = body && typeof body === "object" && body.args && typeof body.args === "object"
    ? body.args
    : {};

  const fn = ACTIONS[action];
  if (!fn) {
    res.status(404).json({ error: `Unknown action: ${String(action)}` });
    return;
  }

  try {
    const data = await fn(args);
    res.status(200).json({ data });
  } catch (err) {
    // Validation / rule failures: HTTP 200 with { error } — the client
    // throws `action <name> error: <error>` from this body.
    res.status(200).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
