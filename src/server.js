// Gloop Indexer — HTTP server + indexer bootstrap
//
// HARDENED VERSION:
//   - HTTP server starts FIRST so Railway healthchecks pass even if DB/indexer fail
//   - DB and indexer init wrapped in their own try/catch so one failure doesn't kill the server
//   - KeetaNet SDK lazy-loaded only when /api/wallet is called (large 23MB package, can fail to import on some Node versions)
//   - Full error stack printed on any failure (instead of just .message)
//   - /api/status endpoint reports which subsystems are alive vs degraded
//   - unhandledRejection and uncaughtException handlers prevent silent crashes
//
// Endpoints:
//   GET /api/health            - liveness check (no DB, always works)
//   GET /api/status            - subsystem status (db, indexer, sdk)
//   GET /api/network           - network-wide stats (requires DB)
//   GET /api/tokens            - all tracked tokens with current stats + prices
//   GET /api/tokens/:id        - single token detail
//   GET /api/tokens/:id/history - snapshot history (for charts)
//   GET /api/tx/recent         - recent transactions feed
//   GET /api/wallet/:address   - live wallet holdings (requires KeetaNet SDK)

import express from 'express';
import cors from 'cors';

const PORT = process.env.PORT || 8080;
const app = express();
app.use(cors());
app.use(express.json());

// ─────────────────────────────────────────────────────────────────────
// Subsystem status flags. Endpoints check these before running queries
// so we never throw because a dependency failed to init.
// ─────────────────────────────────────────────────────────────────────
const status = {
  http: false,        // set true once app.listen() callback fires
  db: false,          // set true after bootstrapSchema() succeeds
  indexer: false,     // set true after startIndexer() succeeds
  sdk: null,          // 'ready' | 'failed' | null (not yet attempted)
  startTime: new Date().toISOString(),
  errors: {           // last error message per subsystem (for debugging)
    db: null,
    indexer: null,
    sdk: null,
  }
};

// Lazy imports — held in module scope, populated after successful import
let dbModule = null;
let pricesModule = null;
let indexerModule = null;
let keetaNetModule = null;

/**
 * Pretty-print an error including its stack and any extra fields.
 * Critical for debugging deploy failures since `e.message` is often empty.
 */
function logError(label, e) {
  console.error(`[server] ✗ ${label}:`);
  if (e == null) {
    console.error('  (error was null/undefined — likely a programming bug, not a runtime error)');
    return;
  }
  console.error('  message :', e?.message || '(no message)');
  console.error('  name    :', e?.name || '(no name)');
  console.error('  code    :', e?.code || '(no code)');
  if (e?.errno != null) console.error('  errno   :', e.errno);
  if (e?.syscall) console.error('  syscall :', e.syscall);
  if (e?.address) console.error('  address :', e.address);
  console.error('  stack   :', e?.stack || '(no stack trace)');
}

// ─────────────────────────────────────────────────────────────────────
// Helpers (no dependencies — always safe to use)
// ─────────────────────────────────────────────────────────────────────

function safe(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = (typeof v === 'bigint') ? v.toString() : v;
  }
  return out;
}

function rawToFloat(rawStr, decimals) {
  if (!rawStr || rawStr === '0') return 0;
  try {
    const big = BigInt(rawStr);
    const divisor = 10n ** BigInt(decimals || 18);
    const whole = big / divisor;
    const remainder = big % divisor;
    return Number(whole) + Number(remainder) / Number(divisor);
  } catch {
    return 0;
  }
}

/**
 * Helper for endpoints that need the DB. Returns 503 if DB isn't ready
 * instead of throwing an uncaught error.
 */
function requireDb(res) {
  if (!status.db || !dbModule) {
    res.status(503).json({
      error: 'database_unavailable',
      detail: status.errors.db || 'Database not initialized. Check /api/status for subsystem health.',
      retry_in: '30s'
    });
    return false;
  }
  return true;
}

/**
 * Helper for endpoints that need the KeetaNet SDK. Lazy-loads it on first
 * use so a missing SDK doesn't kill the whole server at startup.
 */
async function getKeetaNet() {
  if (status.sdk === 'ready') return keetaNetModule;
  if (status.sdk === 'failed') return null;
  // First attempt
  try {
    console.log('[server] lazy-loading @keetanetwork/keetanet-client …');
    const mod = await import('@keetanetwork/keetanet-client');
    // The package may export as default, named, or directly — handle all cases
    keetaNetModule = mod.default || mod.KeetaNet || mod;
    if (!keetaNetModule || typeof keetaNetModule !== 'object') {
      throw new Error(`SDK loaded but exports look wrong: typeof=${typeof keetaNetModule}, keys=${keetaNetModule ? Object.keys(keetaNetModule).slice(0, 5).join(',') : 'none'}`);
    }
    status.sdk = 'ready';
    console.log('[server] ✓ KeetaNet SDK loaded');
    return keetaNetModule;
  } catch (e) {
    status.sdk = 'failed';
    status.errors.sdk = e?.message || String(e);
    logError('KEETANET SDK IMPORT FAILED', e);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────
// Routes — order matters: register /api/health and /api/status BEFORE
// anything that touches the DB, so they always work.
// ─────────────────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'gloop-indexer', time: new Date().toISOString() });
});

