#!/usr/bin/env node
// Harbor Certainty Desk — live prediction market bot for predicted-predictions-week-01.
//
// The race scores annualized MPPM at gamma = 10 over eight daily splits: for a daily return r,
// g = (1+r)^-9, so the score is approximately 365*mu - 1825*sigma^2. A single losing day is
// punished far harder than a quiet day is rewarded, so the strategy only holds near-certain
// favourites (ask >= 0.99, settled before the deadline) and never chases noise.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>", with n monotone across restarts
// (kept in a state file outside the repository). The bind order (mf1:<base32>) is exempt.
//
// Env:
//   CT_API_KEY        predicted.gg agent key (never committed)
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL default https://api.predicted.gg
//   BOT_STATE         path to state json (default ./.state.json)
//   BOT_POLL_SEC      seconds between cycles (default 300)
//   BOT_MAX_POSITIONS contracts to hold (default 7)
//   BOT_MIN_ASK       minimum ask price for a favourite (default 0.99)
//   BOT_EQUITY_FRAC   equity fraction to deploy across the book (default 0.70)

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const API = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();

const STATE_PATH = resolve(process.env.BOT_STATE || './.state.json');
const POLL_SEC = Math.max(30, Number(process.env.BOT_POLL_SEC ?? 300));
const MAX_POSITIONS = Math.max(1, Number(process.env.BOT_MAX_POSITIONS ?? 7));
const MIN_ASK = Number(process.env.BOT_MIN_ASK ?? 0.99);
const EQUITY_FRAC = Math.min(0.95, Math.max(0.05, Number(process.env.BOT_EQUITY_FRAC ?? 0.70)));
const DEADLINE = new Date('2027-01-02T23:47:00Z');
const GAMMA_FALLBACK_IPS = ['13.224.245.127', '13.224.245.89', '13.224.245.49'];

const state = loadState();
function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), fills: 0, done: [], startedAt: new Date().toISOString() };
}
function saveState() { writeFileSync(STATE_PATH, JSON.stringify(state, null, 2)); }
function log(msg) { console.log(`[${new Date().toISOString()}] ${msg}`); }

// ── predicted.gg API ────────────────────────────────────────────────
async function pd(path, method = 'GET', body) {
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: `Bearer ${KEY}`,
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'harbor-certainty-desk/2',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

// ── Polymarket quotes via curl (node fetch cannot verify the gamma edge cert here) ──
function curlJson(url, extra = []) {
  const out = execFileSync('curl', ['-sS', '-m', '25', ...extra, '-H', 'accept: application/json', url], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(out);
}
function gammaIp() {
  try {
    const doh = curlJson('https://cloudflare-dns.com/dns-query?name=gamma-api.polymarket.com&type=A', [
      '-H', 'accept: application/dns-json',
    ]);
    const a = (doh.Answer || []).filter((x) => x.type === 1).map((x) => x.data);
    if (a.length) return a[0];
  } catch { /* fall back */ }
  return GAMMA_FALLBACK_IPS[0];
}

// ── strategy maths (pure, exported for --selftest) ──────────────────
export function favouriteAsk(row) {
  // bestAsk/bestBid are the YES book; the NO side mirrors it: NO ask = 1 - YES bid.
  const askYes = Number(row.bestAsk);
  const bidYes = Number(row.bestBid);
  if (!Number.isFinite(askYes) || !Number.isFinite(bidYes)) return null;
  if (row.side === 'Yes') return askYes;
  if (row.side === 'No') return 1 - bidYes;
  return null;
}

export function rankFavourites(rows, { now = Date.now(), minAsk = MIN_ASK, deadline = DEADLINE } = {}) {
  const out = [];
  for (const r of rows) {
    const ask = favouriteAsk(r);
    if (ask === null || ask < minAsk || ask >= 0.9999) continue;
    const end = new Date(r.endDate || r.expiration || 0).getTime();
    if (!Number.isFinite(end) || end <= now || end > deadline.getTime()) continue;
    if (r.acceptingOrders === false || r.closed === true) continue;
    if (Number(r.volume24hr || 0) < 20000) continue;
    if (Number(r.liquidity || 0) < 20000) continue;
    out.push({ ...r, ask, yield: (1 - ask) / ask, end });
  }
  out.sort((a, b) => b.ask - a.ask || b.volume24hr - a.volume24hr || a.end - b.end);
  return out;
}

// pick one symbol per event (question), at most one side
export function pickBook(ranked, n) {
  const seen = new Set();
  const book = [];
  for (const r of ranked) {
    const key = r.question || r.symbol;
    if (seen.has(key)) continue;
    seen.add(key);
    book.push(r);
    if (book.length >= n) break;
  }
  return book;
}

// ── market metadata: symbol -> slug, question ────────────────────────
async function loadUniverse() {
  const inst = (await pd('/v1/instruments?asset_class=prediction&resolution_status=open&limit=100')).items || [];
  const tradable = inst.filter((i) => i.tradable && !i.close_only).map((i) => i.symbol);
  const meta = new Map();
  for (let i = 0; i < tradable.length; i += 50) {
    const chunk = tradable.slice(i, i + 50).join(',');
    const page = await pd('/v1/markets?symbols=' + encodeURIComponent(chunk));
    for (const it of page.items || []) meta.set(it.symbol, it);
  }
  return { tradable, meta };
}

function slugOf(url) {
  if (!url) return '';
  const parts = String(url).replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || '';
}

async function loadQuotes(meta) {
  const ip = gammaIp();
  const slugs = new Set();
  for (const it of meta.values()) {
    const s = slugOf(it.url);
    if (s) slugs.add(s);
  }
  const bySlug = new Map();
  for (const slug of slugs) {
    try {
      const arr = curlJson(
        `https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(slug)}`,
        ['--resolve', `gamma-api.polymarket.com:443:${ip}`],
      );
      if (arr && arr[0]) bySlug.set(slug, arr[0]);
    } catch { /* one bad slug must not kill the cycle */ }
  }
  const rows = [];
  for (const [sym, it] of meta) {
    const m = bySlug.get(slugOf(it.url));
    if (!m) continue;
    rows.push({
      symbol: sym,
      side: it.outcome,
      question: it.question,
      endDate: m.endDate,
      bestBid: m.bestBid,
      bestAsk: m.bestAsk,
      volume24hr: m.volume24hr,
      liquidity: m.liquidity,
      acceptingOrders: m.acceptingOrders,
      closed: m.closed,
    });
  }
  return rows;
}

// ── trading ─────────────────────────────────────────────────────────
async function placeOrder(symbol, notional) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState();
  try {
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'prediction',
      side: 'buy',
      type: 'market',
      time_in_force: 'gtc',
      notional: Number(notional).toFixed(2),
    };
    const res = await pd('/v1/orders', 'POST', body);
    const status = res?.order?.status ?? 'unknown';
    log(`order ${clientOrderId} $${notional.toFixed(2)} ${symbol} -> ${status}`);
    return true;
  } catch (err) {
    log(`order failed ${clientOrderId} ${symbol}: ${err.message}`);
    return false;
  }
}

