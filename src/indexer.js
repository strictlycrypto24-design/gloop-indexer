// Keeta chain indexer. Runs as a long-lived loop inside the Node process.
//
// AUTO-DISCOVERY VERSION:
//   - On startup, discovers the native KTA base token address via SDK
//   - Optional KEETA_TOKENS env var seeds additional known addresses
//   - Invalid/malformed addresses are skipped with a warning (no crash)
//   - discoverTokensFromWallet() lets the server add tokens it sees in wallets
//
// Strategy (works on free tier without subscriptions):
//   1. Maintain a list of known token accounts in the DB.
//   2. Every POLL_INTERVAL_MS:
//        - For each token: fetch info + recent history via client.history()
//        - Diff vs last seen history → extract new transactions
//        - Update holder balances incrementally
//        - Aggregate 24h volume + holder count
//        - Insert a snapshot row
//   3. Every PRUNE_INTERVAL_MS: drop transactions older than 7 days, snapshots older than 30 days.

import KeetaNet from '@keetanetwork/keetanet-client';
import { upsertToken, insertSnapshot, insertTransaction, pruneOldData, query } from './db.js';
import { enrichWithPrices } from './prices.js';

const NETWORK = process.env.KEETA_NETWORK || 'main';
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '60000', 10);
const PRUNE_INTERVAL_MS = parseInt(process.env.PRUNE_INTERVAL_MS || '3600000', 10);

// Module state
let userClient = null;
let baseTokenAddress = null; // discovered native KTA address
let lastHistoryHashByToken = new Map();
// Tracks addresses we've already flagged as invalid so we don't spam logs every poll
const invalidAddressSet = new Set();

/**
 * Parse the KEETA_TOKENS env var. Format: SYMBOL:address,SYMBOL:address,...
 * Returns an array of {symbol, account_id}. Invalid entries logged + skipped.
 */
function parseBootstrapTokens() {
  const raw = process.env.KEETA_TOKENS || '';
  return raw.split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(pair => {
      const [symbol, account_id] = pair.split(':').map(s => s.trim());
      return { symbol, account_id };
    })
    .filter(t => t.symbol && t.account_id);
}

/**
 * Check whether a Keeta address string is even worth trying. The SDK
 * throws "Key is the wrong length" for malformed inputs, which we want
 * to catch BEFORE calling the SDK so we don't pollute the logs.
 */
function looksLikeValidKeetaAddress(addr) {
  if (typeof addr !== 'string') return false;
  if (!addr.startsWith('keeta_')) return false;
  // Native Keeta addresses are base32-ish, typically 60+ chars
  if (addr.length < 30) return false;
  // Reject obvious placeholders
  if (/placeholder|example|xxx|yyy/i.test(addr)) return false;
  return true;
}

/**
 * Initialise the read-only KeetaNet client. We don't need a signer — only
 * read access — so we generate a throwaway account just to satisfy the SDK
 * constructor. The private key is never used or stored.
 */
function initKeetaClient() {
  if (userClient) return userClient;
  const seed = KeetaNet.lib.Account.generateRandomSeed({ asString: true });
  const ephemeralAccount = KeetaNet.lib.Account.fromSeed(seed, 0);
  userClient = KeetaNet.UserClient.fromNetwork(NETWORK, ephemeralAccount);
  console.log(`[indexer] connected to Keeta ${NETWORK} (ephemeral read account)`);
  return userClient;
}

/**
 * Discover the native KTA base token's address by asking the SDK.
 * Keeta exposes the base token through several possible methods depending
 * on SDK version — we try each in order.
 */
