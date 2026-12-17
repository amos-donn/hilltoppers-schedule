# D1 reads per day

This app is the Hilltoppers schedule card and its settings dashboard. The pages
are static (GitHub Pages); the only thing that touches D1 is the Worker in
`worker/api.js`, and it is the only thing that does. There is no cron: the
Worker exports `fetch` only, and `wrangler.toml` declares no trigger. Jobs run
when a student's page calls them.

The D1 database is on the same free Cloudflare account as another project. The
free allowance is **5,000,000 rows read per day for the whole account**, and it
resets at 00:00 UTC. This app must stay small on a normal school day, and a
burst of students must not turn into a burst of D1 reads.

## How a row is counted here

D1 counts a row every time a query reads it. The numbers below follow that:

- a statement that returns *n* rows reads *n* rows;
- a join that matches *n* related rows also reads one `accounts` row per match,
  so `SELECT g.id, a.* FROM grants g JOIN accounts a` reads **2** rows per
  grant;
- `SELECT count(*) FROM accounts` reads every account row, even though it
  returns one row;
- `UPDATE`/`INSERT`/`DELETE` read nothing; they count against the separate
  write allowance (100,000/day, not the problem here).

The `worker/test/reads.test.mjs` counter applies exactly this rule, so the
measured numbers and the arithmetic here agree.

## Every query the Worker runs

`N` = accounts (80). `V` = live grants where the caller is the owner (2).
`W` = live grants where the caller is the viewer (2). `R` = requests in one
direction (1). `K` = notices in the 50-row page (3). `D` = distinct people those
notices name (3). `G` = every live grant in the school (160).

| Route or job | What it reads | Rows per call |
| --- | --- | ---: |
| `POST /api/auth/firebase` | session→account join, then the account by Firebase uid, then the same lookup after a first sign-in; writes one session | 4 |
| `POST /api/auth/logout` | session→account join | 2 |
| `GET /api/me` | session→account join only | 2 |
| `PATCH /api/me` | session→account join; one `UPDATE`; **no read-back** | 2 |
| `DELETE /api/me` | session→account join, then the caller's live grants (V) | 4 |
| `GET /api/directory?q=<profile id>` | session, then **one indexed account row** | 3 |
| `GET /api/directory?q=<name>` or empty | session, then every account row to decrypt and match | 2 + N = 82 |
| `GET /api/social-web` | session, then every account (N) and every live grant (G) | 2 + N + G = 242 |
| `GET /api/social-web/diagnostic` | session, one `count(*)` over accounts (N), and only the caller's own edges | 2 + N + ~4 = 86 |
| `GET /api/requests` | session, then one join per direction (R each) | 2 + 2R + 2R = 6 |
| `POST /api/requests` | session, target account by profile id, existing grant | 4 |
| `POST /api/requests/:id` | session, the request row | 3 |
| `DELETE /api/requests/:id` | session, the request row | 3 |
| `GET /api/grants` | session, then one join per direction (V and W) | 2 + 2V + 2W = 10 |
| `DELETE /api/grants/:id` | session, the grant row | 3 |
| `DELETE /api/grants/viewing/:id` | session, the grant row | 3 |
| `POST /api/grants/restore` | session, then the grants this account revoked (0 normally) | 2 |
| `GET /api/notices` | session, up to 50 notice rows (K), the people they name (D) | 2 + K + D = 8 |
| `POST /api/notices/seen` | session, one `UPDATE` | 2 |
| `DELETE /api/notices/:id` | session, one `DELETE` | 2 |
| `GET /api/schedule/:profileId` | session, the owner's account row, the live grant | 2 + 2 = 4 |
| `GET /api/version` | nothing | 0 |
| `GET /api/stats` | public; one statement of scalar counts over accounts, sessions, grants, requests and notices, plus the newest timestamp | 1 statement, 1 result row; scans the small tables without joining or compounding. Cached at the edge for 300 s, so a repeat costs 0 rows |
| `GET /api/admin/auto-grants` | grants nobody approved, with both profiles in one join | not part of a school day |

