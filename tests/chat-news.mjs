// Runs what fMess notifies about (14-notifications and 15-chat-news) against a
// fake copy of Messenger's chats, on a clock of its own: each message is told
// once, whoever notices it first, Messenger or fMess, and nothing is told that
// shouldn't be. `node tests/chat-news.mjs`
import { readdirSync, readFileSync } from 'node:fs';

// The page script's parts, as build.rs joins them. Windows checkouts may have
// CRLF line ends.
const parts = new URL('../src-tauri/src/inject/', import.meta.url);
const files = readdirSync(parts).filter((name) => name.endsWith('.js')).sort();
const part = (name) => readFileSync(new URL(files.find((file) => file.includes(name)), parts), 'utf8').replace(/\r\n/g, '\n');
const script = [
  part('05-messenger-prefs').match(/  const moduleFunction = [\s\S]*?\n  const LATE_MS = .*\n/)[0],
  part('14-notifications'),
  part('15-chat-news'),
  `return { startNews, shown, patch: { ${part('03-facebook-modules').match(/\n {4}(MWDesktopNotifications\(exports\) \{[\s\S]*?\n {4}\}),/)[1]} }.MWDesktopNotifications };`,
].join('');

const ME = '1';
const START = 1_800_000_000_000;
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
const compare = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
};

// What outlives a reload: the clock, Messenger's rows, this tab's storage and
// what the page has told. (notify.rs shows each tag once; the page alone
// must do so too, but for a reload in the middle.)
function computer() {
  const c = { now: START, timers: [], notices: [], storage: new Map(), rows: {}, pages: 0 };
  c.pass = async (ms) => {
    await settle();
    for (const end = c.now + ms; ; ) {
      const next = c.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) return void (c.now = end);
      c.timers.splice(c.timers.indexOf(next), 1);
      c.now = next.at;
      next.run();
      await settle();
    }
  };
  c.said = () => c.notices.map((notice) => `${notice.title}: ${notice.body}`);
  return c;
}

const KEYS = {
  messages: ['threadKey', 'timestampMs', 'messageId'],
  threads: ['threadKey'],
  contacts: ['id'],
  participants: ['threadKey', 'contactId'],
  reactions: ['threadKey', 'messageId', 'actorId'],
  attachments: ['threadKey', 'messageId', 'attachmentFbid'],
};