async function discoverBaseToken() {
  const client = initKeetaClient();
  let addr = null;

  // Method 1: SDK exposes a static base token account
  try {
    if (KeetaNet.lib.Account.baseToken) {
      const baseAcc = KeetaNet.lib.Account.baseToken(NETWORK);
      addr = baseAcc?.publicKeyString?.get?.() || baseAcc?.publicKeyString || null;
      if (addr) console.log(`[indexer] discovered base token via Account.baseToken: ${addr.slice(0,18)}…`);
    }
  } catch (e) { /* keep trying */ }

  // Method 2: Query the network info endpoint
  if (!addr) {
    try {
      if (client.networkInfo) {
        const info = await client.networkInfo();
        addr = info?.baseToken || info?.base_token || null;
        if (addr) console.log(`[indexer] discovered base token via client.networkInfo: ${addr.slice(0,18)}…`);
      }
    } catch (e) { /* keep trying */ }
  }

  // Method 3: Use the ephemeral account's allBalances — every account
  // implicitly has the base token in its balance list (even at 0).
  if (!addr) {
    try {
      const ephAddr = userClient._account?.publicKeyString?.get?.() || null;
      if (ephAddr) {
        const balances = await client.allBalances(ephAddr);
        if (Array.isArray(balances)) {
          const base = balances.find(b => b.isBaseToken === true);
          addr = base?.token?.toString?.() || base?.token || null;
          if (addr) console.log(`[indexer] discovered base token via allBalances scan: ${addr.slice(0,18)}…`);
        }
      }
    } catch (e) { /* keep trying */ }
  }

  if (!addr || !looksLikeValidKeetaAddress(addr)) {
    console.warn('[indexer] ⚠ Could not auto-discover native KTA address.');
    console.warn('[indexer]   The indexer will still run, but KTA stats will be empty until');
    console.warn('[indexer]   a real address is added via KEETA_TOKENS env var or wallet discovery.');
    return null;
  }

  baseTokenAddress = addr;
  // Save to DB
  await upsertToken({
    account_id: addr,
    symbol: 'KTA',
    name: 'Keeta',
    decimals: 18,
    category: 'crypto',
    iso_code: null,
    total_supply: '0',
    is_base_token: true
  });
  console.log(`[indexer] ✓ native KTA tracked: ${addr}`);
  return addr;
}

/**
 * Bootstrap any extra tokens from the KEETA_TOKENS env var.
 * Invalid addresses are skipped with a warning — no crash.
 */
async function bootstrapEnvTokens() {
  const seeded = parseBootstrapTokens();
  if (seeded.length === 0) {
    console.log('[indexer] no extra KEETA_TOKENS configured');
    return;
  }

  for (const { symbol, account_id } of seeded) {
    if (!looksLikeValidKeetaAddress(account_id)) {
      console.warn(`[indexer] ⚠ skipping ${symbol}: "${account_id}" doesn't look like a valid Keeta address`);
      invalidAddressSet.add(account_id);
      continue;
    }
    try {
      const isIso = /^[A-Z]{3}$/.test(symbol);
      const category = (symbol === 'KTA') ? 'crypto'
                     : ['USDC','USDT','DAI','USDX','GUSD','BUSD','TUSD','FRAX'].includes(symbol) ? 'stable'
                     : isIso ? 'fiat' : 'token';

      await upsertToken({
        account_id,
        symbol,
        name: symbol,
        decimals: 18,
        category,
        iso_code: isIso ? symbol : null,
        total_supply: '0',
        is_base_token: symbol === 'KTA'
      });
      console.log(`[indexer] ✓ env-seeded ${symbol} → ${account_id.slice(0,18)}…`);
    } catch (e) {
      console.warn(`[indexer] failed to seed ${symbol}: ${e?.message || e}`);
    }
  }
}

/**
 * PUBLIC: called by server.js whenever /api/wallet/:address is hit.
 * Auto-adds any tokens we don't already know about to the tracking list.
 * Returns the count of newly discovered tokens.
 */
