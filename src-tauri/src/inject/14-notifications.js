  const shown = new Map();
  let nextId = Math.floor(Math.random() * 1e9);
  // The few notifications fMess writes itself are in fMess's language
  // (settings.lang), not Facebook's: English, or Vietnamese.
  let language = settings.lang;
  // Show notifications, in fMess's Settings: notify.rs drops them when it is off.
  let notificationsOn = settings.notifications !== false;
  const say = (en, vi) => (language === 'vi' ? vi : en);

  const invoke = (command, args) =>
    window.__TAURI_INTERNALS__
      ? window.__TAURI_INTERNALS__.invoke(command, args)
      : Promise.reject(new Error('fMess bridge unavailable'));

  // The sender and chat of a message, for its notification: Messenger's own
  // carries only a title, text and one picture. The old desktop app showed the
  // sender and, in a group, the group with its picture, and kept each chat's
  // notifications together.
  const describeSender = (chat, contact, participant) => {
    const picture = (name, row) => {
      try {
        return moduleFunction(window.require(name))(row) ?? null;
      } catch {
        return null;
      }
    };
    const isGroup = window.require('LSMessagingThreadTypeUtil').isGroup(chat.threadType);
    return {
      thread: String(int64(chat.threadKey)),
      sender: participant?.nickname || contact?.name || chat.threadName || 'Messenger',
      senderPicture:
        contact && (picture('getLSMediaContactProfilePictureLargeUrl', contact) ?? picture('getLSMediaContactProfilePictureUrl', contact)),
      group: isGroup ? { name: chat.threadName || null, picture: picture('getLSMediaThreadPictureUrl', chat) } : null,
    };
  };
  // By a notification's tag: its message's sender and chat (describeSender),
  // and when the message was noticed, which may be seconds before it is told.
  const about = new Map();
  const noteAbout = (tag, facts) => {
    about.set(tag, facts);
    if (about.size > 100) about.delete(about.keys().next().value);
  };
  // A picture for a native notification, as base64; none rather than a late
  // notification when it is slow or large.
  const pictureData = async (url) => {
    if (!url || typeof url !== 'string') return null;
    try {
      const response = await fetch(url);
      const blob = response.ok ? await response.blob() : null;
      if (!blob || blob.size > 4_000_000) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    } catch {
      return null;
    }
  };
  const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
  // Whether a notification rings, on Windows. Messenger asks for no silence,
  // so in a browser its notifications ring with Windows' sound; fMess's were
  // silent, and with Messenger's own sound not playing either, new messages
  // made no sound at all (#36). Messenger also plays its sound for a new
  // message (at most three times a chat), around when it notifies: before,
  // or just after, as it first asks whether its sounds are on. When that
  // sound just played, the notification stays quiet; when the notification
  // rings, it holds Messenger's sound back for a moment. Either way a message
  // rings once. macOS and Linux notifications stay silent, with Messenger's
  // sound.
  // Live checks on a Mac decide as on Windows (window.__fmessRingAnywhere).
  const ringsHere = /^Win/.test(navigator.platform);
  const shouldRing = async (notification) => {
    if (!notificationsOn || !(ringsHere || (window.__fmessDebug && window.__fmessRingAnywhere)) || notification.silent || messengerPrefs?.soundsOn === false || isMuted()) return false;
    const sound = lastSound;
    const noticedAt = about.get(notification.tag)?.noticedAt ?? Date.now();
    const rings = noticedAt - sound.at > 3000 || !(await within(sound.played, 1500));
    if (rings) quietSoundsUntil = Date.now() + 3000;
    return rings;
  };
  const sendNotification = async (notification) => {
    const ring = shouldRing(notification);
    const details = about.get(notification.tag)?.details;
    // With people's pictures hidden (Privacy), notifications go without them.
    const pictures = !privacy.hideAvatars;
    const [icon, image, senderPicture, groupPicture] = await within(
      Promise.all([
        details || !pictures ? null : pictureData(notification.icon),
        pictureData(notification.image),
        details && pictures ? pictureData(details.senderPicture) : null,
        details?.group && pictures ? pictureData(details.group.picture) : null,
      ]),
      3000,
    ) ?? [];
    const message = details && {
      thread: details.thread,
      sender: details.sender,
      senderPicture: senderPicture ?? null,
      group: details.group && { name: details.group.name, picture: groupPicture ?? null },
    };
    return invoke('notify', {
      id: notification.fmessId,
      title: notification.title,
      body: notification.body || (notification.tag ? say('New message', 'Tin nhắn mới') : ''),
      icon: icon ?? null,
      image: image ?? null,
      message: message || null,
      sound: await ring,
      tag: notification.tag || null,
    });
  };

  class FMessNotification extends EventTarget {
    static get permission() {
      return 'granted';
    }

    // tauri-plugin-notification's page script sets it once it has asked
    // fMess (is_permission_granted), after this class took its place; in
    // strict code a property with no setter would throw.
    static set permission(_) {}

    static requestPermission(callback) {
      callback?.('granted');
      return Promise.resolve('granted');
    }

    constructor(title, options = {}) {
      super();
      this.title = String(title ?? '');
      this.body = String(options.body ?? '');
      this.tag = String(options.tag ?? '');
      this.icon = options.icon ?? '';
      this.image = options.image ?? '';
      this.data = options.data ?? null;
      this.silent = Boolean(options.silent);
      this.onclick = this.onshow = this.onclose = this.onerror = null;
      // One notification per tag, as in a browser. Messenger's tag is the
      // message's id, which is also how fMess knows a message (15-chat-news).
      if (this.tag) {
        const isTelling = telling.has(this.tag);
        if (isTelling ? telling.get(this.tag) : ledger.has(this.tag)) return;
        if (isTelling) telling.set(this.tag, this);
        else ledger.told(this.tag);
      }
      // The native side takes an i32 id.
      this.fmessId = nextId++ % 0x7fffffff;
      shown.set(this.fmessId, this);
      if (shown.size > 100) shown.delete(shown.keys().next().value);
      this.fmessSent = sendNotification(this);
      this.fmessSent.then(
        () => this.fmessFire('show'),
        () => this.fmessFire('error'),
      );
    }

    close() {
      if (shown.delete(this.fmessId)) this.fmessFire('close');
    }

    fmessFire(type) {
      const event = new Event(type);
      this[`on${type}`]?.call(this, event);
      this.dispatchEvent(event);
    }
  }

  window.Notification = FMessNotification;

  // Some code paths notify through a service worker registration instead.
  if (window.ServiceWorkerRegistration) {
    ServiceWorkerRegistration.prototype.showNotification = function (title, options) {
      new FMessNotification(title, options);
      return Promise.resolve();
    };
  }

  // Keep navigator.permissions in agreement with Notification.permission.
  const query = navigator.permissions?.query?.bind(navigator.permissions);
  if (query) {
    navigator.permissions.query = (descriptor) =>
      descriptor?.name === 'notifications'
        ? Promise.resolve({
            name: 'notifications',
            state: 'granted',
            onchange: null,
            addEventListener() {},
            removeEventListener() {},
          })
        : query(descriptor);
  }

  // A chat row reads "<name> <preview> · <age>" on screen. It also carries
  // text only screen readers get, clipped to 1px: "Active now" before the name,
  // and "Unread message:" after it when the chat is unread. Emoji are images.
  const rowTexts = (row) => {
    const texts = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const isEmoji = node instanceof HTMLImageElement && node.alt && node.getBoundingClientRect().width <= 24;
      if (node.nodeType !== Node.TEXT_NODE && !isEmoji) continue;
      const text = isEmoji ? node.alt : node.textContent.trim();
      const box = (isEmoji ? node : node.parentElement)?.getBoundingClientRect();
      if (text && box) texts.push({ text, visible: box.width > 1 && box.height > 1 });
    }
    return texts;
  };
  const isUnreadChat = (row) => {
    const texts = rowTexts(row);
    const name = texts.findIndex((part) => part.visible);
    return name >= 0 && texts.slice(name + 1).some((part) => !part.visible);
  };
  // The chat rows that count as unread, each chat once. Messenger decides, by
  // the test behind a row's "Unread message:" (MWPIsThreadUnread), and muted
  // chats are left out, as the badge on Facebook's top bar leaves them out
  // (MWChatBadgeCountUpdates): a busy muted group would otherwise keep the
  // Dock badge up. A chat missing from Messenger's copy falls back to the
  // row's hidden text.
  const isMutedChat = (chat) => {
    const until = int64(chat.muteExpireTimeMs);
    return until === -1n || until > BigInt(Math.floor(serverNow()));
  };
  // Messenger's copy of the chats and its test for an unread one; null when
  // Facebook changed something this relies on.
  const messengerChats = async () => {
    try {
      await loadModules(['ReQL', 'LSDatabaseSingleton', 'MWPIsThreadUnread']);
      const ReQL = window.require('ReQL');
      const { tables } = await window.require('LSDatabaseSingleton').LSDatabaseSingleton;
      const { threads } = tables;
      const { isThreadUnreadForViewer } = window.require('MWPIsThreadUnread');
      if (!threads || typeof isThreadUnreadForViewer !== 'function') return null;
      return { ReQL, tables, threads, isUnread: (chat) => isThreadUnreadForViewer(chat) && !isMutedChat(chat) };
    } catch {
      return null;
    }
  };
  const unreadChats = async (rows) => {
    const messenger = await messengerChats();
    const isUnreadInMessenger =
      messenger &&
      (async (thread) => {
        const { ReQL, threads, isUnread } = messenger;
        const chat = await ReQL.firstAsync(ReQL.fromTableAscending(threads).getKeyRange(int64Key(thread)));
        return chat ? isUnread(chat) : undefined;
      });
    const counted = new Set();
    const unread = [];
    for (const row of rows) {
      const href = row.getAttribute('href');
      if (counted.has(href)) continue;
      counted.add(href);
      const thread = href?.match(/\/t\/(\d+)/)?.[1];
      const known = thread && isUnreadInMessenger ? await isUnreadInMessenger(thread).catch(() => undefined) : undefined;
      if (known ?? isUnreadChat(row)) unread.push(row);
    }
    return unread;
  };
  // The number on the Dock and the taskbar: the unread ones among the inbox's
  // newest chats, read in Messenger's copy in the order the list shows them
  // (the index Facebook's own badge reads). Counted in the list, the number
  // followed how many rows it had loaded, so a taller window or a theme with
  // lower rows showed more, and changing the theme looked like new mail (#98).
  // Not every chat Messenger has: it keeps about a hundred, and unread ones
  // from months ago would keep the badge up for good. The list loads about
  // twenty before it is scrolled.
  const COUNTED_CHATS = 20;
  const countUnreadChats = async () => {
    const messenger = await messengerChats();
    if (messenger) {
      const { ReQL, threads, isUnread } = messenger;
      try {
        const inbox = ReQL.fromTableDescending(threads.index('parentThreadKeyLastActivityTimestampMs')).getKeyRange(int64Key(0));
        const newest = await ReQL.toArrayAsync(inbox.take(COUNTED_CHATS));
        // None: not synced yet, or an inbox kept some other way.
        if (newest.length) return newest.filter(isUnread).length;
      } catch {}
    }
    return (await unreadChats(chatLinks().slice(0, COUNTED_CHATS))).length;
  };
  const chatSummary = (row) => {
    const texts = rowTexts(row).filter((part) => part.visible).map((part) => part.text);
    const age = texts.lastIndexOf('·');
    const preview = (age > 0 ? texts.slice(1, age) : texts.slice(1)).join(' ').replace(/\s+/g, ' ');
    return { name: texts[0] ?? '', preview };
  };