function page(c, { missing = [], messengerFirst = false, opener = null, modules = {} } = {}) {
  const p = { focused: false, hidden: false, muted: false, broken: null, opened: [], refuse: false, slow: 0, slowStart: 0, slowRow: 0, list: [], missing };
  const mine = ++c.pages;
  p.alive = () => mine === c.pages;
  const setTimeout = (run, ms = 0) => void c.timers.push({ at: c.now + ms, run: () => p.alive() && run() });
  const listeners = [];
  const query = (name, rows) => ({
    getKeyRange: (...key) => query(name, () => rows().filter(({ key: k }) => !compare(k.slice(0, key.length), key.map(Number.isNaN)) || key.every((v, i) => String(k[i]) === String(v)))),
    take: (n) => query(name, () => rows().slice(0, n)),
    rows: () => {
      if (p.broken === name) throw new Error(`no ${name}`);
      return rows().map(({ value }) => ({ ...value }));
    },
    subscribe: (run) => {
      const listener = { name, run };
      listeners.push(listener);
      return () => listeners.splice(listeners.indexOf(listener), 1);
    },
  });
  const table = (name, fields = KEYS[name]) => ({
    name,
    ascending: () =>
      query(name, () => (c.rows[name] ?? []).map((value) => ({ key: fields.map((field) => value[field]), value })).sort((a, b) => compare(a.key, b.key))),
    index: (field) => table(name, [field]),
  });
  const tables = Object.fromEntries(Object.keys(KEYS).map((name) => [name, table(name)]));
  const reversed = (q) => ({ ...q, getKeyRange: (...key) => reversed(q.getKeyRange(...key)), take: (n) => ({ rows: () => q.rows().reverse().slice(0, n) }) });
  const storage = { getItem: (key) => c.storage.get(key) ?? null, setItem: (key, value) => void c.storage.set(key, value) };

  const loaded = {
    ReQL: {
      fromTableAscending: (t) => t.ascending(),
      fromTableDescending: (t) => reversed(t.ascending()),
      firstAsync: async (q) => {
        if (p.slowRow) await new Promise((resolve) => setTimeout(resolve, p.slowRow));
        return q.rows()[0];
      },
      toArrayAsync: async (q) => {
        if (p.slowStart) await new Promise((resolve) => setTimeout(resolve, p.slowStart));
        return q.rows();
      },
    },
    LSDatabaseSingleton: { LSDatabaseSingleton: Promise.resolve({ tables }) },
    MWPIsThreadUnread: { isThreadUnreadForViewer: (chat) => chat.lastActivityTimestampMs > chat.lastReadWatermarkTimestampMs },
    LSMessagingThreadTypeUtil: { isGroup: (type) => type === 2, isArmadilloSecure: (type) => type === 15 },
    ServerTime: { getMillis: () => c.now },
    ReStoreVaulting: { maybeUnvault: (text) => text?.replace(/^vault:/, '') },
    MWDesktopNotifications: {},
    ...modules,
  };
  const window = {
    opener,
    require: (name) => {
      if (!(name in loaded) || p.missing.includes(name)) throw new Error(`no module ${name}`);
      return loaded[name];
    },
    __TAURI_INTERNALS__: {
      invoke: async (command, args) => {
        if (p.refuse) throw new Error('refused');
        if (command !== 'notify') return;
        c.notices.push(args);
        if (p.slow) await new Promise((resolve) => setTimeout(resolve, p.slow));
      },
    },
  };
  const row = (chat) => ({ getAttribute: () => `/messages/t/${chat.id}/`, click: () => p.opened.push(`row ${chat.id}`), chat });
  const env = {
    window,
    settings: { lang: 'en' },
    navigator: { platform: 'MacIntel' },
    document: {
      hasFocus: () => p.focused,
      get hidden() {
        return p.hidden;
      },
      createTreeWalker: (r) => walker(r.chat),
    },
    NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
    Node: { TEXT_NODE: 3 },
    HTMLImageElement: class {},
    sessionStorage: storage,
    performance: { now: () => c.now - p.since },
    Date: { now: () => c.now },
    setTimeout,
    fetch: async () => ({ ok: false }),
    history: { pushState: (_, __, url) => p.opened.push(url) },
    dispatchEvent: () => {},
    PopStateEvent: Event,
    note: (_, [error]) => p.errors.push(String(error)),
    loadModules: async (names) => void names.forEach(window.require),
    currentUserId: () => ME,
    isMuted: () => p.muted,
    privacy: { hideAvatars: false },
    messengerPrefs: null,
    lastSound: { at: 0, played: null },
    quietSoundsUntil: 0,
    chatLinks: () => p.list.map(row),
  };
  // A chat row's texts: the name, then the last line.
  const walker = (chat) => {
    const nodes = [chat.name, chat.line].map((textContent) => ({
      nodeType: 3,
      textContent,
      parentElement: { getBoundingClientRect: () => ({ width: 50, height: 10 }) },
    }));
    return { nextNode: () => nodes.shift() ?? null };
  };
  p.errors = [];
  p.since = c.now;
  const { startNews, shown, patch } = new Function(...Object.keys(env), script)(...Object.values(env));
  p.start = async () => {
    void startNews();
    await settle();
  };

  p.listening = () => listeners.map(({ name }) => name).sort();
  p.click = (notice) => shown.get(notice.id).fmessFire('click');

  // Messenger's own: a message's words, and what calls it (its notifier).
  p.compose = async (db, message, { gaveUp = false } = {}) => {
    const [chat, contact] = [c.rows.threads, c.rows.contacts].map((rows, i) => rows.find((r) => (i ? r.id === message.senderId : r.threadKey === message.threadKey)));
    if (!chat || !contact || gaveUp) return;
    const notification = new window.Notification(`${contact.name}${chat.threadType === 2 ? ` to ${chat.threadName}` : ''}`, { body: message.text, tag: message.messageId });
    notification.onclick = () => p.opened.push("Messenger's");
  };
  const exports = {
    triggerLocalNotification: (...args) => p.compose(...args),
    getNotificationBody: (message, attachments) => message.text?.replace(/^vault:/, '') || (attachments.length ? 'Sent a photo.' : undefined),
  };
  patch(exports);
  p.messenger = (message) => exports.triggerLocalNotification({ tables }, message, {});

  // Rows come in; whoever listens hears of them. Messenger's notifier hears
  // of a message before or after fMess.
  p.write = (name, value) => {
    const rows = (c.rows[name] ??= []);
    const same = rows.findIndex((r) => KEYS[name].every((field) => r[field] === value[field]));
    const full = { ...rows[same], ...value };
    if (same < 0) rows.push(full);
    else rows[same] = full;
    const tell = () => {
      for (const listener of [...listeners]) if (listener.name === name) listener.run([], { operation: same < 0 ? 'add' : 'put', value: { ...full } });
    };
    const messenger = () => name === 'messages' && same < 0 && p.messengerOn !== false && void p.messenger({ ...full });
    if (messengerFirst) messenger();
    tell();
    if (!messengerFirst) messenger();
  };
  p.chat = (id, chat = {}) => {
    p.write('contacts', { id, name: `Friend ${id}`, blockedByViewerStatus: 0 });
    p.write('participants', { threadKey: id, contactId: id });
    p.write('threads', {
      threadKey: id,
      threadType: 1,
      folderName: 'inbox',
      parentThreadKey: 0,
      muteExpireTimeMs: 0,
      lastActivityTimestampMs: c.now - 60_000,
      lastReadWatermarkTimestampMs: c.now - 60_000,
      snippetSenderContactId: id,
      snippet: 'before',
      ...chat,
    });
  };
  let count = 0;
  p.message = (id, text, { at = c.now, thread = {}, encrypted = false, lands = true, ...more } = {}) => {
    const message = {
      threadKey: id,
      timestampMs: encrypted ? Math.floor(at / 1000) * 1000 : at,
      primarySortKey: at,
      messageId: `mid.${mine}.${id}.${++count}`,
      senderId: id,
      text,
      displayedContentTypes: 1,
      isAdminMessage: false,
      ...more,
    };
    if (lands) p.write('messages', message);
    if (thread) p.write('threads', { threadKey: id, lastActivityTimestampMs: at, snippetSenderContactId: message.senderId, snippet: text, ...thread });
    return message;
  };
  // A reaction, or a missed call: only the chat's row says so.
  p.activity = (id, snippet, more = {}) => p.write('threads', { threadKey: id, lastActivityTimestampMs: c.now, snippetSenderContactId: id, snippet, ...more });
  p.read = (id) => p.write('threads', { threadKey: id, lastReadWatermarkTimestampMs: c.now });
  return p;
}
// A page with fMess listening and two friends' chats, ten minutes in.
async function ready(options) {
  const c = computer();
  const p = page(c, options);
  p.chat(10);
  p.chat(20);
  p.chat(30, { threadType: 2, threadName: 'Group' });
  await p.start();
  await c.pass(600_000);
  return { c, p };
}

