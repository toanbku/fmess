  // Which messages (and reactions, missed calls...) to notify about.
  //
  // fMess decides it alone, from Messenger's own copy of the chats. A message
  // is known by its id and decided once, whichever way it is noticed, however
  // late, and over a reload. Messenger's own notification is the spare: it is
  // let through only for a message fMess did not decide (letMessengerTell).
  //
  // Messenger's can't be the main one. It keeps one time for all chats and
  // drops a message that isn't newer than it; an encrypted message's time is
  // cut to whole seconds, so one sent in the same second as another is lost.
  // It gives up when the sender's record comes a moment late, and it has
  // nothing for reactions. fMess used to fill those gaps by guessing from the
  // unread count, and then both told of the same message (#22, #116).

  // What has been decided: a message by its id, other news in a chat by
  // `<chat>:<second>`; each with whether it was told. `toldAt`: the time of the
  // newest thing told in a chat. Kept over a reload; `since` is when fMess's
  // page first loaded, and what came before that is no news.
  const ledger = (() => {
    const KEY = 'fmess.news';
    const KEPT = 300;
    let saved = {};
    try {
      saved = JSON.parse(sessionStorage.getItem(KEY)) ?? {};
    } catch {}
    const decided = new Map(saved.decided);
    const toldAt = new Map(saved.toldAt);
    let since = saved.since ?? null;
    const keep = (map, key, value) => {
      map.delete(key);
      map.set(key, value);
      if (map.size > KEPT) map.delete(map.keys().next().value);
    };
    const save = () => {
      try {
        sessionStorage.setItem(KEY, JSON.stringify({ since, decided: [...decided], toldAt: [...toldAt] }));
      } catch {}
    };
    return {
      // In Facebook's time, as the messages' are.
      start() {
        since ??= serverNow() - performance.now();
        save();
      },
      // Not so late that it's no news either: a computer back from sleep gets
      // everything it missed.
      isRecent: (at) => since !== null && at > since && serverNow() - at <= LATE_MS,
      has: (key) => decided.has(key),
      wasTold: (key) => decided.get(key) === true,
      toldAt: (thread) => toldAt.get(thread) ?? 0,
      // Something told stays told.
      quiet(key) {
        if (decided.has(key)) return;
        keep(decided, key, false);
        save();
      },
      told(key, thread, at) {
        keep(decided, key, true);
        if (thread) keep(toldAt, thread, Math.max(at, toldAt.get(thread) ?? 0));
        save();
      },
    };
  })();
  // What is being told, by its notification's tag (the key above), with the
  // notification once there is one. It goes into the ledger when the system has
  // it, so a reload before that tells it again; the native side shows a tag
  // only once (notify.rs).
  const telling = new Map();

  // Messenger's functions that write a message's notification (title, text and
  // photo, in the account's language) and its text alone ("Sent a photo."), so
  // fMess's read the same. Set once Messenger's module has loaded
  // (MWDesktopNotifications, 03-facebook-modules).
  let composeNotification = null;
  let describeMessage = null;

  const ROWS_MS = 5000;
  const COMPOSE_MS = 4000;
  const OTHER_NEWS_MS = 3000;
  const START_AGAIN_MS = 30_000;
  // Encrypted messages that stand in for one not decrypted yet, or that can't
  // be (displayedContentTypes, as in useMWLSChatPopperUpper).
  const PLACEHOLDERS = [65536n, 262144n];

  // When a message was sent, to the millisecond: an encrypted message's time is
  // cut to whole seconds and its sort key is the full one. In other chats the
  // two are the same.
  const sentAt = (message) => {
    const time = Number(int64(message.timestampMs));
    const exact = Number(int64(message.primarySortKey));
    return exact >= time && exact < time + 1000 ? exact : time;
  };
  const threadOf = (row) => String(int64(row.threadKey));
  // What happened in a chat at a time: the same for a message and for the last
  // activity it leaves in its chat, which has the milliseconds.
  const momentIn = (chat, time) => `${threadOf(chat)}:${Math.floor(time / 1000)}`;
  const isMine = (sender) => String(int64(sender)) === currentUserId();
  const readUpTo = (chat) => Number(int64(chat.lastReadWatermarkTimestampMs));
  // As Messenger has it: a window can have the focus with the screen off.
  const isWatched = () => document.hasFocus() && !document.hidden;
  // The rules are Messenger's (MWLSChatTabPolicy), but for whether facebook.com's
  // pop-up chats are on, which says nothing about notifications. As in Messenger,
  // Do Not Disturb takes away a message's sound and not its notification.
  const isInInbox = (chat) => chat.folderName === 'inbox' || int64(chat.parentThreadKey) === -10n;
  const isBlocked = (contact) => int64(contact?.blockedByViewerStatus) > 0n;
  const mayTell = (chat) => !isMutedChat(chat) && !isWatched();

  const readRow = ({ ReQL, tables }, table, ...key) => ReQL.firstAsync(ReQL.fromTableAscending(tables[table]).getKeyRange(...key));
  const readSender = (db, threadKey, sender) => [
    readRow(db, 'contacts', sender),
    readRow(db, 'participants', threadKey, sender),
  ];
  // Messenger keeps some texts scrambled in its records.
  const plainText = (text) => {
    try {
      return window.require('ReStoreVaulting').maybeUnvault(text) ?? '';
    } catch {
      return '';
    }
  };
  const messageText = async ({ ReQL, tables }, message, chat) => {
    try {
      const query = ReQL.fromTableAscending(tables.attachments).getKeyRange(message.threadKey, message.messageId);
      return describeMessage(message, await ReQL.toArrayAsync(query), chat) || plainText(message.text);
    } catch {
      return plainText(message.text);
    }
  };
  const listedChat = (thread) => chatLinks().find((link) => new RegExp(`/t/${thread}/?$`).test(link.getAttribute('href')));
  const openThread = (thread, encrypted = false) => {
    const row = listedChat(thread);
    if (row) return row.click();
    history.pushState(null, '', `/messages/${encrypted ? 'e2ee/' : ''}t/${thread}/`);
    dispatchEvent(new PopStateEvent('popstate'));
  };

  // Shows the notification `tag` and notes it as told. `compose` may raise it
  // in Messenger's words; else it says `title` and `body`.
  const tell = async (tag, { chat, at, noticedAt, details, title, body, compose }) => {
    // Unless it was told meanwhile: by Messenger while this was starting, or
    // the chat's news as the message whose row has come.
    if (!ledger.has(tag)) {
      noteAbout(tag, { details, noticedAt });
      telling.set(tag, null);
      try {
        await within(compose?.(), COMPOSE_MS);
        const notification = telling.get(tag) ?? new FMessNotification(title || 'Messenger', { tag, body });
        const encrypted = window.require('LSMessagingThreadTypeUtil').isArmadilloSecure(chat.threadType);
        notification.onclick = () => openThread(threadOf(chat), encrypted);
        await notification.fmessSent;
      } finally {
        telling.delete(tag);
      }
    }
    ledger.told(tag, threadOf(chat), at);
  };

  // Told as its chat's news, before its row was here.
  const isToldAsNews = (message) => {
    const moment = momentIn(message, sentAt(message));
    return telling.has(moment) || ledger.wasTold(moment);
  };
  // A message someone wrote. One that is neither told nor put down as quiet
  // here stays undecided, and Messenger may tell of it by its own rules.
  const decideMessage = async (db, message) => {
    const id = String(message.messageId);
    const at = sentAt(message);
    const noticedAt = Date.now();
    // Seen as it came.
    if (isMine(message.senderId) || isWatched()) return ledger.quiet(id);
    // The rows about it may come a moment later, and an encrypted one's text.
    let row, chat, contact, participant;
    for (const end = Date.now() + ROWS_MS; ; await new Promise((resolve) => setTimeout(resolve, 250))) {
      [row, chat, contact, participant] = await Promise.all([
        readRow(db, 'messages', message.threadKey, message.timestampMs, message.messageId),
        readRow(db, 'threads', message.threadKey),
        ...readSender(db, message.threadKey, message.senderId),
      ]);
      const whole = row && chat && contact && participant && !PLACEHOLDERS.includes(int64(row.displayedContentTypes));
      if (whole || Date.now() >= end) break;
    }
    // Taken back, or stored again under another time (and noticed again then);
    // or not in the inbox: a message request, say.
    if (!row || !chat || !isInInbox(chat)) return;
    // Sent as "silent", or by someone blocked, in a group.
    const unwanted = row.mentionTypes === 's' || isBlocked(contact);
    if (unwanted || !mayTell(chat) || readUpTo(chat) >= at) return ledger.quiet(id);
    const body = await messageText(db, row, chat);
    if (isToldAsNews(row)) return ledger.quiet(id);
    // From here on, its chat's news is this message.
    ledger.quiet(momentIn(row, at));
    const details = describeSender(chat, contact, participant);
    const { sender, group } = details;
    await tell(id, {
      chat,
      at,
      noticedAt,
      details,
      title: group?.name ? `${sender} · ${group.name}` : sender || chat.threadName,
      body,
      // Messenger's function waits for a photo in the message, and gives up
      // without a word on what it can't show.
      compose: async () => composeNotification?.(db, row, {}).catch(() => {}),
    });
  };
  // Being decided, by message id.
  const deciding = new Map();
  // Every way a message is noticed comes here; done when it is decided.
  const messageCame = (db, message) => {
    const id = String(message.messageId ?? '');
    if (!id || message.isAdminMessage || ledger.has(id) || !ledger.isRecent(sentAt(message))) return;
    if (!deciding.has(id)) {
      const decision = decideMessage(db, message)
        .catch((error) => note('news', [error]))
        .then(() => deciding.delete(id));
      deciding.set(id, decision);
    }
    return deciding.get(id);
  };

  // Messenger's copy of the chats, once fMess hears of every change in it.
  let newsFrom = null;
  // Messenger is about to notify about a message itself. Whether it may: only
  // while fMess isn't deciding yet, or when it left this one undecided. A
  // window the main one opened leaves the telling to that one.
  const letMessengerTell = async (message) => {
    if (window.opener) return false;
    if (!newsFrom) return serverNow() - sentAt(message) <= LATE_MS && !isToldAsNews(message);
    await messageCame(newsFrom, message);
    return ledger.isRecent(sentAt(message)) && !ledger.has(String(message.messageId));
  };

  // For Messenger's own notification, which has only a title, text and picture.
  const noteSender = async ({ tables }, message) => {
    const db = { ReQL: window.require('ReQL'), tables };
    const [chat, contact, participant] = await Promise.all([
      readRow(db, 'threads', message.threadKey),
      ...readSender(db, message.threadKey, message.senderId),
    ]);
    noteAbout(String(message.messageId), { details: describeSender(chat, contact, participant) });
  };

  // A chat's last line and who it is by, to tell news from a last activity
  // that moved for nothing: one reaction was once told six times over ten
  // hours (#22).
  const lastLines = new Map();
  const noteLine = (chat) => lastLines.set(threadOf(chat), { line: lastLine(chat), at: activityAt(chat) });
  const lastLine = (chat) => `${int64(chat.snippetSenderContactId)} ${chat.snippetMessageOtid ?? ''} ${plainText(chat.snippet)}`;
  const isNewLine = async ({ ReQL, tables }, chat, messages) => {
    const before = lastLines.get(threadOf(chat));
    const isMessages = messages.some((message) => sentAt(message) > before?.at);
    if (before && before.line !== lastLine(chat) && !isMessages) return true;
    // A message's words since then, or the same ones (an encrypted chat's record
    // often has none), or no telling what they were (the page just loaded): is
    // there a reaction?
    const reactions = await ReQL.toArrayAsync(ReQL.fromTableAscending(tables.reactions).getKeyRange(chat.threadKey));
    return reactions.some((one) => !isMine(one.actorId) && Number(int64(one.reactionCreationTimestampMs)) > readUpTo(chat));
  };
  // Something in a chat that isn't a message: a reaction, a missed call. It is
  // told when it makes the chat unread, once until the chat is read. `messages`:
  // the chat's newest; one of them can be about it (a missed call, a new name
  // for the group).
  const decideOther = async (db, chat, key, messages) => {
    const thread = threadOf(chat);
    // Answering reads a chat, though an encrypted one answered on the phone can
    // stay unread here.
    const answeredAt = Math.max(0, ...messages.filter((message) => isMine(message.senderId)).map(sentAt));
    const isNews =
      !isMine(chat.snippetSenderContactId) &&
      isInInbox(chat) &&
      mayTell(chat) &&
      !isMuted() &&
      db.isUnread(chat) &&
      ledger.toldAt(thread) <= Math.max(readUpTo(chat), answeredAt) &&
      (messages.some((message) => momentIn(message, sentAt(message)) === key) || (await isNewLine(db, chat, messages)));
    if (!isNews) return ledger.quiet(key);
    const sender = chat.snippetSenderContactId ?? chat.threadKey;
    const [contact, participant] = await Promise.all(readSender(db, chat.threadKey, sender));
    if (isBlocked(contact)) return ledger.quiet(key);
    // In the list's words when the chat is there: an encrypted chat's record
    // often has no last line.
    const row = listedChat(thread);
    const line = row ? chatSummary(row) : { name: '', preview: '' };
    const title = chat.threadName || line.name || contact?.name;
    await tell(key, {
      chat,
      at: activityAt(chat),
      details: describeSender(chat, contact ?? { name: title }, participant),
      title,
      body: line.preview || plainText(chat.snippet),
    });
  };
  const activityAt = (chat) => Number(int64(chat.lastActivityTimestampMs));
  const activityKey = (chat) => momentIn(chat, activityAt(chat));
  const lookAtChat = async (db, threadKey) => {
    const chat = await readRow(db, 'threads', threadKey);
    if (!chat) return;
    const newest = db.ReQL.fromTableDescending(db.tables.messages).getKeyRange(threadKey).take(50);
    const messages = await db.ReQL.toArrayAsync(newest);
    // The messages that were missed: they came while this was starting, or
    // deciding them failed.
    for (const message of messages.reverse()) messageCame(db, message);
    const key = activityKey(chat);
    if (messages.some((message) => !message.isAdminMessage && momentIn(message, sentAt(message)) === key)) ledger.quiet(key);
    else if (!ledger.has(key)) await decideOther(db, chat, key, messages);
  };

  // Hears of every change in Messenger's copy, then goes through its chats for
  // what came while this was starting, or while the page reloaded.
  const watchNews = async (db) => {
    const looking = new Set();
    // One look at a chat at a time, a moment after it moved: its messages'
    // rows come around then, and say more.
    const look = (chat) => {
      const thread = threadOf(chat);
      if (looking.has(thread)) return;
      looking.add(thread);
      setTimeout(async () => {
        try {
          await lookAtChat(db, chat.threadKey);
          looking.delete(thread);
          // It may have moved again meanwhile.
          const now = await readRow(db, 'threads', chat.threadKey);
          if (now) chatMoved(now);
        } catch (error) {
          looking.delete(thread);
          note('news', [error]);
        }
      }, OTHER_NEWS_MS);
    };
    const chatMoved = (chat) => {
      const key = activityKey(chat);
      const isNew = ledger.isRecent(activityAt(chat)) && !ledger.has(key);
      if (isNew && !isWatched()) return look(chat);
      if (isNew) ledger.quiet(key);
      if (!looking.has(threadOf(chat))) noteLine(chat);
    };
    const watch = (table, changed) =>
      db.ReQL.fromTableAscending(db.tables[table]).subscribe((_, { operation, value }) => {
        try {
          if (value) changed(value, operation);
        } catch (error) {
          note('news', [error]);
        }
      });
    const stops = [];
    try {
      stops.push(watch('messages', (message, operation) => operation === 'add' && messageCame(db, message)));
      stops.push(watch('threads', chatMoved));
      for (const chat of await db.ReQL.toArrayAsync(db.ReQL.fromTableAscending(db.tables.threads))) {
        // Its last message may be told, and one before that not.
        if (ledger.isRecent(activityAt(chat))) look(chat);
        else chatMoved(chat);
      }
    } catch (error) {
      for (const stop of stops) stop();
      throw error;
    }
  };
  let newsStarting = false;
  // Called again and again (15-unread-badge) until it has worked; Messenger
  // tells meanwhile.
  const startNews = async () => {
    if (newsFrom || newsStarting || window.opener) return;
    newsStarting = true;
    try {
      const db = await messengerChats();
      if (!db || !currentUserId()) return;
      await loadModules(['LSMessagingThreadTypeUtil', 'ServerTime']);
      // Worth having, not needed.
      for (const name of ['MWDesktopNotifications', 'ReStoreVaulting']) await loadModules([name]).catch(() => {});
      ledger.start();
      await watchNews(db);
      newsFrom = db;
    } catch (error) {
      note('news', [error]);
      await new Promise((resolve) => setTimeout(resolve, START_AGAIN_MS));
    } finally {
      newsStarting = false;
    }
  };