## The normal school day

The model asked for: **80 friends open the dashboard twice, and each looks at
two profiles.** A dashboard load (`settings.html`) makes four calls — `me`,
`requests`, `grants`, `notices` — and then one `schedule` call per friend whose
schedule the account holds, which is two here. A profile view is the `schedule`
call.

That is 160 loads, 640 read calls and 320 profile views.

### Before

| Step | Calls a day | Rows a call | Rows a day |
| --- | ---: | ---: | ---: |
| `GET /api/me` | 160 | 2 | 320 |
| `GET /api/requests` | 160 | 6 | 960 |
| `GET /api/grants` | 160 | 10 | 1,600 |
| `GET /api/notices` | 160 | 8 | 1,280 |
| `GET /api/schedule` | 320 | 4 | 1,280 |
| **Total** | **640** | | **5,440** |

Each of the four authenticated calls paid for its own session→account join, so
the same student's account was read four times in one page load.

### After

| Step | Calls a day | Rows a call | Rows a day |
| --- | ---: | ---: | ---: |
| `GET /api/me` | 160 | 2 | 320 |
| `GET /api/requests` | 160 | 4 | 640 |
| `GET /api/grants` | 160 | 8 | 1,280 |
| `GET /api/notices` | 160 | 6 | 960 |
| `GET /api/schedule` | 320 | 2 | 640 |
| **Total** | **640** | | **3,840** |

`GET /api/stats` is not part of a dashboard load. Polled every minute, its
300 s edge cache limits it to one table scan per 5 minutes (at most 288 scans a
day), about 86,000 rows a day in the pessimistic case; a few reads a day is
far less.

A load that repeats inside the cache window costs **0** rows (measured below).

### The rest of a day

These are not in the 160-load model, but they are real:

| Job | Calls a day | Rows a call | Rows a day |
| --- | ---: | ---: | ---: |
| Social web tab, each student once | 80 | 242 | 19,360 |
| Directory, 200 profile-ID searches | 200 | 3 | 600 |
| Directory, 200 name searches | 200 | 82 | 16,400 |
| Sign-in | 80 | 4 | 320 |
| **Wider day** | | | **~40,500** |

About **40,000 rows a day**, or 0.8% of the shared 5M. The 5M that ran out on
the other app cannot have been caused by this load model; what matters here is
that this app stays at a small, bounded fraction of the allowance and cannot
spike when 80 people load the page together.

## The wasteful reads that were fixed

1. **The session row, read four times per page load.** Every authenticated call
   ran the same session→account join. `currentAccount` now keeps that raw row in
   the Cache API for 60 s, keyed by the session token's hash. The row is stored
   still encrypted and still goes through `readAccount`, so decryption and the
   lazy migration are unchanged.
2. **A full accounts scan to look up one profile ID.** The usual directory
   search is a profile ID read off a classmate's page, and it has a blind index.
   An ID-shaped query now reads **one row** instead of all 80. Name search still
   has to decrypt the table (names are ciphertext, so no index can answer it),
   but its answer is cached for 60 s per query.
3. **A full scan of accounts and grants every time the Social web tab opened.**
   The graph is the same for every signed-in student, so one copy is stored for
   120 s. A lunch-time rush now costs one scan, not one per student.
4. **The diagnostic read every grant in the school.** It now counts accounts in
   SQL and reads only the edges the caller is on, using the two grant indexes.
5. **`PATCH /api/me` read the row back after writing it.** The reply is now
   built from the patch it just wrote: one write, no read.
6. **The admin grant list ran one query per grant.** The viewer's profile is now
   part of the same join.
7. **`SELECT *` where a few columns were used.** The directory scan and the
   social-web scan now select only the columns their output needs. Rows read is
   unchanged, but the Worker decrypts and transfers far less per row.
   `SELECT *` is narrowed in the request, grant and notice handlers too.