const results = [];
const check = (name, got, wanted) => {
  const ok = JSON.stringify(got) === JSON.stringify(wanted);
  results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`}`);
};

for (const messengerFirst of [false, true]) {
  const who = messengerFirst ? 'Messenger notices first' : 'fMess notices first';
  const { c, p } = await ready({ messengerFirst });
  const message = p.message(10, 'hi');
  await c.pass(60_000);
  check(`${who}: told once`, c.said(), ['Friend 10: hi']);
  check(`${who}: with the sender`, [c.notices[0].message.thread, c.notices[0].message.sender, c.notices[0].tag], ['10', 'Friend 10', message.messageId]);
  // Again later: Messenger's notifier late, the row loaded again, the chat moved.
  void p.messenger(message);
  c.rows.messages.length = 0;
  p.write('messages', message);
  p.write('threads', { threadKey: 10, muteExpireTimeMs: 0 });
  await c.pass(60_000);
  check(`${who}: noticed again, not told again`, c.said(), ['Friend 10: hi']);
}
{
  const { c, p } = await ready();
  const at = Math.floor(c.now / 1000) * 1000;
  p.message(10, 'one', { encrypted: true, at: at + 100 });
  p.message(10, 'two', { encrypted: true, at: at + 700 });
  p.message(20, 'three', { encrypted: true, at: at + 400 });
  await c.pass(60_000);
  check('encrypted messages in the same second: each told once', c.said().sort(), ['Friend 10: one', 'Friend 10: two', 'Friend 20: three']);
}
{
  const { c, p } = await ready();
  const at = Math.floor(c.now / 1000) * 1000;
  p.message(10, 'mine', { encrypted: true, at: at + 100, senderId: 1, thread: { lastReadWatermarkTimestampMs: at + 100 } });
  p.message(10, 'answer', { encrypted: true, at: at + 700 });
  await c.pass(60_000);
  check('an encrypted answer in the same second as yours', c.said(), ['Friend 10: answer']);
}
{
  const { c, p } = await ready();
  p.message(30, 'hello all', { senderId: 10 });
  await c.pass(60_000);
  check('a group: in Messenger\'s words, with the group', [c.said(), c.notices[0].message.group.name], [['Friend 10 to Group: hello all'], 'Group']);
}