export async function discoverTokensFromWallet(walletAddress) {
  if (!looksLikeValidKeetaAddress(walletAddress)) {
    return { discovered: 0, error: 'invalid_wallet_address' };
  }
  let client;
  try {
    client = initKeetaClient();
  } catch (e) {
    return { discovered: 0, error: 'sdk_init_failed' };
  }

  let balances;
  try {
    balances = await client.allBalances(walletAddress);
  } catch (e) {
    return { discovered: 0, error: e?.message || 'balance_fetch_failed' };
  }
  if (!Array.isArray(balances)) return { discovered: 0 };

  // Get current set of known token addresses from DB
  const known = await query(`SELECT account_id FROM tokens`);
  const knownSet = new Set(known.map(r => r.account_id));

  let discovered = 0;
  const newlyAdded = [];
  for (const b of balances) {
    const tokenAddr = (b.token?.toString?.() || b.token || '').toString();
    if (!looksLikeValidKeetaAddress(tokenAddr)) continue;
    if (knownSet.has(tokenAddr)) continue;

    // Extract metadata from balance info
    const symbol = (b.info?.symbol || 'UNK').toUpperCase();
    const name = b.info?.name || symbol;
    const decimals = b.info?.decimals ?? 18;
    const isIso = /^[A-Z]{3}$/.test(symbol);
    const isStable = ['USDC','USDT','DAI','USDX','GUSD','BUSD','TUSD','FRAX'].includes(symbol);
    const category = b.isBaseToken ? 'crypto'
                   : isStable ? 'stable'
                   : isIso ? 'fiat' : 'token';

    try {
      await upsertToken({
        account_id: tokenAddr,
        symbol,
        name,
        decimals,
        category,
        iso_code: isIso ? symbol : null,
        total_supply: '0',
        is_base_token: !!b.isBaseToken
      });
      discovered++;
      newlyAdded.push(symbol);
      console.log(`[indexer] ✓ auto-discovered ${symbol} (${name}) → ${tokenAddr.slice(0,18)}…`);
    } catch (e) {
      console.warn(`[indexer] auto-discover failed for ${symbol}: ${e?.message || e}`);
    }
  }

  return { discovered, newly_added: newlyAdded };
}

/**
 * PUBLIC: manually register a token by address (called from /api/tokens/discover endpoint).
 * Tries to fetch metadata from chain; falls back to defaults if unavailable.
 */
export async function manuallyDiscoverToken(account_id, hintSymbol = null) {
  if (!looksLikeValidKeetaAddress(account_id)) {
    return { ok: false, error: 'invalid_address' };
  }
  const client = initKeetaClient();
  let symbol = hintSymbol || 'UNK';
  let name = symbol;
  let decimals = 18;

  // Try to fetch chain info
  try {
    const tokenAccount = KeetaNet.lib.Account.fromPublicKeyString(account_id);
    const chainInfo = await client.chain(tokenAccount).catch(() => null);
    if (chainInfo?.info?.name) name = chainInfo.info.name;
    if (chainInfo?.info?.symbol) symbol = chainInfo.info.symbol.toUpperCase();
    if (chainInfo?.info?.decimals != null) decimals = chainInfo.info.decimals;
  } catch (e) {
    // Fall back to whatever the caller passed
  }

  const isIso = /^[A-Z]{3}$/.test(symbol);
  const isStable = ['USDC','USDT','DAI','USDX','GUSD','BUSD','TUSD','FRAX'].includes(symbol);
  const category = isStable ? 'stable' : isIso ? 'fiat' : 'token';

  await upsertToken({
    account_id, symbol, name, decimals, category,
    iso_code: isIso ? symbol : null,
    total_supply: '0',
    is_base_token: false
  });
  return { ok: true, token: { account_id, symbol, name, decimals, category } };
}

/**
 * Process one token: fetch recent history, extract new transactions,
 * update aggregates, and write a fresh snapshot.
 */