## The guard: the Workers Cache API

Nothing has to be created, set or clicked. There is no token, no secret, no KV
binding and no change to `wrangler.toml`.

| What | Key | TTL |
| --- | --- | --- |
| Session→account row | token SHA-256 | 60 s |
| `me`, `grants`, `requests`, `notices`, `diagnostic` | token SHA-256 | 60 s |
| `directory` | token SHA-256 + query string | 60 s |
| `schedule/:profileId` | token SHA-256 + profile id | 15 s |
| Social web graph | none — one copy for everyone | 120 s |
| Public stats (`/api/stats`) | none — the same counts for everyone | 300 s |

- The key carries the **hash** of the session cookie, so one student's entry can
  never answer another student's request. The cookie itself is never stored.
- The browser is always sent `Cache-Control: no-store`. The reusable copy lives
  in the Worker's colo, not on the device.
- A write by the same session deletes that session's entries, so the page never
  shows its own change as stale. (A directory entry names the query it answered,
  so it expires on its own 60 s TTL rather than being deleted.) Schedule entries
  are not purged (a write does not name the profile), which is why their TTL is
  15 s: a revoked viewer can
  see a cached copy for at most 15 seconds, and the card's own copy of a
  friend's schedule was already in `localStorage` before this change.
- Only `200` responses are stored. Signed-out, `403`, `404` and `500` responses
  are not, and nothing that sets a cookie is cached.
- Mutations are never cached. Admin routes and `/api/version` bypass the cache.
- `GET /api/stats` needs no session and returns counts only. Its one statement
  scans the tables to count them, which is bounded by the school's size (about
  300 rows on the model above). The answer is a single shared cache entry for
  300 s, and the response also sends `Cache-Control: public, max-age=60,
  s-maxage=300`. So the extra cost is at most one scan per colo per 5 minutes,
  not one per reader.

What it buys, in the worst realistic case:

| Burst | Rows read |
| --- | ---: |
| 80 students load the dashboard in the same minute | 80 × 24 = 1,920, then 0 for the rest of the minute |
| 80 students open the Social web in the same two minutes | one scan = 242 |
| A student reloads the same dashboard 50 times in a minute | 24 |
| 80 students search the same name in a minute | 80 × 82 = 6,560 |

A request that hits the cache runs no SQL at all: no session read, no account
read, no scan.

## Proof

`worker/test/reads.test.mjs` seeds five accounts, two viewing grants, two viewer
grants, one request each way and three notices, then counts rows with the rule
above while the Worker runs against a real (in-memory) SQLite database.

Measured on this branch:

```
dashboard load, cache empty
  GET /api/me                    2 rows
  GET /api/requests              4 rows
  GET /api/grants                8 rows
  GET /api/notices               6 rows
  GET /api/schedule (alice)      2 rows
  GET /api/schedule (carol)      2 rows
  TOTAL                         24 rows

the same load again, inside the TTL
  TOTAL                          0 rows

one profile view: 2 rows (2 for the session, read once)
directory search by exact profile ID: 1 rows
directory search by name: 5 rows (the table, as before)
social web: 11 rows cold, 2 rows for another student inside the TTL
```

Before the change the same load and profile view cost 34 and 4 rows. Run it
with `node worker/test/reads.test.mjs`.

## Limits worth knowing

- The Cache API is per colo. A student in a different colo pays one cold read
  per TTL window; the arithmetic above is unaffected at one school's scale.
- The Social web graph can be up to 2 minutes old. The README already said it
  refreshes on tab entry, and nothing in it grants access, so this is safe.
- A name search must still decrypt the whole accounts table. That is what
  encryption costs, and at 80 accounts it is 80 rows, cached for 60 s per query.
- The 5M allowance is shared. Keeping this app near 40,000 rows a day leaves the
  other project its headroom, whatever it does.