// What isn't told, by Messenger neither.
const quiet = {
  'your own message': (p) => p.message(10, 'x', { senderId: 1 }),
  'seen as it came': (p) => ((p.focused = true), p.message(10, 'x'), (p.focused = false)),
  'seen as it came, then you answered': (p, c) => {
    p.focused = true;
    p.message(10, 'x');
    p.focused = false;
    c.timers.push({ at: c.now + 5000, run: () => p.message(10, 'y', { senderId: 1 }) });
  },
  'a muted chat': (p) => (p.write('threads', { threadKey: 10, muteExpireTimeMs: -1 }), p.message(10, 'x')),
  'read elsewhere': (p, c) => (p.write('threads', { threadKey: 10, lastReadWatermarkTimestampMs: c.now }), p.message(10, 'x')),
  'sent as silent': (p) => p.message(10, 'x', { mentionTypes: 's' }),
  'sent as silent, encrypted': (p, c) => p.message(10, 'x', { mentionTypes: 's', encrypted: true, at: Math.floor(c.now / 1000) * 1000 + 700 }),
  'someone blocked': (p) => (p.write('contacts', { id: 20, blockedByViewerStatus: 2 }), p.message(30, 'x', { senderId: 20 })),
  'three minutes late': (p, c) => p.message(10, 'x', { at: c.now - 180_000 }),
  'from before fMess started': (p, c) => p.message(10, 'x', { at: c.now - 601_000 }),
  'old messages loaded': (p, c) => {
    for (let n = 1; n < 40; n++) p.message(10, `old ${n}`, { at: c.now - 400_000 - n * 1000, thread: null });
  },
  'a reaction during Do Not Disturb': (p) => ((p.muted = true), p.activity(10, 'reacted')),
  'your own reaction': (p) => p.activity(10, 'You reacted', { snippetSenderContactId: 1 }),
  'a reaction by someone blocked': (p) => (p.write('contacts', { id: 20, blockedByViewerStatus: 2 }), p.activity(30, 'reacted', { snippetSenderContactId: 20 })),
  'a reaction in a muted chat': (p) => (p.write('threads', { threadKey: 10, muteExpireTimeMs: -1 }), p.activity(10, 'reacted')),
  'a reaction read elsewhere': (p, c) => p.activity(10, 'reacted', { lastReadWatermarkTimestampMs: c.now }),
  'a chat marked unread by hand': (p, c) => p.write('threads', { threadKey: 10, lastReadWatermarkTimestampMs: c.now - 700_000 }),
};
for (const [name, happen] of Object.entries(quiet)) {
  const { c, p } = await ready();
  happen(p, c);
  await c.pass(180_000);
  check(`not told: ${name}`, [c.said(), p.errors], [[], []]);
}