async function pollToken(token) {
  if (invalidAddressSet.has(token.account_id)) return; // skip known-bad

  let tokenAccount;
  try {
    tokenAccount = KeetaNet.lib.Account.fromPublicKeyString(token.account_id);
  } catch (e) {
    // Address is malformed — flag it so we don't keep trying every poll
    if (!invalidAddressSet.has(token.account_id)) {
      console.warn(`[indexer] ⚠ ${token.symbol}: invalid address, will skip future polls. (${e?.message || e})`);
      invalidAddressSet.add(token.account_id);
    }
    return;
  }

  const client = initKeetaClient();

  // 1. Fetch recent history
  let history = [];
  try {
    history = await client.history({ account: tokenAccount }) || [];
  } catch (e1) {
    try {
      history = await client.history(tokenAccount) || [];
    } catch (e2) {
      // Don't spam — log once per token per session
      if (!invalidAddressSet.has(`history:${token.account_id}`)) {
        console.warn(`[indexer] history unavailable for ${token.symbol}: ${e2?.message || e2}`);
        invalidAddressSet.add(`history:${token.account_id}`);
      }
      return;
    }
  }

  // 2. Find new transactions
  const lastSeen = lastHistoryHashByToken.get(token.account_id);
  let newTxCount = 0;
  let volume24hRaw = 0n;
  const now = Date.now();
  const cutoff = now - 24 * 3600 * 1000;

  for (const entry of history) {
    const blockHash = entry?.hash || entry?.block?.hash || JSON.stringify(entry).slice(0, 64);
    const blockTime = entry?.time ? new Date(entry.time) : new Date(now);
    const ops = entry?.block?.operations || entry?.operations || [];

    for (const op of ops) {
      const opTokenId = op?.token?.toString?.() || op?.token || null;
      if (opTokenId && !opTokenId.includes(token.account_id.slice(-12))) continue;

      const amount = op?.amount ? BigInt(op.amount.toString().replace('n','')) : 0n;
      const opType = op?.type || op?.opType || 'TRANSFER';
      const fromAcct = op?.from?.toString?.() || op?.from || null;
      const toAcct = op?.to?.toString?.() || op?.to || null;

      await insertTransaction({
        block_hash: `${blockHash}:${opType}:${fromAcct?.slice(0,12)||'?'}->${toAcct?.slice(0,12)||'?'}`,
        block_time: blockTime,
        token_id: token.account_id,
        from_account: fromAcct,
        to_account: toAcct,
        amount_raw: amount.toString(),
        op_type: opType
      });
      newTxCount++;
      if (blockTime.getTime() >= cutoff) volume24hRaw += amount;
    }

    if (blockHash === lastSeen) break;
  }
  if (history[0]) {
    lastHistoryHashByToken.set(token.account_id, history[0]?.hash || history[0]?.block?.hash);
  }

  // 3. Holder count
  const holderRow = await query(
    `SELECT COUNT(DISTINCT account_id)::int AS n
     FROM holder_balances WHERE token_id = $1 AND balance_raw > 0`,
    [token.account_id]
  );
  const holderCount = holderRow[0]?.n || 0;

  // 4. 24h tx count
  const txCountRow = await query(
    `SELECT COUNT(*)::int AS n FROM transactions
     WHERE token_id = $1 AND block_time >= NOW() - INTERVAL '24 hours'`,
    [token.account_id]
  );
  const txCount24h = txCountRow[0]?.n || 0;

  // 5. 24h volume
  const volRow = await query(
    `SELECT COALESCE(SUM(amount_raw), 0)::text AS vol FROM transactions
     WHERE token_id = $1 AND block_time >= NOW() - INTERVAL '24 hours'`,
    [token.account_id]
  );
  const volume24h = volRow[0]?.vol || '0';

  // 6. Write snapshot
  await insertSnapshot({
    account_id: token.account_id,
    total_supply: token.total_supply || null,
    holder_count: holderCount,
    tx_count_24h: txCount24h,
    volume_24h_raw: volume24h,
    price_usd: null,
    price_change_24h: null
  });

  if (newTxCount > 0) {
    console.log(`[indexer] ${token.symbol}: +${newTxCount} new tx, holders=${holderCount}, 24h vol=${volume24h}`);
  }
}

async function pollAllTokens() {
  const tokens = await query(`SELECT account_id, symbol, decimals, total_supply FROM tokens`);
  if (tokens.length === 0) return;
  for (const tok of tokens) {
    try {
      await pollToken(tok);
    } catch (e) {
      console.warn(`[indexer] poll failed for ${tok.symbol}: ${e?.message || e}`);
    }
  }
}

/**
 * Public entry point: start the indexer loop.
 */
export async function startIndexer() {
  // Auto-discover the native KTA address first
  try {
    await discoverBaseToken();
  } catch (e) {
    console.warn('[indexer] base token discovery failed:', e?.message || e);
  }

  // Bootstrap any env-configured tokens
  await bootstrapEnvTokens();

  // First poll runs immediately
  pollAllTokens().catch(e => console.error('[indexer] first poll error:', e?.message || e));

  // Subsequent polls
  setInterval(() => {
    pollAllTokens().catch(e => console.error('[indexer] poll error:', e?.message || e));
  }, POLL_INTERVAL_MS);

  // Prune old data
  setInterval(() => {
    pruneOldData().catch(e => console.error('[indexer] prune error:', e?.message || e));
  }, PRUNE_INTERVAL_MS);

  console.log(`[indexer] started — polling every ${POLL_INTERVAL_MS / 1000}s, pruning every ${PRUNE_INTERVAL_MS / 60000}m`);
}
