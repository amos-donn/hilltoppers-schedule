/**
 * Integration test for the schedule card (index.html).
 *
 * Two things are proved here.
 *
 * 1. The card consumes the friend shape the settings page writes -- courses,
 *    lunch wave, grade, time format. Rendering block names depends on the time
 *    of day (outside school hours the card correctly shows "School ended"), so
 *    rather than assert on visible text the card's own display resolver is
 *    driven with a saved friend entry. That resolver is what turns a friend's
 *    blockPrefs into a label, so testing it directly proves the integration
 *    without depending on the clock.
 *
 * 2. Embedded as a Topping, the card can still find the account's friends.
 *    A cross-site iframe does not share localStorage with the settings page and
 *    the browser withholds third-party cookies, so the card asks the Worker for
 *    the account's grants instead. The embedded card is mounted with an empty
 *    localStorage, so any friend that appears can only have come from the Worker.
 *
 * jsdom cannot express a frame: window.top is non-configurable and always self.
 * The page asks schedule-friends.js whether it is embedded, so that decision is
 * injected for the embedded case and left alone otherwise. The Worker, the fake
 * Firebase endpoints and the cookie jar come from ./harness.mjs, so this suite
 * and page.test.mjs share one backend.
 */
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

import {
  API_ORIGIN, repoPath, routerFetch, wait, signInAs, setCookieJar, getCookieJar,
} from './harness.mjs';

// jsdom does not fetch, so the shared router serves both the Worker and the
// published schedule JSON.
const rawHtml = readFileSync(repoPath('index.html'), 'utf8');
const EST = 'America/New_York';

// A real school day for any weekday this might run on.
const specialDays = {};
for (let offset = -2; offset <= 14; offset++) {
  const key = new Intl.DateTimeFormat('en-CA', { timeZone: EST }).format(new Date(Date.now() + offset * 86400000));
  specialDays[key] = { type: 'abdec', color: 'Green Day' };
}
const abdec = readFileSync(repoPath('schedule/abdec.json'), 'utf8');

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.endsWith('.json')) {
    if (url.endsWith('special_days.json')) return new Response(JSON.stringify(specialDays), { status: 200 });
    if (url.endsWith('special_periods.json')) return new Response('[]', { status: 200 });
    if (url.endsWith('day_type.json')) return new Response('{}', { status: 200 });
    if (url.endsWith('abdec.json')) return new Response(abdec, { status: 200 });
    return new Response('null', { status: 200 });
  }
  return routerFetch(input, init);
};

// jsdom runs the page's own inline script during parse, before the externals can
// be supplied, so strip every script and inject them in order.
const inline = rawHtml.split('<script>').pop().split('</script>')[0];
const html = rawHtml.replace(/<script[\s\S]*?<\/script>/g, '');

/** Mount a fresh card. `frame` forces the embedded decision the page makes. */
function mountPage({ frame = false, seed = null, friendsSource = null } = {}) {
  const errors = [];
  const opens = [];
  const d = new JSDOM(html, {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = (input, init) => globalThis.fetch(input, init);
      window.open = (url) => { opens.push(url); return null; };
    },
  });
  const w = d.window;
  w.addEventListener('error', (e) => errors.push(String(e.error || e.message)));

  for (const f of ['notices-core.js', 'schedule-core.js', 'account.js', 'schedule-friends.js']) {
    const s = w.document.createElement('script');
    s.textContent = friendsSource && f === 'schedule-friends.js' ? friendsSource : readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  // The one seam: reading window.top is the only thing that decides framing,
  // and jsdom cannot be made to answer "framed".
  if (frame) w.HTFriends.isEmbedded = () => true;

  // Seeded before the page script runs, the way a returning visitor's browser
  // already holds it when the page loads.
  if (seed) {
    w.localStorage.setItem('friends', JSON.stringify(seed.friends));
    w.localStorage.setItem('selectedFriend', seed.selectedFriend);
  }

  const cardScript = w.document.createElement('script');
  cardScript.textContent = readFileSync(repoPath('schedule-card.js'), 'utf8');
  w.document.head.appendChild(cardScript);

  const pageScript = w.document.createElement('script');
  pageScript.textContent = inline;
  w.document.body.appendChild(pageScript);

  return {
    window: w,
    errors,
    opens,
    settle: async (times = 30) => { for (let i = 0; i < times; i++) await wait(25); },
    text: () => w.document.getElementById('root').textContent,
    // The page refreshes on visibilitychange, which is how a test re-runs the
    // load path after changing who is signed in.
    pokeRefresh: () => w.document.dispatchEvent(new w.Event('visibilitychange')),
  };
}

const patchProfile = (body) => routerFetch(`${API_ORIGIN}/api/me`, {
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const myProfile = async () => (await routerFetch(`${API_ORIGIN}/api/me`)).json();

// Exactly what the settings page saves for a friend added from the directory.
const seeded = {
  email: 'brave-heron-4821',
  name: 'Erin',
  grade: 11,
  lunchWave: 1,
  timeFormat: '24h',
  blockPrefs: {
    A: { name: 'Chemistry', alternating: false },
    B: { name: 'English', alternating: false },
    C: { name: 'Physics', alternating: false },
    D: { name: 'History', alternating: false },
    E: { name: 'Free Block', alternating: false, free: true },
  },
};

const results = [];
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; results.push(`  ok  ${name}`); }
  catch (e) { results.push(`FAIL  ${name}\n        ${e && e.message}`); }
}

// ---------------------------------------------------------------------------
// Opened directly: friends come from localStorage, as before.
// ---------------------------------------------------------------------------
const local = mountPage({ frame: false, seed: { friends: [seeded], selectedFriend: seeded.email } });

await test('the card mounts without error', async () => {
  await local.settle();
  assert.equal(local.errors.length, 0, local.errors.join(' | '));
  assert.ok(local.window.document.getElementById('root').children.length > 0, 'something rendered');
});

await test('the seeded friend appears as the selected friend', async () => {
  assert.match(local.text(), /Erin/, 'the friend name is shown');
  assert.match(local.text(), /brave-heron-4821/, 'and their profile ID');
});

await test('the saved friend entry resolves to their custom course names', async () => {
  const H = local.window.HT;
  const display = H.resolveBlockDisplay('A Block', 'Green Day', seeded.blockPrefs);
  assert.equal(display.label, 'Chemistry', "the friend's own course name is used");
  assert.equal(display.isFree, false);
  const free = H.resolveBlockDisplay('E Block', 'Green Day', seeded.blockPrefs);
  assert.equal(free.isFree, true, 'a free block stays free');
});