{
  const c = computer();
  const p = page(c);
  p.chat(10);
  await p.start();
  await c.pass(5000);
  p.messengerOn = false;
  p.message(10, 'x', { at: START - 10_000 });
  await c.pass(60_000);
  check('not told: from just before fMess started', c.said(), []);
}

{
  // Messenger asks by its own rules, which leave requests out.
  const { c, p } = await ready();
  p.chat(40, { folderName: 'pending', parentThreadKey: -1 });
  p.messengerOn = false;
  const message = p.message(40, 'request');
  await c.pass(60_000);
  check('a message request: fMess says nothing', c.said(), []);
  void p.messenger(message);
  await c.pass(10_000);
  check('... and leaves it to Messenger', c.said(), ['Friend 40: request']);
}
{
  const { c, p } = await ready();
  c.rows.contacts = c.rows.contacts.filter(({ id }) => id !== 10);
  p.message(10, 'who');
  await c.pass(1000);
  check('waits for the sender', c.said(), []);
  p.write('contacts', { id: 10, name: 'Late friend', blockedByViewerStatus: 0 });
  await c.pass(60_000);
  check('the sender came late: told once', c.said(), ['Late friend: who']);
}
{
  const { c, p } = await ready();
  c.rows.contacts = [];
  p.message(10, 'vault:who');
  await c.pass(60_000);
  check('the sender never came: told in fMess\'s words', c.said(), ['Messenger: who']);
}
{
  const { c, p } = await ready();
  const message = p.message(10, '', { encrypted: true, displayedContentTypes: 65536 });
  await c.pass(1000);
  p.write('messages', { ...message, text: 'decrypted', displayedContentTypes: 1 });
  await c.pass(60_000);
  check('an encrypted message still locked: told once it opens', c.said(), ['Friend 10: decrypted']);
}
{
  const { c, p } = await ready();
  p.focused = p.hidden = true;
  p.message(10, 'hi');
  await c.pass(60_000);
  check('the window has the focus but the screen is off: told', c.said(), ['Friend 10: hi']);
}
{
  const { c, p } = await ready();
  p.muted = true;
  p.message(10, 'hi');
  await c.pass(60_000);
  check('Do Not Disturb: told, as Messenger does', c.said(), ['Friend 10: hi']);
}
{
  const { c, p } = await ready();
  p.compose = () => new Promise(() => {});
  p.write('attachments', { threadKey: 10, messageId: 'mid.photo', attachmentFbid: 1 });
  p.message(10, '', { messageId: 'mid.photo' });
  await c.pass(60_000);
  check('a photo that takes too long: says it is one', c.said(), ['Friend 10: Sent a photo.']);
}
{
  // Facebook renamed the field, say.
  const { c, p } = await ready();
  p.message(10, 'one', { messageId: undefined });
  p.message(20, 'two', { messageId: undefined });
  await c.pass(2000);
  check('messages without an id: Messenger tells', c.said(), ['Friend 10: one', 'Friend 20: two']);
}
{
  const { c, p } = await ready();
  p.message(10, '');
  await c.pass(60_000);
  check('no words: says there is a message', c.said(), ['Friend 10: New message']);
}
for (const [name, compose] of Object.entries({
  'gives up': async () => {},
  'fails': async () => {
    throw new Error('no');
  },
  'never ends': () => new Promise(() => {}),
})) {
  const { c, p } = await ready();
  p.compose = compose;
  p.message(10, 'hi');
  await c.pass(60_000);
  check(`Messenger's words: it ${name}`, c.said(), ['Friend 10: hi']);
}
{
  const { c, p } = await ready();
  const compose = p.compose;
  p.compose = async (...args) => {
    await new Promise((resolve) => c.timers.push({ at: c.now + 9000, run: resolve }));
    return compose(...args);
  };
  p.message(10, 'hi');
  await c.pass(60_000);
  check("Messenger's words come too late: told once", c.said(), ['Friend 10: hi']);
}

