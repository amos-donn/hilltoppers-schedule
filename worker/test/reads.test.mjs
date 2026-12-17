/**
 * Read budget: what one dashboard load and one profile view cost in D1 rows,
 * and that the edge cache serves a repeat load without touching D1.
 *
 * The row counter wraps env.DB. It counts rows each statement returns, plus one
 * for every joined accounts row, because D1 counts a row once for each time a
 * query reads it. That is the arithmetic docs/d1-reads.md uses.
 *
 * The Cache API does not exist under plain node, so this file installs the same
 * five-method surface the Worker uses (match, put, delete) over a Map. The
 * Worker itself only reaches it through edgeCache(), so nothing changes in the
 * other suites, where it is absent and every read goes to D1.
 */
import assert from 'node:assert/strict';
import { env, worker, signInAs, routerFetch } from './harness.mjs';

// Sign-in verifies a real token against the stubbed JWKS, which goes through
// the global fetch.
globalThis.fetch = routerFetch;

const ORIGIN = 'https://hilltoppers-schedule-friends.amos-donn.workers.dev';

// ---------------------------------------------------------------------------
// Row counter
// ---------------------------------------------------------------------------
let rowsRead = 0;
let statementLog = [];

const counted = {
  ...env,
  DB: {
    prepare(sql) {
      const stmt = env.DB.prepare(sql);
      const label = sql.replace(/\s+/g, ' ').trim();
      // A join on accounts also reads one accounts row per matched row.
      const factor = /JOIN accounts/i.test(sql) ? 2 : 1;
      return {
        bind(...params) { stmt.bind(...params); return this; },
        async first() {
          const row = await stmt.first();
          const n = (row ? 1 : 0) * factor;
          rowsRead += n;
          statementLog.push(`${n} ${label}`);
          return row;
        },
        async all() {
          const result = await stmt.all();
          const n = (result.results || []).length * factor;
          rowsRead += n;
          statementLog.push(`${n} ${label}`);
          return result;
        },
        async run() { return stmt.run(); },
      };
    },
  },
};

function reset() { rowsRead = 0; statementLog = []; }