await test('a friend with no courses still resolves to the real block name', async () => {
  const H = local.window.HT;
  const display = H.resolveBlockDisplay('A Block', 'Green Day', H.createEmptyPreferences());
  assert.equal(display.label, 'A Block', 'the default label is used rather than a blank');
});

await test('the card can load a real school day of blocks', async () => {
  const schedule = await local.window.HT.loadBlocksForDate(new Date());
  assert.notEqual(schedule.networkFailed, true, 'the schedule data loaded');
  assert.ok(schedule.blocks.length > 0, 'blocks are available to render');
});

await test('not embedded, the card does not ask the Worker for friends', async () => {
  // Same origin as settings.html, so localStorage already has the friends. This
  // also keeps the direct page working for a visitor with no account.
  const page = mountPage({ frame: false });
  let asked = false;
  page.window.HTAccount.listGrants = async () => { asked = true; return { ok: false }; };
  await page.settle();
  page.pokeRefresh();
  await page.settle();
  assert.equal(asked, false, 'the Worker was not asked for friends');
  assert.equal(page.errors.length, 0, page.errors.join(' | '));
});

// ---------------------------------------------------------------------------
// Embedded as a Topping: friends must come from the Worker.
// ---------------------------------------------------------------------------
await test('the card loads as a skeleton before it says there is nobody', async () => {
  // A signed-in browser gets its friends from the account, one request away. The
  // card used to paint "Get a life." for that moment and then replace it, which
  // reads as the page being wrong about you.
  setCookieJar('');
  const page = mountPage({ frame: true });
  try {
    assert.doesNotMatch(page.text(), /Get a life/,
      'no verdict is painted before the answer is in');
    assert.ok(page.window.document.querySelector('.card-skeleton'),
      'a card-shaped skeleton stands in for it');
    assert.match(page.text(), /Loading your friends/, 'and says what it is doing, for a screen reader');

    await page.settle();
    assert.equal(page.window.document.querySelector('.card-skeleton'), null, 'the skeleton is gone');
    assert.match(page.text(), /Get a life/, 'truly signed out, the empty state does appear');
  } finally {
    page.window.close();
  }
});

await test('embedded with no session, the card offers sign-in', async () => {
  setCookieJar('');
  const page = mountPage({ frame: true });
  await page.settle();
  page.pokeRefresh();
  await page.settle();
  assert.equal(page.errors.length, 0, page.errors.join(' | '));
  assert.equal(page.window.document.querySelector('.card-skeleton'), null,
    'the skeleton gave way to the real card');
  // One sign-in prompt, the same component the settings page uses: a line
  // about what an account gives you and the real button.
  assert.match(page.text(), /Sign in with Hilltoppers/, 'the card offers the real sign-in button');
  assert.match(page.text(), /friends\u2019 schedules/, 'and one line about what signing in gives you');
  const mark = page.window.document.querySelector('.signin-prompt .signin-prompt__logo');
  assert.ok(mark, 'and carries the Hilltoppers mark');
  // The mark is the real PNG now, not the old hand-drawn house glyph.
  assert.equal(mark.tagName, 'IMG', 'the mark is an image, not an inline glyph');
  assert.match(mark.getAttribute('src'), /^icons\/logo-h\.png\?v=/,
    'pointing at the H mark asset with a cache-busting token');
  assert.equal(mark.getAttribute('alt'), '', 'and it is decorative, so it carries no text');

  // Clicking it must open a tab. The frame has no room for a sign-in form, and
  // the session belongs to the settings page, so the click hands off to it.
  const button = page.window.document.querySelector('.signin-prompt button');
  assert.ok(button, 'the sign-in button rendered');
  button.dispatchEvent(new page.window.Event('click', { bubbles: true }));
  assert.equal(page.opens.length, 1, 'sign-in opened exactly one tab');
  assert.match(page.opens[0], /settings\.html$/, 'pointing at the settings page, where signing in happens');

  // The component is the same shape on both pages: a line over a button.
  const component = readFileSync(repoPath('index.html'), 'utf8')
    .match(/\.signin-prompt\s*\{[^}]*\}/g).join(' ');
  assert.match(component, /display:\s*flex/, 'the prompt is a flex box');
  assert.match(component, /flex-direction:\s*column/, 'with the line above the button');
});

await test('embedded, the card shows the friends the account was granted', async () => {
  // Erin publishes her profile with auto-grant and saves real course data, the
  // way the settings page does.
  await signInAs('sub-card-erin', 'erin@example.org', 'Erin');
  await patchProfile({
    isPublic: true, autoGrant: true, displayName: 'Erin',
    grade: seeded.grade, lunchWave: seeded.lunchWave, timeFormat: seeded.timeFormat,
    blockPrefs: seeded.blockPrefs,
  });
  const erinProfile = (await myProfile()).profileId;

  // Alex signs in and asks for Erin's schedule. Public + auto-grant means the
  // grant is created immediately, which is the case the card has to render.
  await signInAs('sub-card-alex', 'alex@example.org', 'Alex');
  const alexCookie = getCookieJar();
  const ask = await routerFetch(`${API_ORIGIN}/api/requests`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ profileId: erinProfile }),
  });
  assert.equal((await ask.json()).status, 'granted', 'the public profile granted access at once');

  // Mount as the Topping iframe would: Alex's session, empty localStorage.
  setCookieJar(alexCookie);
  const page = mountPage({ frame: true });
  await page.settle(60);

  assert.equal(page.errors.length, 0, page.errors.join(' | '));
  assert.doesNotMatch(page.text(), /Get a life/, 'the empty state is not shown');
  assert.match(page.text(), /Erin/, 'the granted friend reaches the card');
  assert.doesNotMatch(page.text(), new RegExp(erinProfile),
    'the profile id stays off the card');
  assert.equal(page.window.document.querySelector('.friend-email'), null,
    'the card has no id line at all');

  // And the entry carries the real schedule data, not just a name.
  const outcome = await page.window.HTFriends.loadAccountFriends(page.window.HTAccount);
  const friend = outcome.friends.find((f) => f.email === erinProfile);
  assert.ok(friend, 'the grant became a friend entry');
  assert.equal(friend.grade, seeded.grade);
  assert.equal(friend.lunchWave, seeded.lunchWave);
  assert.equal(friend.timeFormat, seeded.timeFormat);
  const display = page.window.HT.resolveBlockDisplay('A Block', 'Green Day', friend.blockPrefs);
  assert.equal(display.label, 'Chemistry', 'the course the account saved reaches the card');
});