{
  const { c, p } = await ready();
  p.activity(10, 'vault:Reacted ❤');
  await c.pass(60_000);
  check('a reaction is told', c.said(), ['Friend 10: Reacted ❤']);
  for (let n = 0; n < 5; n++) {
    p.activity(10, 'Reacted ❤');
    await c.pass(100_000);
  }
  p.activity(10, 'Reacted 👍');
  await c.pass(60_000);
  check('... once until the chat is read (#22)', c.said().length, 1);
  p.read(10);
  await c.pass(60_000);
  p.activity(10, 'Reacted 👍');
  await c.pass(60_000);
  check('... the same line moved for nothing', c.said().length, 1);
  p.read(10);
  await c.pass(1000);
  p.write('reactions', { threadKey: 10, messageId: 'mid.x', actorId: 10, reactionCreationTimestampMs: c.now });
  p.activity(10, 'Reacted 👍');
  await c.pass(60_000);
  check('... a second one like the first is told', c.said().length, 2);
}
{
  const { c, p } = await ready();
  p.message(10, 'hi');
  await c.pass(10_000);
  p.activity(10, 'Reacted ❤');
  await c.pass(60_000);
  check('a reaction in a chat already told about', c.said(), ['Friend 10: hi']);
}
{
  const { c, p } = await ready();
  p.message(10, 'hi', { encrypted: true });
  await c.pass(10_000);
  p.message(10, 'yes', { encrypted: true, senderId: 1 });
  await c.pass(10_000);
  p.activity(10, 'Reacted ❤');
  await c.pass(60_000);
  check('a reaction to your answer from the phone, the chat still unread here', c.said(), ['Friend 10: hi', 'Friend 10: Reacted ❤']);
}
{
  const { c, p } = await ready();
  p.list = [{ id: 10, name: 'An', line: 'Reacted ❤ to your message' }];
  p.activity(10, undefined);
  await c.pass(60_000);
  check("a reaction in an encrypted chat: the list's words", c.said(), ['An: Reacted ❤ to your message']);
}
{
  const { c, p } = await ready();
  p.list = [{ id: 10, name: 'An', line: 'hi' }];
  const message = p.message(10, 'hi', { lands: false });
  await c.pass(20_000);
  p.write('messages', message);
  await c.pass(60_000);
  check("a message whose row came long after its chat's: told once", c.said().length, 1);
}
for (const late of [0, 100, 1000]) {
  // Its row comes just as the chat's news is being told.
  const { c, p } = await ready();
  p.slow = 500;
  p.list = [{ id: 10, name: 'An', line: 'hi' }];
  const message = p.message(10, 'hi', { lands: false });
  c.timers.push({ at: c.now + 3000 + late, run: () => p.write('messages', message) });
  await c.pass(60_000);
  check(`a message whose row came ${late} ms after its chat was looked at: told once`, c.said().length, 1);
}
{
  // The same, with the news waiting for its sender's record.
  const { c, p } = await ready();
  p.slowRow = 1000;
  const message = p.message(10, 'hi', { lands: false });
  c.timers.push({ at: c.now + 4500, run: () => ((p.slowRow = 0), p.write('messages', message)) });
  await c.pass(60_000);
  check('a message whose row came as its news was being put together: told once', c.said().length, 1);
}
{
  const { c, p } = await ready();
  p.message(10, 'hi');
  await c.pass(5000);
  p.read(10);
  const q = page(c);
  await c.pass(1000);
  q.activity(10, 'hi');
  await q.start();
  await c.pass(60_000);
  check('a chat that moved for nothing during a reload', c.said().length, 1);
}
{
  // Told as its chat's news; its row is there when the page has reloaded.
  const { c, p } = await ready();
  p.list = [{ id: 10, name: 'An', line: 'hi' }];
  const message = p.message(10, 'hi', { lands: false });
  await c.pass(5000);
  const q = page(c);
  q.write('messages', message);
  await c.pass(1000);
  await q.start();
  await c.pass(60_000);
  check("told as its chat's news before a reload: not again after", c.said(), ['An: hi']);
}
{
  const { c, p } = await ready();
  p.message(10, 'hi');
  await c.pass(1200);
  p.read(10);
  await c.pass(100);
  p.activity(10, 'hi');
  await c.pass(60_000);
  check('read, and the chat moved for nothing, all within 3 s', c.said().length, 1);
}
{
  const { c, p } = await ready();
  p.compose = () => new Promise(() => {});
  p.message(10, 'hi');
  await c.pass(1200);
  p.activity(10, 'hi');
  await c.pass(60_000);
  check('a message slow to tell, and the chat moved for nothing', c.said().length, 1);
}
{
  const { c } = await ready();
  const q = page(c, { opener: {} });
  await q.start();
  q.message(10, 'hi');
  await c.pass(60_000);
  check('a window the main one opened tells nothing', [c.said(), q.listening()], [[], []]);
}
{
  // Messenger never tells of these itself.
  const { c, p } = await ready();
  p.messengerOn = false;
  p.message(10, 'You missed a call', { isAdminMessage: true });
  const at = c.now;
  await c.pass(60_000);
  check("a missed call: told once, as the chat's news", c.notices.map(({ body, tag }) => [body, tag]), [['You missed a call', `10:${Math.floor(at / 1000)}`]]);
}
{
  // An encrypted chat's record has no words, so nothing in it looks new.
  const { c, p } = await ready();
  p.messengerOn = false;
  p.write('threads', { threadKey: 10, snippet: undefined, lastActivityTimestampMs: c.now, lastReadWatermarkTimestampMs: c.now });
  await c.pass(60_000);
  p.message(10, '', { isAdminMessage: true, thread: { snippet: undefined } });
  await c.pass(60_000);
  check('a missed call in an encrypted chat is told', c.said(), ['Friend 10: New message']);
  p.read(10);
  await c.pass(60_000);
  p.activity(10, undefined);
  await c.pass(60_000);
  check('... an activity with nothing to show for it is not', c.said().length, 1);
}
{
  const { c, p } = await ready();
  p.slow = 2000;
  p.activity(10, 'Reacted ❤');
  await c.pass(10);
  p.write('threads', { threadKey: 10, muteExpireTimeMs: 0 });
  await c.pass(60_000);
  check("a reaction, the chat's row written twice: told once", c.said().length, 1);
  p.read(10);
  await c.pass(10_000);
  p.activity(10, 'Reacted 👍');
  await c.pass(4000);
  p.read(10);
  await c.pass(10);
  p.activity(10, 'Reacted 😆');
  await c.pass(60_000);
  check('one that comes while another is being told', c.said().length, 3);
}
{
  // Two reactions while the first is still being told.
  const { c, p } = await ready();
  p.activity(10, 'Reacted ❤');
  await c.pass(3000);
  p.activity(10, 'Reacted 👍');
  await c.pass(60_000);
  check('two reactions in a row: told once', c.said().length, 1);
}