async function call(path, cookie, options = {}) {
  const res = await worker.fetch(new Request(ORIGIN + path, {
    method: options.method || 'GET',
    headers: {
      Cookie: cookie,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  }), counted);
  return res;
}

async function json(path, cookie, options) {
  const res = await call(path, cookie, options);
  return { status: res.status, body: await res.json() };
}

// ---------------------------------------------------------------------------
// Arrange: two friends whose schedule bob may read, two who may read his, one
// pending request each way, and three notices.
// ---------------------------------------------------------------------------
const bobCookie = await signInAs('uid-bob', 'bob.smith@stjacademy.org', 'Bob Smith');
const aliceCookie = await signInAs('uid-alice', 'alice.jones@stjacademy.org', 'Alice Jones');
const carolCookie = await signInAs('uid-carol', 'carol.lee@stjacademy.org', 'Carol Lee');
const daveCookie = await signInAs('uid-dave', 'dave.king@stjacademy.org', 'Dave King');
const erinCookie = await signInAs('uid-erin', 'erin.park@stjacademy.org', 'Erin Park');

const meOf = async (cookie) => (await json('/api/me', cookie)).body;
const bob = await meOf(bobCookie);
const alice = await meOf(aliceCookie);
const carol = await meOf(carolCookie);
const dave = await meOf(daveCookie);

await json('/api/me', aliceCookie, { method: 'PATCH', body: { isPublic: true, autoGrant: true } });
await json('/api/me', carolCookie, { method: 'PATCH', body: { isPublic: true, autoGrant: true } });
await json('/api/requests', erinCookie, { method: 'POST', body: { profileId: bob.profileId } });
await json('/api/me', bobCookie, { method: 'PATCH', body: { isPublic: true, autoGrant: true } });
await json('/api/requests', bobCookie, { method: 'POST', body: { profileId: alice.profileId } });
await json('/api/requests', bobCookie, { method: 'POST', body: { profileId: carol.profileId } });
await json('/api/requests', aliceCookie, { method: 'POST', body: { profileId: bob.profileId } });
await json('/api/requests', carolCookie, { method: 'POST', body: { profileId: bob.profileId } });
await json('/api/requests', bobCookie, { method: 'POST', body: { profileId: dave.profileId } });

const seededGrants = (await json('/api/grants', bobCookie)).body;
const seededRequests = (await json('/api/requests', bobCookie)).body;
const seededNotices = (await json('/api/notices', bobCookie)).body;
assert.equal(seededGrants.viewers.length, 2, 'seed: two people can see bob');
assert.equal(seededGrants.viewing.length, 2, 'seed: bob can see two people');
assert.equal(seededRequests.incoming.length, 1, 'seed: one incoming request');
assert.equal(seededRequests.outgoing.length, 1, 'seed: one outgoing request');
assert.equal(seededNotices.notices.length, 3, 'seed: three notices');

// ---------------------------------------------------------------------------
// The Cache API the Worker sees from here on
// ---------------------------------------------------------------------------
class MemoryCache {
  constructor() { this.entries = new Map(); this.hits = 0; }
  static key(input) { return typeof input === 'string' ? input : input.url; }
  async match(input) {
    const hit = this.entries.get(MemoryCache.key(input));
    if (!hit) return undefined;
    this.hits++;
    return hit.clone();
  }
  async put(input, response) { this.entries.set(MemoryCache.key(input), response.clone()); }
  async delete(input) { return this.entries.delete(MemoryCache.key(input)); }
}
const cache = new MemoryCache();
globalThis.caches = { default: cache };

// A dashboard load, in the order settings.html makes the calls.
const DASHBOARD = [
  ['GET /api/me', '/api/me'],
  ['GET /api/requests', '/api/requests'],
  ['GET /api/grants', '/api/grants'],
  ['GET /api/notices', '/api/notices'],
  ['GET /api/schedule (alice)', '/api/schedule/' + encodeURIComponent(alice.profileId)],
  ['GET /api/schedule (carol)', '/api/schedule/' + encodeURIComponent(carol.profileId)],
];

async function dashboard(label) {
  let total = 0;
  console.log(`\n${label}`);
  for (const [name, path] of DASHBOARD) {
    reset();
    const res = await call(path, bobCookie);
    assert.equal(res.status, 200, `${name} should be 200`);
    console.log(`  ${name.padEnd(28)} ${String(rowsRead).padStart(3)} rows`);
    total += rowsRead;
  }
  console.log(`  ${'TOTAL'.padEnd(28)} ${String(total).padStart(3)} rows`);
  return total;
}

// --- 1. Cold: one load, cache empty --------------------------------------
cache.entries.clear();
const cold = await dashboard('dashboard load, cache empty');
assert.equal(cold, 24, 'one cold dashboard load should read 24 rows');

// --- 2. Repeat: the same load inside the TTL -----------------------------
const before = cache.hits;
const repeat = await dashboard('the same load again, inside the TTL');
assert.equal(repeat, 0, 'a repeat load must not touch D1');
assert.ok(cache.hits > before, 'the repeat load must have been served from the cache');

// --- 3. One profile view, with the session already warm ------------------
cache.entries.clear();
reset();
await call('/api/me', bobCookie); // the dashboard always reads its own row first
const authRows = rowsRead;
reset();
await call('/api/schedule/' + encodeURIComponent(alice.profileId), bobCookie);
const profileRows = rowsRead;
console.log(`\none profile view: ${profileRows} rows (${authRows} for the session, read once)`);
assert.equal(authRows, 2, 'a cold session costs two rows');
assert.equal(profileRows, 2, 'a warm profile view should read two rows: the account and the grant');

reset();
await call('/api/schedule/' + encodeURIComponent(alice.profileId), bobCookie);
assert.equal(rowsRead, 0, 'a repeated profile view inside the TTL must not touch D1');

// --- 4. A profile ID in the directory: one row, not the table ------------
cache.entries.clear();
await call('/api/me', bobCookie);
reset();
const dir = await json('/api/directory?q=' + encodeURIComponent(alice.profileId), bobCookie);
assert.equal(dir.body.profiles.length, 1);
assert.equal(dir.body.profiles[0].profileId, alice.profileId);
console.log(`directory search by exact profile ID: ${rowsRead} rows`);
assert.equal(rowsRead, 1, 'an exact profile ID is one indexed row');

// A name search still has to decrypt the table; that is unchanged.
cache.entries.clear();
await call('/api/me', bobCookie);
reset();
const byName = await json('/api/directory?q=' + encodeURIComponent('Alice'), bobCookie);
assert.equal(byName.body.profiles.length, 1);
console.log(`directory search by name: ${rowsRead} rows (the table, as before)`);
assert.equal(rowsRead, 5, 'a name search reads every account row');

// --- 5. A write drops this session's cache -------------------------------
const patched = await json('/api/me', bobCookie, { method: 'PATCH', body: { timeFormat: '24h' } });
assert.equal(patched.body.timeFormat, '24h');
const afterPatch = await json('/api/me', bobCookie);
assert.equal(afterPatch.body.timeFormat, '24h', 'a write must not leave a stale cached reply');

// --- 6. The social web graph is one copy for the school ------------------
cache.entries.clear();
reset();
await call('/api/social-web', bobCookie);
const socialCold = rowsRead;
reset();
await call('/api/social-web', aliceCookie);
const socialOther = rowsRead;
console.log(`social web: ${socialCold} rows cold, ${socialOther} rows for another student inside the TTL`);
assert.ok(socialCold > 0);
// Two rows is alice's own session, which has not been read before. The graph
// itself is a cache hit: no accounts scan and no grants read.
assert.equal(socialOther, 2, 'the graph is stored once, not once per caller');

// --- 7. Public stats: one statement, then the edge cache ----------------
cache.entries.clear();
reset();
const stats = await json('/api/stats', '');
const statsRows = rowsRead;
reset();
const statsAgain = await json('/api/stats', '');
console.log(`public stats: ${statsRows} statement row cold, ${rowsRead} rows on a cached repeat`);
assert.equal(stats.status, 200, 'stats are public');
assert.equal(stats.body.accounts.total, 5);
assert.equal(stats.body.grants.live, 4);
assert.equal(stats.body.requests.pending, 2);
assert.equal(stats.body.notices.sent, 6);
assert.equal(stats.body.activity.activeAccounts24h, 5);
assert.equal(statsRows, 1, 'one stats statement returns one row');
assert.equal(rowsRead, 0, 'a repeat stats read inside the TTL must not touch D1');
assert.deepEqual(statsAgain.body, stats.body);
assert.ok(!JSON.stringify(stats.body).includes('@'), 'no email addresses in stats');

console.log('\nall read-budget checks passed');