// ---------------------------------------------------------------------------
// The once-a-second countdown patches the card in place rather than rebuilding
// it. A full rebuild every tick is what made the card look like it was
// refreshing every few seconds, and it tore down and recreated every node --
// losing focus, hover and scroll -- on a clock tick that only moves a countdown.
// ---------------------------------------------------------------------------
await test('a clock tick updates the countdown in place instead of rebuilding the card', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }

  const H = w.HT;
  const dateKey = H.todayKey();
  const baseDate = H.parseDateKey(dateKey);
  const schedule = {
    dateKey,
    dayType: null,
    details: null,
    blocks: [
      { id: 'b1', name: 'A Block', start: '08:00', end: '09:00' },
      { id: 'b2', name: 'B Block', start: '09:00', end: '10:00' },
    ],
  };
  const friend = H.normalizeFriend({ email: 'erin@example.com', name: 'Erin', grade: 11 });
  const now = H.parseBlockTime('08:30', baseDate);

  const root = w.document.getElementById('root');
  const card = w.ScheduleCard.mount(root, {
    schedule, friends: [friend], selectedFriend: friend.email, now,
  });

  const statusBefore = root.querySelector('.status');
  const countdownBefore = root.querySelector('.time-value');
  assert.ok(countdownBefore, 'the countdown rendered');
  assert.equal(countdownBefore.textContent, '30:00', 'it starts at the real remaining time');
  assert.equal(root.querySelector('.progress-bar-fill').style.width, '50%', 'the bar is half way');

  // One second later: the same nodes, updated.
  card.tick(new Date(now.getTime() + 1000));
  assert.equal(root.querySelector('.status'), statusBefore, 'the status card was not rebuilt');
  assert.equal(root.querySelector('.time-value'), countdownBefore, 'the countdown node is the same node');
  assert.equal(countdownBefore.textContent, '29:59', 'and it advanced by a second');
  assert.match(root.querySelector('.progress-bar-fill').style.width, /^50\.0/, 'the bar advanced too');

  // Crossing a block boundary is a real transition, so the card does rebuild
  // and recomputes the status from the new time.
  card.tick(new Date(now.getTime() + 31 * 60 * 1000));
  assert.notEqual(root.querySelector('.status'), statusBefore, 'the boundary re-rendered');
  assert.match(root.textContent, /B Block/, 'the next block is now the current one');
  assert.equal(root.querySelector('.time-value').textContent, '59:00', 'counting down the new block');
});


// ---------------------------------------------------------------------------
// The primary card: collapsed it is the live status card (period, subject and
// remaining time); tapping it expands the whole day. The friends section below
// is one card per friend, each expanding to their own day.
// ---------------------------------------------------------------------------
await test('the collapsed primary card shows the period, subject and remaining time', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [
      { id: 'b1', name: 'A Block', start: '08:00', end: '09:00' },
      { id: 'b2', name: 'B Block', start: '09:00', end: '10:00' },
    ],
  };
  const self = H.normalizeFriend({
    email: 'me@example.com', name: 'Sam', grade: 11,
    blockPrefs: { A: { name: 'Chemistry', alternating: false } },
  });
  const now = H.parseBlockTime('08:30', baseDate);
  const root = w.document.getElementById('root');
  w.ScheduleCard.mount(root, { schedule, self, now });

  // Collapsed: the day's list is not rendered, only the status card.
  assert.equal(root.querySelector('.schedule-list.collapsed') !== null, true, 'the day starts collapsed');
  assert.match(root.querySelector('.current-period').textContent, /8:00/, 'the block time span is named');
  assert.equal(root.querySelector('.time-value').textContent, '30:00', 'and the remaining time');
  assert.equal(root.querySelector('.friend-heading').textContent.trim(), '',
    'your own card is not headed with your name, which crowded the bell');
  // The period badge sits on the name row next to the name, not stacked above
  // the subject, so the top of the card stays compact.
  const badge = root.querySelector('.status-heading-row .current-block-badge');
  assert.ok(badge, 'the period badge lives on the name row');
  assert.match(badge.textContent, /A Block/, 'and names the period');
  assert.equal(root.querySelector('.current-details .current-block-badge'), null, 'the badge is not repeated above the subject');
  assert.match(root.querySelector('.current-name').textContent, /Chemistry/, 'the subject is named on its own line');
});

await test('tapping the collapsed primary card expands the whole day', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [
      { id: 'b1', name: 'A Block', start: '08:00', end: '09:00' },
      { id: 'b2', name: 'B Block', start: '09:00', end: '10:00' },
    ],
  };
  const self = H.normalizeFriend({ email: 'me@example.com', name: 'Sam', grade: 11 });
  const root = w.document.getElementById('root');
  w.ScheduleCard.mount(root, { schedule, self, now: H.parseBlockTime('08:30', baseDate) });

  const body = root.querySelector('.status-body');
  assert.ok(body.classList.contains('is-tappable'), 'the card body reads as tappable');
  assert.equal(body.querySelector('.schedule-toggle'), null, 'there is no separate Schedule button to aim at');
  assert.equal(body.getAttribute('aria-expanded'), 'false', 'and the card announces it is folded');
  // No control sits inside the tap target: the bell and the gear are in the
  // header row above it, where their clicks cannot fold the day.
  assert.equal(body.querySelector('.settings-button'), null, 'the gear sits outside the tap target');
  assert.equal(body.querySelector('.notices-button'), null, 'and so does the bell');
  assert.ok(root.querySelector('.status-heading-row .card-actions .settings-button'),
    'both are still on the card, in its header row');
  body.dispatchEvent(new w.Event('click', { bubbles: true }));

  assert.equal(root.querySelector('.schedule-list.collapsed'), null, 'the day is no longer collapsed');
  const blocks = root.querySelectorAll('.schedule-list .block-name');
  assert.equal(blocks.length, 2, 'the whole timetable is revealed');
  assert.equal(blocks[0].textContent, 'A Block');
  assert.equal(blocks[1].textContent, 'B Block');

  // The same card folds it back up: one control, both directions. The list
  // stays in the DOM (collapsed to zero height), so the class is the signal.
  const opened = root.querySelector('.status-body');
  assert.equal(opened.getAttribute('aria-expanded'), 'true', 'the open card says so');
  opened.dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.ok(root.querySelector('.schedule-list.collapsed'), 'tapping the card again folds the day away');
  assert.equal(root.querySelector('.schedule-list .module-collapse').style.height, '0px', 'and it is collapsed to nothing');
});