{
  // Before fMess listens, Messenger tells.
  const c = computer();
  const p = page(c, { missing: ['MWPIsThreadUnread'] });
  p.chat(10);
  await p.start();
  await c.pass(5000);
  p.message(10, 'early');
  await c.pass(1000);
  check('fMess not listening yet: Messenger tells, with the sender', [c.said(), c.notices[0].message?.sender], [['Friend 10: early'], 'Friend 10']);
  p.missing = [];
  await p.start();
  await c.pass(60_000);
  check('... and fMess does not tell it again', c.said(), ['Friend 10: early']);
  p.message(10, 'later');
  await c.pass(60_000);
  check('... and tells from then on', [c.said().length, c.notices.at(-1).message?.sender], [2, 'Friend 10']);
}
{
  const c = computer();
  const p = page(c);
  p.chat(10);
  p.broken = 'threads';
  await p.start();
  await c.pass(1000);
  p.message(10, 'one');
  await c.pass(1000);
  check('listening failed: Messenger tells', c.said().length, 1);
  p.broken = null;
  await c.pass(60_000);
  await p.start();
  p.message(10, 'two');
  await c.pass(60_000);
  check('... tried again, each told once', [c.said(), p.listening()], [['Friend 10: one', 'Friend 10: two'], ['messages', 'threads']]);
}
{
  // Messenger tells of a message still locked while fMess starts, which waits.
  const c = computer();
  const p = page(c);
  p.chat(10);
  p.slowStart = 2000;
  await p.start();
  await c.pass(500);
  const message = p.message(10, '', { displayedContentTypes: 65536 });
  await c.pass(1000);
  p.write('messages', { ...message, text: 'decrypted', displayedContentTypes: 1 });
  await c.pass(60_000);
  check('Messenger told it while fMess was starting: not again', c.said().length, 1);
}
{
  const { c, p } = await ready();
  const compose = p.compose;
  p.compose = async (...args) => void (await compose(...args), await compose(...args));
  p.message(10, 'hi');
  await c.pass(60_000);
  check("Messenger's words twice: told once", c.said().length, 1);
}
{
  const { c, p } = await ready();
  p.broken = 'participants';
  p.message(10, 'one');
  await c.pass(1000);
  check('one message could not be decided: Messenger tells', c.said(), ['Friend 10: one']);
  p.broken = null;
  await c.pass(60_000);
  p.message(10, 'two');
  await c.pass(60_000);
  check('... fMess tells the next, and that one not again', c.said(), ['Friend 10: one', 'Friend 10: two']);
}
{
  const { c, p } = await ready();
  p.messengerOn = false;
  p.refuse = true;
  p.message(10, 'one');
  await c.pass(1000);
  p.refuse = false;
  await c.pass(60_000);
  check('the system did not take it: told a moment later', c.said(), ['Friend 10: one']);
}