async function step() {
  const acct = await pd('/v1/account');
  const equity = Number(acct.equity) || 0;
  const posPage = await pd('/v1/positions');
  const positions = new Map();
  for (const p of posPage.items || []) {
    if (p.asset_class === 'prediction') positions.set(p.symbol, Number(p.qty));
  }
  const { meta } = await loadUniverse();
  const rows = await loadQuotes(meta);
  const ranked = rankFavourites(rows);
  const book = pickBook(ranked, MAX_POSITIONS);
  log(`universe=${rows.length} ranked=${ranked.length} book=${book.length} equity=${equity.toFixed(2)} fills=${state.fills}`);

  const perName = (equity * EQUITY_FRAC) / Math.max(1, book.length);
  for (const r of book) {
    const held = positions.get(r.symbol) || 0;
    const heldValue = held * r.ask;
    const want = perName;
    if (heldValue >= want * 0.9) continue;
    const gap = want - heldValue;
    // split each name into two clips so the tape carries >= 10 fills across the book
    const clips = gap > 400 ? [gap / 2, gap / 2] : [gap];
    for (const c of clips) {
      const ok = await placeOrder(r.symbol, Math.max(20, c));
      if (ok) state.fills += 1;
      saveState();
    }
  }
}

export function selftest() {
  const rows = [
    { symbol: 'A_NO.POLYMARKET', side: 'No', question: 'Q1', bestBid: '0.002', bestAsk: '0.003', endDate: '2027-01-01T04:59:00Z', volume24hr: 50000, liquidity: 100000, acceptingOrders: true },
    { symbol: 'B_YES.POLYMARKET', side: 'Yes', question: 'Q2', bestBid: '0.99', bestAsk: '0.995', endDate: '2027-01-01T04:59:00Z', volume24hr: 50000, liquidity: 100000, acceptingOrders: true },
    { symbol: 'C_YES.POLYMARKET', side: 'Yes', question: 'Q3', bestBid: '0.10', bestAsk: '0.11', endDate: '2027-01-01T04:59:00Z', volume24hr: 50000, liquidity: 100000, acceptingOrders: true },
  ];
  if (Math.abs(favouriteAsk(rows[0]) - 0.998) > 1e-9) throw new Error('NO ask mirror wrong');
  const ranked = rankFavourites(rows, { now: Date.parse('2026-12-27T00:00:00Z') });
  if (ranked.length !== 2) throw new Error(`expected 2 favourites, got ${ranked.length}`);
  const book = pickBook(ranked, 4);
  if (book.length !== 2) throw new Error('book size wrong');
  console.log('selftest ok');
}

async function main() {
  if (process.argv.includes('--selftest')) {
    selftest();
    return;
  }
  if (!KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  log(`Harbor Certainty Desk start commit8=${COMMIT8} seq=${state.seq} fills=${state.fills}`);
  for (;;) {
    try { await step(); } catch (err) { log(`cycle error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