await test('tapping the settings gear does not fold the primary card', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [{ id: 'b1', name: 'A Block', start: '08:00', end: '09:00' }],
  };
  const self = H.normalizeFriend({ email: 'me@example.com', name: 'Sam', grade: 11 });
  const root = w.document.getElementById('root');
  w.ScheduleCard.mount(root, { schedule, self, now: H.parseBlockTime('08:30', baseDate) });

  root.querySelector('.status-body').dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.ok(root.querySelector('.schedule-list:not(.collapsed)'), 'the day is open');

  // The gear is outside the tap target, so its own click cannot also fold the
  // day. Fire it and check the day is untouched.
  const gear = root.querySelector('.status-heading-row .card-actions .settings-button');
  assert.ok(gear, 'the gear is outside the tap target');
  gear.dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.ok(root.querySelector('.schedule-list:not(.collapsed)'), 'the day stays open behind the gear');
});

await test('tapping a lunch-wave block row opens it without folding the day', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [{
      id: 'b1', name: 'C Block', start: '11:20', end: '12:50',
      subBlocks: [
        { name: '1st Lunch', start: '11:20', end: '11:50' },
        { name: '2nd Lunch', start: '11:35', end: '12:05' },
      ],
    }],
  };
  const self = H.normalizeFriend({ email: 'me@example.com', name: 'Sam', grade: 11, lunchWave: 1 });
  const root = w.document.getElementById('root');
  w.ScheduleCard.mount(root, { schedule, self, now: H.parseBlockTime('11:30', baseDate) });

  root.querySelector('.status-body').dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.ok(root.querySelector('.schedule-list:not(.collapsed)'), 'the day is open');

  // The row's own handler opens the lunch waves; the card must stay open too.
  const row = root.querySelector('.block-row.expandable');
  assert.ok(row, 'the lunch block row is expandable');
  row.dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.ok(root.querySelector('.schedule-list:not(.collapsed)'), 'the day stays open behind the row');
  assert.ok(root.querySelector('.subblock-list'), 'and the lunch waves are revealed');
});

await test("the friends section is one card per friend, expanding to their day", async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [
      { id: 'b1', name: 'A Block', start: '08:00', end: '09:00' },
      { id: 'b2', name: 'B Block', start: '09:00', end: '10:00' },
    ],
  };
  const self = H.normalizeFriend({ email: 'me@example.com', name: 'Sam', grade: 11 });
  const friend = H.normalizeFriend({
    email: 'erin@example.com', name: 'Erin', grade: 11,
    blockPrefs: { A: { name: 'Physics', alternating: false } },
  });
  const root = w.document.getElementById('root');
  w.ScheduleCard.mount(root, { schedule, self, friends: [friend], now: H.parseBlockTime('08:30', baseDate) });

  const section = root.querySelector('.friends-list');
  assert.ok(section, "the Friends' Schedules section rendered");
  assert.match(section.querySelector('.friends-heading').textContent, /Friends' Schedules/);

  const card = root.querySelector('.friend-card');
  assert.ok(card, 'one card per friend');
  assert.match(card.querySelector('.friend-name').textContent, /Erin/, 'the friend is named');
  assert.match(card.querySelector('.friend-course').textContent, /Physics/, 'with their live class');
  assert.match(card.querySelector('.friend-time').textContent, /30:00/, 'and the time left in it');
  // Everyone is in the same block, so naming it on every card says nothing.
  assert.equal(card.querySelector('.friend-block-badge'), null,
    "the card does not name the friend's block");
  assert.ok(card.querySelector('.schedule-list.collapsed'), 'their day starts collapsed');

  // Clicking the card expands their full day as an accordion.
  card.querySelector('.friend-card-head').dispatchEvent(new w.Event('click', { bubbles: true }));
  const open = root.querySelector('.friend-card');
  assert.equal(open.querySelector('.schedule-list.collapsed'), null, 'their day is expanded');
  assert.equal(open.querySelectorAll('.block-name').length, 2, 'showing every period');
});

await test('a clock tick advances every countdown in place, self and friends alike', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  const H = w.HT;
  const baseDate = H.parseDateKey(H.todayKey());
  const schedule = {
    dateKey: H.todayKey(), dayType: null, details: null,
    blocks: [{ id: 'b1', name: 'A Block', start: '08:00', end: '09:00' }],
  };
  const self = H.normalizeFriend({ email: 'me@example.com', name: 'Sam', grade: 11 });
  const friend = H.normalizeFriend({ email: 'erin@example.com', name: 'Erin', grade: 11 });
  const now = H.parseBlockTime('08:30', baseDate);
  const root = w.document.getElementById('root');
  const card = w.ScheduleCard.mount(root, { schedule, self, friends: [friend], now });

  const primaryBefore = root.querySelector('.time-value');
  const friendBefore = root.querySelector('.friend-time');
  assert.equal(primaryBefore.textContent, '30:00');
  assert.equal(friendBefore.textContent, '30:00');

  card.tick(new Date(now.getTime() + 1000));
  assert.equal(root.querySelector('.time-value'), primaryBefore, 'the primary countdown node is unchanged');
  assert.equal(root.querySelector('.friend-time'), friendBefore, 'the friend countdown node is unchanged');
  assert.equal(primaryBefore.textContent, '29:59', 'the primary countdown advanced');
  assert.equal(friendBefore.textContent, '29:59', 'the friend countdown advanced');
});