{
  const { c, p } = await ready();
  p.message(10, 'one');
  p.activity(20, 'Reacted ❤');
  await c.pass(10_000);
  const q = page(c);
  await q.start();
  await c.pass(10_000);
  check('a reload tells nothing again', c.said().sort(), ['Friend 10: one', 'Friend 20: Reacted ❤']);
}
{
  const { c, p } = await ready();
  c.rows.contacts = c.rows.contacts.filter(({ id }) => id !== 10);
  p.message(10, 'cut short');
  await c.pass(1000);
  const q = page(c);
  q.write('contacts', { id: 10, name: 'Friend 10', blockedByViewerStatus: 0 });
  q.message(20, 'while it loaded');
  await c.pass(4000);
  await q.start();
  await c.pass(60_000);
  check('a reload loses nothing', c.said().sort(), ['Friend 10: cut short', 'Friend 20: while it loaded']);
}
{
  // The first of two is cut short, the second told.
  const { c, p } = await ready();
  const at = c.now;
  p.message(10, 'one', { displayedContentTypes: 65536 });
  p.message(10, 'two', { at: at + 5 });
  await c.pass(1000);
  const q = page(c);
  await q.start();
  await c.pass(60_000);
  check('a reload loses nothing before the last message either', c.said(), ['Friend 10: two', 'Friend 10: one']);
}
{
  const { c, p } = await ready();
  p.list = [{ id: 20 }];
  p.message(20, 'hi');
  p.write('threads', { threadKey: 10, threadType: 15 });
  p.message(10, 'hi');
  p.activity(30, 'Reacted ❤');
  await c.pass(10_000);
  for (const thread of ['20', '10', '30']) p.click(c.notices.find((notice) => notice.message.thread === thread));
  check('a click opens the chat, in the list or not', p.opened, ['row 20', '/messages/e2ee/t/10/', '/messages/t/30/']);
}

console.log(results.join('\n'));
process.exit(results.some((line) => line.startsWith('FAIL')) ? 1 : 0);
