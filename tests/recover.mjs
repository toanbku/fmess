// Runs fMess's recovery (19-recover.js: reloading after sleep, when a
// connection stays down, and on Messenger's error screen) against a fake
// clock, fake WebSockets and a fake Facebook. `node tests/recover.mjs`
// The live version, against the real page: tests/app/live-check.sh.
import { readFileSync } from 'node:fs';

const part = readFileSync(new URL('../src-tauri/src/inject/19-recover.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function world({ online = true, stored = null } = {}) {
  const w = { now: 1_000_000_000, timers: [], reloads: 0, online, notes: [], typing: '', rows: [], loadedAt: 1_000_000_000 - 10 * 60_000, path: '/messages/', chat: null };
  const later = (fn, ms, every) => {
    const timer = { at: w.now + ms, fn, every };
    w.timers.push(timer);
    return timer;
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  w.advance = async (ms) => {
    const end = w.now + ms;
    for (;;) {
      await settle();
      w.timers.sort((a, b) => a.at - b.at);
      const next = w.timers[0];
      if (!next || next.at > end) break;
      w.now = next.at;
      if (next.every) next.at += next.every;
      else w.timers.shift();
      await next.fn();
    }
    w.now = end;
    await settle();
  };
  // Sleep: no timer runs, then the clock is later.
  w.sleep = (ms) => {
    w.now += ms;
    for (const timer of w.timers) timer.at += ms;
  };
  class FakeSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
    }
    open() {
      this.dispatchEvent(new Event('open'));
    }
    close() {
      this.dispatchEvent(new Event('close'));
    }
  }
  // In use, unless a test says otherwise.
  w.focused = true;
  w.kept = new Map();
  const storage = new Map(stored ? [['fmess.recovered', JSON.stringify(stored(w.now))]] : []);
  const window = Object.assign(new EventTarget(), { WebSocket: FakeSocket, __fmessDebug: true, __fmessErrors: w.notes, opener: null });
  w.window = window;
  // fMess's native side: starting again, at most every 30 minutes.
  w.restarts = 0;
  w.restartAllowed = true;
  // The screen: off in a Mac's dark wake.
  w.screen = true;
  // What the page last said about its encrypted chats, for Ctrl+R.
  w.stuck = null;
  const invoke = async (command, args) => {
    if (command === 'screen_on') return w.screen;
    if (command === 'chats_stuck') return void (w.stuck = args.stuck);
    if (command !== 'restart_for_stuck_chats' || !w.restartAllowed) return false;
    w.restarts += 1;
    return true;
  };
  const box = { isContentEditable: true, get textContent() { return w.typing; } };
  const env = {
    window,
    Date: { now: () => w.now },
    setTimeout: (fn, ms) => later(fn, ms),
    clearTimeout: (timer) => (w.timers = w.timers.filter((t) => t !== timer)),
    setInterval: (fn, ms) => later(fn, ms, ms),
    fetch: async () => {
      if (!w.online) throw new Error('offline');
      return { ok: true };
    },
    sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    localStorage: { getItem: (k) => w.kept.get(k) ?? null, setItem: (k, v) => w.kept.set(k, String(v)), removeItem: (k) => w.kept.delete(k) },
    location: { reload: () => (w.reloads += 1), get pathname() { return w.path; } },
    document: {
      hasFocus: () => w.focused,
      get activeElement() { return w.typing ? box : null; },
      // The chat list's encrypted chats: rows of text.
      querySelectorAll: () => w.rows.map((innerText) => ({ innerText, getBoundingClientRect: () => ({ width: 300 }) })),
      // The open chat: spinning (loading-state), or with messages.
      querySelector: (selector) =>
        (selector.includes('loading-state') && w.chat === 'spinning') || (selector.includes('data-message-id') && w.chat === 'messages') ? {} : null,
    },
    navigator: { onLine: true },
    // The page loaded a while ago, unless a test says otherwise.
    performance: { now: () => w.now - w.loadedAt },
    AbortController,
    invoke,
  };
  const run = new Function(...Object.keys(env), `${part}\nreturn { recover };`);
  w.page = run(...Object.values(env));
  w.socket = (kind) => new window.WebSocket(`wss://gateway.facebook.com/ws/${kind}?x=1`);
  return w;
}