app.get('/api/status', (req, res) => {
  res.json({
    ...status,
    uptime_seconds: Math.floor((Date.now() - new Date(status.startTime).getTime()) / 1000),
    env: {
      node_version: process.version,
      database_url_present: !!process.env.DATABASE_URL,
      keeta_network: process.env.KEETA_NETWORK || null,
      keeta_tokens: process.env.KEETA_TOKENS ? `${process.env.KEETA_TOKENS.split(',').length} configured` : null,
      port: process.env.PORT || '8080 (default)',
    }
  });
});

app.get('/api/network', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { query } = dbModule;
    const [tokensRow, holdersRow, txRow] = await Promise.all([
      query(`SELECT COUNT(*)::int AS n FROM tokens`),
      query(`SELECT COUNT(DISTINCT account_id)::int AS n FROM holder_balances WHERE balance_raw > 0`),
      query(`SELECT COUNT(*)::int AS n FROM transactions WHERE block_time >= NOW() - INTERVAL '24 hours'`)
    ]);

    const tokens = await query(`
      SELECT t.symbol, t.iso_code, t.decimals, t.category,
             COALESCE(s.volume_24h_raw, 0)::text AS volume_24h_raw
      FROM tokens t
      LEFT JOIN LATERAL (
        SELECT volume_24h_raw FROM token_snapshots
        WHERE account_id = t.account_id ORDER BY snapshot_time DESC LIMIT 1
      ) s ON true
    `);
    if (pricesModule) await pricesModule.enrichWithPrices(tokens);
    let volumeUsd = 0;
    for (const tok of tokens) {
      if (tok.price_usd && tok.volume_24h_raw) {
        volumeUsd += rawToFloat(tok.volume_24h_raw, tok.decimals) * tok.price_usd;
      }
    }

    res.json({
      total_tokens: tokensRow[0].n,
      total_holders: holdersRow[0].n,
      tx_count_24h: txRow[0].n,
      volume_24h_usd: volumeUsd,
      updated_at: new Date().toISOString()
    });
  } catch (e) {
    logError('/api/network error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

app.get('/api/tokens', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { query } = dbModule;
    const rows = await query(`
      SELECT t.account_id, t.symbol, t.name, t.decimals, t.category, t.iso_code,
             t.total_supply::text AS total_supply, t.is_base_token,
             s.holder_count, s.tx_count_24h,
             s.volume_24h_raw::text AS volume_24h_raw,
             s.snapshot_time
      FROM tokens t
      LEFT JOIN LATERAL (
        SELECT * FROM token_snapshots
        WHERE account_id = t.account_id
        ORDER BY snapshot_time DESC LIMIT 1
      ) s ON true
      ORDER BY t.is_base_token DESC, t.symbol ASC
    `);
    if (pricesModule) await pricesModule.enrichWithPrices(rows);

    for (const r of rows) {
      r.total_supply_float = rawToFloat(r.total_supply, r.decimals);
      r.volume_24h_float = rawToFloat(r.volume_24h_raw, r.decimals);
      r.volume_24h_usd = r.price_usd ? (r.volume_24h_float * r.price_usd) : null;
      r.market_cap_usd = r.price_usd ? (r.total_supply_float * r.price_usd) : null;
    }
    res.json({ tokens: rows.map(safe), updated_at: new Date().toISOString() });
  } catch (e) {
    logError('/api/tokens error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

app.get('/api/tokens/:id', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { query } = dbModule;
    const [tok] = await query(`
      SELECT t.*, s.holder_count, s.tx_count_24h,
             s.volume_24h_raw::text AS volume_24h_raw,
             s.snapshot_time
      FROM tokens t
      LEFT JOIN LATERAL (
        SELECT * FROM token_snapshots
        WHERE account_id = t.account_id
        ORDER BY snapshot_time DESC LIMIT 1
      ) s ON true
      WHERE t.account_id = $1 OR t.symbol = $1
      LIMIT 1
    `, [req.params.id]);
    if (!tok) return res.status(404).json({ error: 'token not found' });

    const tokens = [tok];
    if (pricesModule) await pricesModule.enrichWithPrices(tokens);
    tok.total_supply_float = rawToFloat(tok.total_supply, tok.decimals);
    tok.volume_24h_float = rawToFloat(tok.volume_24h_raw, tok.decimals);

    res.json({ token: safe(tok) });
  } catch (e) {
    logError('/api/tokens/:id error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

app.get('/api/tokens/:id/history', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { query } = dbModule;
    const points = parseInt(req.query.points || '48', 10);
    const rows = await query(`
      SELECT account_id, snapshot_time,
             holder_count, tx_count_24h,
             total_supply::text AS total_supply,
             volume_24h_raw::text AS volume_24h_raw
      FROM token_snapshots
      WHERE account_id = (SELECT account_id FROM tokens WHERE account_id = $1 OR symbol = $1 LIMIT 1)
      ORDER BY snapshot_time DESC
      LIMIT $2
    `, [req.params.id, points]);
    res.json({ history: rows.reverse().map(safe) });
  } catch (e) {
    logError('/api/tokens/:id/history error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

app.get('/api/tx/recent', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { query } = dbModule;
    const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
    const rows = await query(`
      SELECT tx.block_hash, tx.block_time, tx.from_account, tx.to_account,
             tx.amount_raw::text AS amount_raw, tx.op_type,
             t.symbol, t.decimals
      FROM transactions tx
      JOIN tokens t ON t.account_id = tx.token_id
      ORDER BY tx.block_time DESC
      LIMIT $1
    `, [limit]);
    for (const r of rows) {
      r.amount_float = rawToFloat(r.amount_raw, r.decimals);
    }
    res.json({ transactions: rows.map(safe) });
  } catch (e) {
    logError('/api/tx/recent error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

/**
 * Live wallet endpoint: lazy-loads KeetaNet SDK on first hit, then queries
 * the chain directly. Falls back to a 503 if SDK can't be loaded.
 */
app.get('/api/wallet/:address', async (req, res) => {
  const KeetaNet = await getKeetaNet();
  if (!KeetaNet) {
    return res.status(503).json({
      error: 'sdk_unavailable',
      detail: status.errors.sdk || 'KeetaNet SDK failed to load. Check /api/status.'
    });
  }
  try {
    const seed = KeetaNet.lib.Account.generateRandomSeed({ asString: true });
    const ephemeral = KeetaNet.lib.Account.fromSeed(seed, 0);
    const client = KeetaNet.UserClient.fromNetwork(process.env.KEETA_NETWORK || 'main', ephemeral);

    const balances = await client.allBalances(req.params.address);
    if (!Array.isArray(balances)) return res.json({ holdings: [] });

    const holdings = [];
    for (const b of balances) {
      const tokenStr = (b.token || '').toString();
      let dbTok = null;
      if (status.db && dbModule) {
        const rows = await dbModule.query(
          `SELECT account_id, symbol, name, decimals, category, iso_code, is_base_token
           FROM tokens WHERE account_id = $1 OR account_id LIKE '%' || $2 || '%' LIMIT 1`,
          [tokenStr, tokenStr.slice(-12) || tokenStr]
        );
        dbTok = rows[0] || null;
      }

      const rawBal = (b.balance ?? b.amount ?? 0).toString().replace('n', '');
      const decimals = dbTok?.decimals ?? b.info?.decimals ?? 18;
      const symbol = dbTok?.symbol || b.info?.symbol || 'UNKNOWN';
      const name = dbTok?.name || b.info?.name || symbol;

      holdings.push({
        token_id: dbTok?.account_id || tokenStr,
        symbol,
        name,
        decimals,
        category: dbTok?.category || 'token',
        iso_code: dbTok?.iso_code || null,
        is_base_token: b.isBaseToken || dbTok?.is_base_token || false,
        balance_raw: rawBal,
        balance: rawToFloat(rawBal, decimals)
      });
    }

    if (pricesModule) await pricesModule.enrichWithPrices(holdings);
    for (const h of holdings) {
      h.value_usd = h.price_usd ? h.balance * h.price_usd : null;
    }
    holdings.sort((a, b) => {
      if (a.is_base_token && !b.is_base_token) return -1;
      if (!a.is_base_token && b.is_base_token) return 1;
      return (b.value_usd || 0) - (a.value_usd || 0);
    });

    const total_value_usd = holdings.reduce((s, h) => s + (h.value_usd || 0), 0);
    res.json({ address: req.params.address, total_value_usd, holdings });
  } catch (e) {
    logError('/api/wallet error', e);
    res.status(500).json({ error: e?.message || 'internal_error' });
  }
});

// Landing page so a browser hitting the root URL sees something useful
app.get('/', (req, res) => {
  res.type('text/html').send(`<!doctype html><html><body style="font-family:system-ui;max-width:700px;margin:40px auto;padding:0 20px;line-height:1.6;background:#0d1419;color:#e8f3ee">
<h1 style="color:#39ff9a">🟢 Gloop Indexer</h1>
<p>Keeta blockchain indexer + analytics API for the Gloop dashboard.</p>
<h2>Endpoints</h2>
<ul>
  <li><code><a href="/api/health" style="color:#39ff9a">/api/health</a></code> — liveness check</li>
  <li><code><a href="/api/status" style="color:#39ff9a">/api/status</a></code> — subsystem health report</li>
  <li><code><a href="/api/network" style="color:#39ff9a">/api/network</a></code> — chain-wide stats</li>
  <li><code><a href="/api/tokens" style="color:#39ff9a">/api/tokens</a></code> — all tracked tokens</li>
  <li><code>/api/tokens/:id</code> — single token</li>
  <li><code>/api/tokens/:id/history</code> — chart data</li>
  <li><code><a href="/api/tx/recent" style="color:#39ff9a">/api/tx/recent</a></code> — recent transactions</li>
  <li><code>/api/wallet/:address</code> — live wallet holdings</li>
</ul>
<p style="font-size:11px;color:#5e7d78;margin-top:30px">Hit <code>/api/status</code> to see which subsystems are alive vs degraded.</p>
</body></html>`);
});

// ─────────────────────────────────────────────────────────────────────
// Crash-prevention: surface any rejection/exception that escapes try/catch
// ─────────────────────────────────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  console.error('[server] !!! UNHANDLED PROMISE REJECTION !!!');
  if (reason instanceof Error) logError('unhandledRejection', reason);
  else console.error('  reason:', reason);
  // Don't exit — keep serving requests
});
process.on('uncaughtException', (err) => {
  console.error('[server] !!! UNCAUGHT EXCEPTION !!!');
  logError('uncaughtException', err);
  // Don't exit — keep serving requests
});

// ─────────────────────────────────────────────────────────────────────
// STARTUP — HTTP server starts FIRST, then DB, then indexer.
// Each step is isolated so one failure doesn't prevent the others.
// ─────────────────────────────────────────────────────────────────────
console.log('[server] ════════════════════════════════════════');
console.log('[server] Gloop Indexer starting…');
console.log('[server] NODE_VERSION =', process.version);
console.log('[server] DATABASE_URL present:', !!process.env.DATABASE_URL);
console.log('[server] KEETA_NETWORK =', process.env.KEETA_NETWORK || '(not set, will default to main)');
console.log('[server] KEETA_TOKENS =', process.env.KEETA_TOKENS || '(not set — indexer will track 0 tokens)');
console.log('[server] PORT =', process.env.PORT || '(not set, will use 8080)');
console.log('[server] ════════════════════════════════════════');

// Step 1: Start HTTP server immediately so /api/health and /api/status work
app.listen(PORT, () => {
  status.http = true;
  console.log(`[server] ✓ HTTP listening on :${PORT}`);
  console.log(`[server]   → Try /api/health and /api/status to verify`);

  // Step 2: Initialize DB (in background — don't block HTTP server)
  initializeDatabase();
});

async function initializeDatabase() {
  try {
    console.log('[server] loading ./db.js …');
    dbModule = await import('./db.js');
    console.log('[server] ✓ db.js loaded');

    console.log('[server] bootstrapping schema …');
    await dbModule.bootstrapSchema();
    status.db = true;
    console.log('[server] ✓ database ready');

    // Step 2.5: Load prices module (small, shouldn't fail)
    try {
      pricesModule = await import('./prices.js');
      console.log('[server] ✓ prices.js loaded');
    } catch (e) {
      logError('failed to load prices.js', e);
      // Non-fatal — endpoints will just skip price enrichment
    }

    // Step 3: Start indexer (in background)
    initializeIndexer();
  } catch (e) {
    status.errors.db = e?.message || String(e);
    logError('DATABASE INIT FAILED', e);
    console.error('[server] → API will run but DB endpoints will return 503');
    console.error('[server] → Most common cause: Postgres not attached to this Railway project');
    console.error('[server] → Fix: add a PostgreSQL database in the Railway UI, then redeploy');
  }
}

async function initializeIndexer() {
  try {
    console.log('[server] loading ./indexer.js …');
    indexerModule = await import('./indexer.js');
    console.log('[server] ✓ indexer.js loaded');

    await indexerModule.startIndexer();
    status.indexer = true;
    console.log('[server] ✓ indexer running');
  } catch (e) {
    status.errors.indexer = e?.message || String(e);
    logError('INDEXER FAILED TO START', e);
    console.error('[server] → server still alive, but no new chain data will be collected');
    console.error('[server] → Most common cause: KeetaNet SDK incompatibility with Node ESM');
    console.error('[server] → API endpoints that depend on indexed data will return empty results');
  }
}