await test('your own schedule is read from this browser when the page is opened directly', async () => {
  const d = new JSDOM('<div id="root"></div>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'schedule-friends.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  // Nothing saved yet: there is no self to show.
  assert.equal(w.HTFriends.selfFromLocal(), null, 'an unconfigured browser has no self');

  w.HT.saveIdentity({ name: 'Sam', email: 'sam@example.com' });
  w.HT.saveSchedulePrefs({ lunchPeriod: 1, timeFormat: '24h', lunchWave: 2, graduationYear: w.HT.graduationYearFromGrade(11) });
  const self = w.HTFriends.selfFromLocal();
  assert.ok(self, 'a configured browser has a self');
  assert.equal(self.name, 'Sam');
  assert.equal(self.timeFormat, '24h', 'the saved time format is carried');
  assert.equal(self.grade, 11, 'the saved grade is carried');
  assert.equal(self.lunchWave, 2, 'and the lunch wave');
});


await test('signed in, the primary card is your own schedule even opened directly', async () => {
  // Alex is still signed in from the embedded test above. Give the account its
  // own courses, then mount the page the way a signed-in visitor opening it
  // directly would -- no frame, and nothing saved in localStorage.
  await patchProfile({
    displayName: 'Alex', grade: 12, lunchWave: 2, timeFormat: '24h',
    blockPrefs: { A: { name: 'Calculus', alternating: false } },
  });
  const page = mountPage({ frame: false });
  await page.settle(60);
  page.pokeRefresh();
  await page.settle(60);

  assert.equal(page.errors.length, 0, page.errors.join(' | '));
  assert.equal(page.window.document.querySelector('.friend-heading').textContent.trim(), '',
    'the primary card leaves its top row to the bell and the gear');
  // Their own courses reach the card, not a friend's.
  const H = page.window.HT;
  const me = page.window.HTAccount.current();
  assert.equal(me.displayName, 'Alex', 'the account is the source of the primary card');
  const display = H.resolveBlockDisplay('A Block', 'Green Day', me.blockPrefs);
  assert.equal(display.label, 'Calculus', 'the account courses are used');
});



// GitHub Pages caches every file for ten minutes under an unversioned name, so
// a just-deployed index.html can briefly run against a schedule-friends.js from
// before that deploy. PR #22 made the page call two exports that file did not
// have, and a missing one threw before the card mounted -- the page came up
// blank. The page now degrades to "no self schedule" instead, so the card still
// renders. This runs the real index.html with the pre-#22 friend module.
await test('a stale cached schedule-friends.js does not blank the page', async () => {
  const staleFriends = readFileSync(repoPath('schedule-friends.js'), 'utf8')
    // Strip the two exports the page gained, leaving the older module behind.
    .replace(/selfFromAccount: selfFromAccount,?\n/, '')
    .replace(/selfFromLocal: selfFromLocal,?\n/, '');

  const page = mountPage({ friendsSource: staleFriends });
  await page.settle(40);

  assert.equal(page.errors.length, 0, 'no uncaught error escapes: ' + page.errors.join(' | '));
  assert.ok(page.text().length > 0, 'the card renders rather than coming up blank');
  assert.match(page.text(), /Settings/, 'the card still shows its settings affordance');
});

await test('only the day card bleeds to the frame; the rest of the page keeps its inset', async () => {
  // The frame is the edge inside a Topping, and the day card should run to it.
  // Everything else -- the heading, the friends list, the title -- keeps the
  // page's inset. The card pulls itself out with negative margins rather than
  // the page dropping its padding, so the change cannot spread to the rest of
  // the page.
  const popup = rawHtml.match(/\.popup\s*\{\s*padding:\s*([^;]+);/);
  assert.ok(popup, '.popup sets a padding');
  assert.equal(popup[1].trim(), '12px', 'the page keeps a uniform inset for everything else');

  const card = rawHtml.match(/\.primary-card\s*\{\s*margin:\s*([^;]+);/);
  assert.ok(card, 'the day card sets a margin');
  const m = card[1].trim().split(/\s+/);
  assert.equal(m[0], '-12px', 'pulled up out of the page inset to reach the frame top');
  assert.equal(m[1], '-12px', 'and out to both sides');
  assert.equal(m[2], '12px', 'with the 12px it already carried put back below, so nothing under it moves');

  const status = rawHtml.match(/\.primary-card\s*>\s*\.status\s*\{([^}]*)\}/);
  assert.ok(status, 'the card body is styled for this page');

  // The text must not move. It keeps the 24px it had -- the old 12px gutter
  // plus the card's 12px padding -- so the content box stays the same width
  // and no line wraps differently. The bottom stays 12px because the progress
  // bar hangs off it with a -12px margin and a larger inset would pull the bar
  // away from the card.
  const pad = status[1].match(/padding:\s*([^;]+);/);
  assert.ok(pad, 'the card body sets a padding');
  assert.equal(pad[1].trim(), '24px 24px 12px', 'contents keep their place: ' + pad[1]);

  // The top corners are against the frame now, so they square off; the bottom
  // ones are not, and stay rounded.
  assert.match(status[1], /border-radius:\s*0 0 12px 12px/, 'top corners square, bottom rounded');

  // The time bar runs the card's full width. popup.css cancels the extension's
  // 12px padding with a negative margin, but this card's sides are 24px, so
  // without its own override the bar would stop 12px short of each edge and
  // read as inset while the card above it is not.
  const bar = rawHtml.match(/\.primary-card\s*>\s*\.status\s+\.progress-bar-container\s*\{([^}]*)\}/);
  assert.ok(bar, 'the bar is told about the wider card');
  assert.match(bar[1], /margin-left:\s*-24px/, 'bar reaches the left edge');
  assert.match(bar[1], /margin-right:\s*-24px/, 'bar reaches the right edge');
  // Only the sides: the 14px above and -12px below are the extension's and the
  // bottom edge did not move.
  assert.doesNotMatch(bar[1], /margin-(top|bottom)|margin:\s/, 'vertical margins stay as popup.css set them');
});

// ---------------------------------------------------------------------------
// The bell's red dot, and the pill a request row carries.
// ---------------------------------------------------------------------------
await test('the bell marks unread notices only, never a waiting request', async () => {
  // Unread is the one thing the dot means. A request this account sent is
  // waiting on someone else, not something to read, so it must not paint the
  // bell red on its own.
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  const bell = w.document.querySelector('.notices-button');
  const dot = () => w.document.querySelector('.notices-dot');

  let notices = [{ id: 1, kind: 'access.revoked', actorName: 'Shy Heron', createdAt: 10, seen: true }];
  const requests = {
    incoming: [],
    outgoing: [{ id: 7, status: 'pending', profileId: 'brave-lynx-7777', displayName: 'Brave Lynx', createdAt: 20 }],
  };
  w.HTAccount.listNotices = async () => ({ ok: true, data: { notices } });
  w.HTAccount.listRequests = async () => ({ ok: true, data: requests });

  bell.click();
  await wait(60);
  assert.equal(dot().hidden, true, 'a read notice plus a waiting ask leaves the dot off');
  assert.match(w.document.querySelector('.notices-card').textContent, /Pending/,
    'the sent request is still listed, it just is not something to read');

  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
  notices = [{ id: 2, kind: 'request.received', actorName: 'Calm Otter', createdAt: 30, seen: false }];
  bell.click();
  await wait(60);
  assert.equal(dot().hidden, false, 'one unread notice turns the dot on');

  w.HTAccount.markNoticesSeen = async () => {
    notices.forEach((notice) => { notice.seen = true; });
    return { ok: true };
  };
  w.document.querySelector('.notices-card__footer button').click();
  await wait(30);
  assert.equal(dot().hidden, true, 'reading the list turns it off again');
});

await test('a request row stops saying Pending and says Granted once access exists', async () => {
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  const bell = w.document.querySelector('.notices-button');
  const panel = () => w.document.querySelector('.notices-card');

  const notices = [{
    id: 3, kind: 'request.received', actorName: 'Calm Otter',
    payload: { profileId: 'calm-otter-4321' }, actorProfileId: 'calm-otter-4321',
    createdAt: 30, seen: true,
  }];
  let status = 'pending';
  w.HTAccount.listNotices = async () => ({ ok: true, data: { notices } });
  w.HTAccount.listRequests = async () => ({
    ok: true,
    data: {
      incoming: [{ id: 9, status, profileId: 'calm-otter-4321', displayName: 'Calm Otter', createdAt: 30 }],
      outgoing: [],
    },
  });

  bell.click();
  await wait(60);
  assert.match(panel().textContent, /Pending/, 'an unanswered ask reads Pending');

  // The owner accepts. The notice is the same row; the request behind it moved on.
  status = 'accepted';
  w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
  bell.click();
  await wait(60);
  assert.doesNotMatch(panel().textContent, /Pending/, 'the answered row drops Pending');
  assert.match(panel().textContent, /Granted/, 'and says Granted');
});

await test('a pending request with no notice is still answerable', async () => {
  // Clearing a request notice used to leave the request pending with nothing
  // to accept or decline. The request itself now produces a row, so the ask
  // cannot be orphaned by a missing or cleared notice.
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  w.HTAccount.listNotices = async () => ({ ok: true, data: { notices: [] } });
  w.HTAccount.listRequests = async () => ({
    ok: true,
    data: {
      incoming: [{ id: 21, status: 'pending', profileId: 'calm-otter-4321', displayName: 'Calm Otter', createdAt: 30 }],
      outgoing: [],
    },
  });
  w.HTAccount.listGrants = async () => ({ ok: true, data: { viewers: [], viewing: [] } });

  w.document.querySelector('.notices-button').click();
  await wait(60);
  const panel = w.document.querySelector('.notices-card');
  assert.match(panel.textContent, /Calm Otter/, 'the waiting ask still names who asked');
  assert.match(panel.textContent, /asked for your schedule/i, 'and still reads as an ask');

  const row = panel.querySelector('.notices-card__row[role="button"]');
  assert.ok(row, 'the ask has a row to open');
  row.click();
  await wait(30);
  const buttons = [...panel.querySelectorAll('.notices-card__actions button')]
    .map((button) => button.textContent);
  assert.ok(buttons.includes('Accept'), 'Accept is offered');
  assert.ok(buttons.includes('Decline'), 'and Decline');
  assert.equal(buttons.includes('Clear'), false,
    'Clear waits until the ask is decided, so it cannot orphan the request');
});

await test('a sent request can be withdrawn from the bell', async () => {
  // The sender's only row for an ask is the "You asked" line. It needs the
  // same way out as the Notices tab: open it, stop asking, row gone.
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  const requests = {
    incoming: [],
    outgoing: [{ id: 31, status: 'pending', profileId: 'calm-otter-4321', displayName: 'Calm Otter', createdAt: 30 }],
  };
  let cancelled = null;
  w.HTAccount.listNotices = async () => ({ ok: true, data: { notices: [] } });
  w.HTAccount.listRequests = async () => ({ ok: true, data: requests });
  w.HTAccount.listGrants = async () => ({ ok: true, data: { viewers: [], viewing: [] } });
  w.HTAccount.cancelRequest = async (id) => {
    cancelled = id;
    requests.outgoing[0].status = 'cancelled';
    return { ok: true, data: { status: 'cancelled' } };
  };

  w.document.querySelector('.notices-button').click();
  await wait(60);
  const panel = () => w.document.querySelector('.notices-card');
  let row = panel().querySelector('.notices-card__row--asked');
  assert.ok(row, 'the sent ask has a row');
  assert.match(panel().textContent, /You asked Calm Otter/);
  assert.match(panel().textContent, /Pending/);

  row.click();
  await wait(30);
  row = panel().querySelector('.notices-card__row--asked');
  assert.equal(row.getAttribute('aria-expanded'), 'true', 'the row opens');
  const stop = [...panel().querySelectorAll('.notices-card__actions button')]
    .find((button) => button.textContent === 'Stop asking');
  assert.ok(stop, 'Stop asking is offered below the request');
  stop.click();
  await wait(60);

  assert.equal(cancelled, 31, 'the request is withdrawn by id');
  assert.equal(panel().querySelector('.notices-card__row--asked'), null, 'the pending row is gone');
  assert.doesNotMatch(panel().textContent, /Pending/, 'nothing still claims to be waiting');
});

await test('only a friend-request row carries a state pill', async () => {
  // The pill reports the ask behind the row. An access notice names the same
  // person but is not an ask, so a request in flight must not paint it.
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  const N = w.HTNotices;
  const requests = {
    incoming: [{ id: 9, status: 'pending', profileId: 'calm-otter-4321', displayName: 'Calm Otter', createdAt: 30 }],
    outgoing: [],
  };
  const base = { actorName: 'Calm Otter', actorProfileId: 'calm-otter-4321', createdAt: 30, seen: true };

  ['access.restore', 'access.granted', 'access.revoked'].forEach((kind) => {
    assert.equal(N.status({ ...base, kind }, requests), null, kind + ' carries no pill');
  });

  // The rows that are the ask still report its state.
  assert.equal(N.status({ ...base, kind: 'request.received' }, requests).text, 'Pending');
  requests.incoming[0].status = 'accepted';
  assert.equal(N.status({ ...base, kind: 'request.received' }, requests).text, 'Granted');
  requests.incoming[0].status = 'declined';
  assert.equal(N.status({ ...base, kind: 'request.received' }, requests).text, 'Declined');
  requests.incoming[0].status = 'cancelled';
  assert.equal(N.status({ ...base, kind: 'request.received' }, requests).text, 'Withdrawn',
    'a withdrawn ask is no longer waiting');
  assert.equal(N.pending(requests).length, 0, 'and is not counted as pending');

  // A live grant is the answer even when the request row was never updated --
  // an auto-grant switched on after the ask, or a decision made elsewhere.
  const grants = {
    viewers: [{ profileId: 'calm-otter-4321' }],
    viewing: [{ profileId: 'brave-lynx-7777' }],
  };
  const waiting = {
    incoming: [{ id: 9, status: 'pending', profileId: 'calm-otter-4321' }],
    outgoing: [{ id: 11, status: 'pending', profileId: 'brave-lynx-7777' }],
  };
  assert.equal(N.status({ ...base, kind: 'request.received' }, waiting, grants).text, 'Granted',
    'a grant on my side answers an incoming ask');
  assert.equal(N.askedStatus(waiting.outgoing[0], grants).text, 'Granted',
    'a schedule I can see answers my own ask');
  assert.equal(N.pending(waiting, grants).length, 0, 'neither is still waiting');

  // And in the panel the restore offer keeps its sentence, with no chip.
  w.HTAccount.listNotices = async () => ({
    ok: true,
    data: { notices: [{ ...base, id: 4, kind: 'access.restore', payload: { profileId: 'calm-otter-4321' } }] },
  });
  w.HTAccount.listRequests = async () => ({ ok: true, data: requests });
  w.document.querySelector('.notices-button').click();
  await wait(60);
  const panel = w.document.querySelector('.notices-card');
  assert.match(panel.textContent, /Restore it\?/, 'the restore offer still reads');
  assert.doesNotMatch(panel.textContent, /Pending|Granted|Declined/, 'with no pill of any kind');
});

await test('an ask whose access already exists reads Granted, not Pending', async () => {
  // The request row keeps saying pending when access arrives another way: an
  // auto-grant switched on later, or a decision made in another tab. The grant
  // is the answer, so the row must report it.
  const page = mountPage({});
  await page.settle();
  const w = page.window;
  w.HTAccount.listNotices = async () => ({ ok: true, data: { notices: [] } });
  w.HTAccount.listRequests = async () => ({
    ok: true,
    data: {
      incoming: [],
      outgoing: [{ id: 11, status: 'pending', profileId: 'brave-lynx-7777', displayName: 'Brave Lynx', createdAt: 20 }],
    },
  });
  w.HTAccount.listGrants = async () => ({
    ok: true,
    data: { viewers: [], viewing: [{ id: 1, profileId: 'brave-lynx-7777', displayName: 'Brave Lynx' }] },
  });

  w.document.querySelector('.notices-button').click();
  await wait(60);
  const panel = w.document.querySelector('.notices-card').textContent;
  assert.match(panel, /Granted/, 'a schedule this account can see reads Granted');
  assert.doesNotMatch(panel, /Pending/, 'and stops saying Pending');
});

// ---------------------------------------------------------------------------
// A day split by grade: ask which grade, then draw only that grade's day.
// ---------------------------------------------------------------------------
// Upstream's popup asks for a grade when the day's blocks carry "grades" and
// none is saved. Without that, every variant is drawn at once -- on Capstone
// Day that is three 8:30 chapels and four lunches.
function mountCardOnly() {
  const d = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://amos-donn.github.io/hilltoppers-schedule/index.html',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  });
  const w = d.window;
  for (const f of ['notices-core.js', 'schedule-core.js', 'account.js', 'schedule-card.js']) {
    const s = w.document.createElement('script');
    s.textContent = readFileSync(repoPath(f), 'utf8');
    w.document.head.appendChild(s);
  }
  return w;
}

// The shape of 2026-12-04: every block belongs to a grade.
const capstoneDay = (w) => ({
  dateKey: w.HT.todayKey(),
  dayType: 'Green Day',
  details: 'Capstone Day',
  blocks: [
    { id: 'cap-1', name: 'Chapel in Fuller Hall', start: '08:30', end: '08:45', grades: [11, 12] },
    { id: 'cap-2', name: 'Chapel in the South Church', start: '08:30', end: '08:45', grades: [9] },
    { id: 'cap-3', name: 'Chapel in Alumni Gym', start: '08:30', end: '08:45', grades: [10] },
    { id: 'cap-4', name: 'Junior Programming', start: '11:30', end: '12:50', grades: [11] },
    { id: 'cap-5', name: 'Senior Session', start: '10:50', end: '12:10', grades: [12] },
  ],
});

function mountGradeCard(w, { graduationYear = null, chosen = [] } = {}) {
  const prefs = { lunchPeriod: 1, timeFormat: '12h' };
  if (graduationYear != null) prefs.graduationYear = graduationYear;
  w.localStorage.setItem('schedulePreferences', JSON.stringify(prefs));
  const self = w.HT.normalizeFriend({
    email: 'sam@x.org',
    name: 'Sam',
    grade: graduationYear != null ? w.HT.gradeFromGraduationYear(graduationYear) : null,
    lunchWave: 1,
    timeFormat: '12h',
    blockPrefs: w.HT.createEmptyPreferences(),
  });
  return w.ScheduleCard.mount(w.document.getElementById('root'), {
    self,
    loading: false,
    schedule: capstoneDay(w),
    onGradeChosen: (grade) => chosen.push(grade),
  });
}

await test('a grade-split day asks for the grade instead of drawing every variant', async () => {
  const w = mountCardOnly();
  try {
    const chosen = [];
    mountGradeCard(w, { chosen });
    const options = [...w.document.querySelectorAll('.grade-prompt-option')];
    assert.equal(options.length, 4, 'one answer per grade');
    assert.deepEqual(options.map((o) => o.textContent), ['Freshman', 'Sophomore', 'Junior', 'Senior']);
    assert.match(w.document.getElementById('root').textContent, /Which grade are you in\?/);
    assert.doesNotMatch(w.document.getElementById('root').textContent, /Fuller Hall|South Church|Alumni Gym/,
      'no grade variant is drawn before the answer');

    options[1].click();
    assert.deepEqual(chosen, [10], 'the account is told the answer too');
    const saved = JSON.parse(w.localStorage.getItem('schedulePreferences'));
    assert.equal(saved.graduationYear, w.HT.graduationYearFromGrade(10),
      'the grade is saved where the settings page reads it');
    assert.equal(w.document.querySelector('.grade-prompt'), null, 'the question is answered');
    const text = w.document.getElementById('root').textContent;
    assert.match(text, /Alumni Gym/, "only the sophomore's chapel is drawn");
    assert.doesNotMatch(text, /Fuller Hall|South Church|Junior Programming|Senior Session/,
      "and none of another grade's blocks");
  } finally {
    w.close();
  }
});

await test('a saved grade draws the grade-split day without asking', async () => {
  const w = mountCardOnly();
  try {
    mountGradeCard(w, { graduationYear: w.HT.graduationYearFromGrade(11) });
    assert.equal(w.document.querySelector('.grade-prompt'), null, 'nothing to ask');
    const text = w.document.getElementById('root').textContent;
    assert.match(text, /Fuller Hall/, "the junior's chapel is drawn");
    assert.match(text, /Junior Programming/, 'and their own programming block');
    assert.doesNotMatch(text, /Alumni Gym|South Church|Senior Session/, "no other grade's blocks");
  } finally {
    w.close();
  }
});

await test('a day with no grade split never asks, even with no grade saved', async () => {
  const w = mountCardOnly();
  try {
    const self = w.HT.normalizeFriend({
      email: 'sam@x.org', name: 'Sam', grade: null, lunchWave: 1, timeFormat: '12h',
      blockPrefs: w.HT.createEmptyPreferences(),
    });
    w.ScheduleCard.mount(w.document.getElementById('root'), {
      self,
      loading: false,
      schedule: {
        dateKey: w.HT.todayKey(), dayType: 'Green Day', details: null,
        blocks: [{ id: 'b1', name: 'A Block', start: '08:25', end: '09:30' }],
      },
    });
    assert.equal(w.document.querySelector('.grade-prompt'), null, 'a normal day needs no grade');
    assert.match(w.document.getElementById('root').textContent, /A Block/);
    assert.equal(w.HT.hasGradeSpecificBlocks([{ grades: [9] }]), true, 'and the helper agrees');
  } finally {
    w.close();
  }
});

// ---------------------------------------------------------------------------
// The UI pass of 11 Dec 2026: the card's header row and its notices popover.
// ---------------------------------------------------------------------------

await test('the header buttons sit in the card header, not on top of the name', async () => {
  // The bell and the gear used to be absolutely positioned on the card's
  // corner, over the name line, at every width. They are flex siblings of the
  // name inside the card's padding now, so nothing can overlap it.
  const w = mountCardOnly();
  try {
    const H = w.HT;
    const friend = H.normalizeFriend({ email: 'erin@example.com', name: 'Erin', grade: 11 });
    const root = w.document.getElementById('root');
    const now = H.parseBlockTime('08:30', H.parseDateKey(H.todayKey()));
    w.ScheduleCard.mount(root, {
      now,
      schedule: {
        dateKey: H.todayKey(), dayType: null, details: null,
        blocks: [{ id: 'b1', name: 'A Block', start: '08:00', end: '09:00' }],
      },
      friends: [friend],
      selectedFriend: friend.email,
    });

    const head = root.querySelector('.status-heading-row');
    assert.ok(head, 'the card has one header row');
    const actions = head.querySelector('.card-actions');
    assert.ok(actions, 'the header row holds the two controls');
    assert.match(head.querySelector('.friend-heading').textContent, /Erin/,
      'and the name line');
    assert.equal(head.firstElementChild.classList.contains('friend-heading'), true,
      'the name comes first, so the controls cannot sit on top of it');
    assert.equal(actions.contains(root.querySelector('.notices-button')), true,
      'the bell is in the header row');
    assert.equal(actions.contains(root.querySelector('.settings-button')), true,
      'and so is the gear');

    // Nothing is absolutely placed over the card any more (this is the check
    // that fails on the old header).
    assert.equal(root.querySelector('.primary-card > .notices-wrapper'), null,
      'the bell is not an overlay on the card');
    assert.equal(root.querySelector('.primary-card > .settings-button-wrapper'), null,
      'nor is the gear');
    const css = readFileSync(repoPath('popup.css'), 'utf8');
    assert.doesNotMatch(css, /\.primary-card\s*>\s*\.notices-wrapper\s*\{[^}]*position:\s*absolute/,
      'and the stylesheet no longer positions it absolutely');
    assert.doesNotMatch(css, /\.primary-card\s*>\s*\.settings-button-wrapper\s*\{[^}]*position:\s*absolute/,
      'nor the gear');
    assert.doesNotMatch(css, /\.primary-card \.status-heading-row\s*\{[^}]*padding-right:\s*62px/,
      'the name line needs no corner reserved for the icons');

    // They stay 32px icons, but the tap box is 44px: these are the only way
    // into Notices and Settings on a phone.
    const button = css.match(/\.settings-button\s*\{([^}]*)\}/)[1];
    assert.match(button, /width:\s*44px/, 'the tap box is 44px wide');
    assert.match(button, /height:\s*44px/, 'and 44px tall');
    const close = css.match(/\.notices-card__close\s*\{([^}]*)\}/)[1];
    assert.match(close, /width:\s*44px/, 'the notices close button is a full tap target too');
  } finally {
    w.close();
  }
});