const results = [];
const check = (name, ok, detail) => results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(detail)}`}`);
const MIN = 60_000;

{
  const w = world();
  w.sleep(6 * MIN);
  await w.advance(30_000);
  const soon = w.reloads;
  await w.advance(15_000);
  check('a 6-minute sleep reloads, once awake 20 s', soon === 0 && w.reloads === 1, { soon, notes: w.notes });
}
{
  const w = world();
  w.sleep(2 * MIN);
  await w.advance(60_000);
  check("a 2-minute sleep doesn't", w.reloads === 0, w.notes);
}
{
  const w = world();
  w.typing = 'hello';
  w.sleep(6 * MIN);
  await w.advance(30_000);
  const whileTyping = w.reloads;
  w.typing = '';
  await w.advance(10_000);
  check('after sleep, no reload while typing; once sent, it reloads', whileTyping === 0 && w.reloads === 1, { whileTyping, reloads: w.reloads });
}
{
  const w = world({ online: false });
  w.sleep(6 * MIN);
  await w.advance(60_000);
  const offline = w.reloads;
  w.online = true;
  await w.advance(5_000);
  check('after sleep while offline, it reloads once Facebook answers', offline === 0 && w.reloads === 1, { offline, reloads: w.reloads });
}
{
  const w = world();
  const socket = w.socket('lightspeed');
  socket.open();
  await w.advance(MIN);
  socket.close();
  await w.advance(20_000);
  const early = w.reloads;
  await w.advance(90_000);
  check('a socket that worked and stays down gets a reload (not at once)', early === 0 && w.reloads === 1, { early, reloads: w.reloads, notes: w.notes });
}
{
  const w = world();
  const socket = w.socket('lightspeed');
  socket.open();
  await w.advance(MIN);
  socket.close();
  await w.advance(15_000);
  w.socket('lightspeed').open();
  await w.advance(2 * MIN);
  check('Messenger reconnecting by itself: no reload', w.reloads === 0, w.notes);
}
{
  const w = world();
  w.socket('rpsignaling');
  await w.advance(3 * MIN);
  check("a socket that never worked (blocked): no reload", w.reloads === 0, w.notes);
}
{
  const w = world({ online: false });
  const socket = w.socket('lightspeed');
  socket.open();
  socket.close();
  await w.advance(5 * MIN);
  const offline = w.reloads;
  w.online = true;
  await w.advance(20_000);
  const justBack = w.reloads;
  await w.advance(70_000);
  check('offline: no reload; back: a grace for Messenger, then a reload', offline === 0 && justBack === 0 && w.reloads === 1, { offline, justBack, reloads: w.reloads });
}
{
  const w = world({ stored: (now) => ({ at: now, reason: 'slept 400 s' }) });
  const socket = w.socket('lightspeed');
  socket.open();
  socket.close();
  await w.advance(90_000);
  const soon = w.reloads;
  await w.advance(60_000);
  check('a connection down right after a reload: not again until two minutes have passed', soon === 0 && w.reloads === 1, { soon, reloads: w.reloads, notes: w.notes });
}
{
  const w = world();
  w.page.recover('chats error');
  await w.advance(25_000);
  check("Messenger's error screen: it reloads", w.reloads === 1, w.notes);
}
{
  const w = world({ stored: (now) => ({ at: now - 5 * MIN, reason: 'chats error' }) });
  w.page.recover('chats error');
  await w.advance(MIN);
  check("the error screen again within 10 minutes: it stays", w.reloads === 0 && w.notes.some((n) => n.startsWith('recover: not again so soon: chats error')), w.notes);
}
{
  const w = world({ stored: (now) => ({ at: now - 5 * MIN, reason: 'slept 400 s' }) });
  w.page.recover('chats error');
  await w.advance(25_000);
  check('the error screen after a reload for something else: it reloads', w.reloads === 1, w.notes);
}
{
  // A dark wake: a Mac with its lid shut wakes for a few seconds, then
  // sleeps again (0.1.36 reloaded there, and the reload was cut short).
  const w = world();
  w.sleep(6 * MIN);
  await w.advance(4_000);
  w.sleep(15 * MIN);
  await w.advance(4_000);
  w.sleep(20 * MIN);
  await w.advance(10_000);
  const dark = w.reloads;
  await w.advance(30_000);
  check('dark wakes between sleeps: no reload in them; once awake 20 s, one', dark === 0 && w.reloads === 1, { dark, reloads: w.reloads, notes: w.notes });
}
{
  // The night of 2026-12-26: dark wakes of 30 to 60 s, the screen off.
  const w = world();
  w.screen = false;
  for (const awake of [31, 31, 61, 32, 31, 33, 31, 31, 61]) {
    w.sleep(15 * MIN);
    await w.advance(awake * 1000);
  }
  const dark = w.reloads;
  w.sleep(6 * MIN);
  w.screen = true;
  await w.advance(45_000);
  check('dark wakes of 30 to 60 s: no reload; lid opened: one', dark === 0 && w.reloads === 1, { dark, reloads: w.reloads, notes: w.notes });
}
{
  // Up with its screen off: messages still come back.
  const w = world();
  w.screen = false;
  w.sleep(6 * MIN);
  await w.advance(4 * MIN);
  const early = w.reloads;
  await w.advance(90_000);
  check('screen off but awake 5 minutes: it reloads', early === 0 && w.reloads === 1, { early, reloads: w.reloads, notes: w.notes });
}
{
  const w = world();
  w.rows = ['Ann', 'Bob', 'Cy', 'Dee'];
  await w.advance(80_000);
  const early = w.restarts;
  await w.advance(60_000);
  check('encrypted chats stuck (no last message) for 90 s: fMess starts again', early === 0 && w.reloads === 0 && w.restarts === 1, { early, reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  const w = world();
  w.rows = ['Ann\nhi · 2m', 'Bob', 'Cy\nok · 1h', 'Dee'];
  await w.advance(5 * MIN);
  check('some encrypted chats loaded: nothing', w.reloads === 0 && w.restarts === 0 && w.stuck === false, w.notes);
}
{
  const w = world({ stored: (now) => ({ at: now - 3 * MIN, reason: 'encrypted chats stuck' }) });
  w.rows = ['Ann', 'Bob', 'Cy', 'Dee'];
  await w.advance(5 * MIN);
  check('still stuck right after reloading for it: no reload loop', w.reloads === 0, w.notes);
}
{
  // Messenger's error screen right after the page loaded: not before 30 s.
  const w = world();
  w.loadedAt = w.now;
  w.page.recover('chats error');
  await w.advance(25_000);
  const early = w.reloads;
  await w.advance(10_000);
  check('no reload in the page\'s first 30 s', early === 0 && w.reloads === 1, { early, reloads: w.reloads });
}
{
  // Messenger says its worker hangs: twice in two minutes.
  const w = world();
  const hang = () => {
    const event = new Event('unhandledrejection');
    event.reason = new Error('Bridge route searchFTSReportTabAlive timed out, WorkerHealthStatus: shared_exists_and_connected');
    w.window.dispatchEvent(event);
  };
  hang();
  await w.advance(30_000);
  const once = w.reloads;
  hang();
  await w.advance(30_000);
  check("Messenger's worker hangs twice: a reload", once === 0 && w.reloads === 1 && w.restarts === 0, { once, reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  // Stuck again within 10 minutes of reloading for it: fMess starts again.
  const w = world({ stored: (now) => ({ at: now - 3 * MIN, reason: 'encrypted chats stuck' }) });
  w.rows = ['Ann', 'Bob', 'Cy'];
  w.page.recover('encrypted chats stuck');
  await w.advance(30_000);
  check('stuck again right after a reload for it: fMess starts again', w.reloads === 0 && w.restarts === 1, { reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  // The native side says no (it started again under 30 minutes ago).
  const w = world({ stored: (now) => ({ at: now - 3 * MIN, reason: 'encrypted chats stuck' }) });
  w.restartAllowed = false;
  w.rows = ['Ann', 'Bob', 'Cy'];
  w.page.recover('encrypted chats stuck');
  await w.advance(60_000);
  check('…but not again within 30 minutes, and no reload loop', w.reloads === 0 && w.restarts === 0 && w.notes.some((n) => n.includes('not again so soon')), { reloads: w.reloads, notes: w.notes });
}
{
  // The open encrypted chat spins with no message of its own.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  await w.advance(50_000);
  const early = w.restarts;
  await w.advance(60_000);
  check('an open encrypted chat spinning 60 s: fMess starts again', early === 0 && w.reloads === 0 && w.restarts === 1, { early, reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  // Not while a message is being typed.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  w.typing = 'hello';
  await w.advance(4 * MIN);
  const whileTyping = w.restarts;
  w.typing = '';
  await w.advance(10_000);
  check('…but not while typing', whileTyping === 0 && w.restarts === 1, { whileTyping, restarts: w.restarts, notes: w.notes });
}
{
  // It loads while fMess is about to start again (a slow network).
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  await w.advance(80_000);
  w.chat = 'messages';
  await w.advance(5 * MIN);
  check('…nor once it has loaded', w.restarts === 0 && w.reloads === 0, { restarts: w.restarts, reloads: w.reloads, notes: w.notes });
}
{
  // Starting again would take the keyboard from the app in use.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  w.focused = false;
  await w.advance(10 * MIN);
  const behind = w.restarts;
  w.focused = true;
  await w.advance(45_000);
  check('…nor behind another app; back in it, yes', behind === 0 && w.reloads === 0 && w.restarts === 1, { behind, restarts: w.restarts, notes: w.notes });
}
{
  // A chat Messenger can never load: once, not every 30 minutes.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  w.kept.set('fmess.restartedForChats', String(w.now - MIN));
  await w.advance(3 * 60 * MIN);
  const again = w.restarts + w.reloads;
  w.chat = 'messages';
  await w.advance(MIN);
  w.chat = 'spinning';
  await w.advance(2 * MIN);
  check('…nor again until a chat has loaded', again === 0 && w.restarts === 1, { again, restarts: w.restarts, notes: w.notes });
}
{
  // The list loads while a reload waits: Ctrl+R is a reload again.
  const w = world();
  w.typing = 'hello';
  w.rows = ['Ann', 'Bob', 'Cy'];
  await w.advance(2 * MIN);
  const stuck = w.stuck;
  w.rows = ['Ann\nhi · 2m', 'Bob\nok · 1h', 'Cy\nyo · 1h'];
  await w.advance(30_000);
  check('Ctrl+R: the list loaded meanwhile', stuck === true && w.stuck === false, { stuck, after: w.stuck });
}
{
  // It may not start again (it just did, or a call is on): a reload, once.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  w.restartAllowed = false;
  await w.advance(2 * MIN);
  check('…and a reload when it may not start again', w.reloads === 1 && w.restarts === 0, { reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  // For Ctrl+R (menu.rs): said once an open chat has spun 10 s.
  const w = world();
  await w.advance(4_000);
  const first = w.stuck;
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  await w.advance(8_000);
  const opening = w.stuck;
  await w.advance(8_000);
  const stuck = w.stuck;
  w.chat = 'messages';
  await w.advance(4_000);
  check('Ctrl+R starts fMess again only with a chat stuck 10 s', first === false && opening === false && stuck === true && w.stuck === false, { first, opening, stuck, after: w.stuck });
}
{
  // Two minutes asleep with a chat still opening isn't two minutes stuck.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'spinning';
  await w.advance(5_000);
  w.sleep(2 * MIN);
  await w.advance(30_000);
  w.chat = 'messages';
  await w.advance(MIN);
  check("time asleep isn't time stuck", w.reloads === 0 && w.restarts === 0, { reloads: w.reloads, restarts: w.restarts, notes: w.notes });
}
{
  // Older messages loading at the top of a chat that shows its messages.
  const w = world();
  w.path = '/messages/e2ee/t/123/';
  w.chat = 'messages';
  await w.advance(5 * MIN);
  check('a chat with its messages: no reload', w.reloads === 0, w.notes);
}

console.log(results.join('\n'));
if (results.some((line) => line.startsWith('FAIL'))) process.exit(1);