await test('the notices popover names itself, closes, and sizes to its content', async () => {
  const w = mountCardOnly();
  try {
    const root = w.document.getElementById('root');
    const H = w.HT;
    w.ScheduleCard.mount(root, {
      loading: false,
      schedule: {
        dateKey: H.todayKey(), dayType: null, details: null,
        blocks: [{ id: 'b1', name: 'A Block', start: '08:00', end: '09:00' }],
      },
      now: H.parseBlockTime('08:30', H.parseDateKey(H.todayKey())),
      friends: [H.normalizeFriend({ email: 'erin@example.com', name: 'Erin', grade: 11 })],
      selectedFriend: 'erin@example.com',
    });
    const panel = root.querySelector('.notices-card');
    assert.ok(panel, 'the bell has a panel');
    assert.ok(panel.querySelector('.notices-card__title'), 'the panel has a title row');
    assert.match(panel.querySelector('.notices-card__title').textContent, /Notices/);
    const close = panel.querySelector('.notices-card__close');
    assert.ok(close, 'and a close control');
    assert.match(close.getAttribute('aria-label'), /Close/);

    const bell = root.querySelector('.notices-button');
    bell.click();
    assert.equal(panel.hidden, false, 'the bell opens it');
    close.click();
    assert.equal(panel.hidden, true, 'the close button puts it away');
    assert.equal(w.document.activeElement, bell, 'and focus returns to the bell');

    // Its height follows the contents, with a scroll instead of a fixed box.
    const css = readFileSync(repoPath('popup.css'), 'utf8');
    const block = css.match(/\.notices-card\s*\{([^}]*)\}/)[1];
    assert.match(block, /height:\s*auto/, 'height follows the content');
    assert.match(block, /max-height:/, 'with a sensible ceiling');
    assert.match(block, /overflow-y:\s*auto/, 'and a scroll past it');
  } finally {
    w.close();
  }
});

await test('signed out, the sign-in prompt stands where the friends list would be', async () => {
  setCookieJar('');
  const page = mountPage({ frame: false, seed: { friends: [seeded], selectedFriend: seeded.email } });
  await page.settle();
  page.pokeRefresh();
  await page.settle();

  const doc = page.window.document;
  const prompt = doc.querySelector('.friends-list .signin-prompt');
  assert.ok(prompt, 'the prompt is in the friends section');
  assert.match(prompt.textContent, /Sign in with Hilltoppers/, 'with a real button on it');
  assert.match(prompt.textContent, /friends\u2019 schedules/, 'and one line about what an account gives you');
  // The schedule itself is not blocked: the day card is still there.
  assert.ok(doc.querySelector('.primary-card'), 'the schedule card still renders above it');
  assert.equal(page.errors.length, 0, page.errors.join(' | '));
});

console.log(results.join('\n'));
console.log(`\n${passed} passed, ${results.length - passed} failed`);
process.exit(results.length - passed ? 1 : 0);
