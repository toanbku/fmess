  // Getting Messenger back by itself. Three things left it stuck until the
  // page was reloaded by hand, and fMess now reloads it then:
  //  - Sleep: while the computer sleeps, the page's connections to Facebook
  //    die without the page noticing. After a night's sleep, messages sent in
  //    the morning sat at "Sending". Sleep shows as a jump in the clock between
  //    two ticks of a timer, since timers don't run while the computer
  //    sleeps; a hidden page's timers can run late, but by about a minute
  //    (Chromium's), well under SLEPT_MS. As Ferdium does (reloadAfterResume).
  //  - A connection that stays down: Messenger keeps four WebSockets to
  //    gateway.facebook.com (lightspeed: messages; realtime; rpsignaling:
  //    calls; streamcontroller). After five minutes offline it took 77 s to
  //    bring messages back once the network was, and it had given up on the
  //    calls one for good (live checks, tests/app/live-check.sh). So once
  //    Facebook answers again, a socket that has worked before and is still
  //    down DOWN_MS later gets the page reloaded.
  //  - "Couldn't load chats": the encrypted chats' worker died and couldn't
  //    start again (#24: in the background, on macOS 27). Messenger offers
  //    Reload; fMess reloads once by itself. Should the screen come back
  //    soon after, it stays, for Messenger's own Reload (which can also clear
  //    and fetch again the encrypted chats stored on this computer).
  //  - Encrypted chats that never load, with no error screen: their rows in
  //    the list show grey bars where the last message and its time go, and
  //    an open one spins for good. STUCK_MS of that in the list, or
  //    CHAT_STUCK_MS of an open one spinning with no message, while online,
  //    and fMess starts again (recover.rs): seen after a reload that a Mac's
  //    dark wake cut short (below), and no later reload brings them back. Only
  //    with its window in use, as starting brings it to the front, and not
  //    again until a chat has loaded (or IN_VAIN_MS): one that Messenger can
  //    never load isn't helped by it. If it may not (it did under 30 minutes
  //    ago, or a call is on), a reload, once.
  //    Ctrl+R doesn't wait for that: with them stuck ASKED_MS, it starts fMess
  //    again too.
  // A reload waits for an empty message box (a message being typed is let be
  // until it's sent), for Facebook to answer and for the computer to have
  // been awake STEADY_MS, and comes at most every AGAIN_MS. Messages left
  // waiting go out after it. A Mac wakes in the dark for a few seconds now
  // and then (DarkWake: its lid shut, for mail or backups) and sleeps again:
  // a reload there was cut short mid-load and left the encrypted chats stuck
  // until fMess was quit (0.1.36, a night's sleep). Being awake 20 s wasn't
  // enough: many dark wakes last 30 to 60 s, and on 2026-12-26 ten reloads in
  // one night each came 4 to 40 s before the Mac slept again. The screen
  // stays off in a dark wake, so with it off a reload waits DARK_MS (a Mac
  // that is up with its screen off still gets its messages back).
  // Nor does a reload come in the page's first SETTLED_MS: a reload while Messenger's encrypted chats'
  // worker starts can leave that worker hung for good (2 of 8 reloads 3 s in,
  // tests/app/fuzz-check.sh; Messenger: "WorkerHealthStatus:
  // shared_exists_and_connected").
  const RECOVER = {
    tickMs: 15_000,
    sleptMs: 5 * 60_000,
    downMs: 30_000,
    retryMs: 3_000,
    againMs: 2 * 60_000,
    chatsErrorAgainMs: 10 * 60_000,
    steadyMs: 20_000,
    darkMs: 5 * 60_000,
    settledMs: 30_000,
    stuckMs: 90_000,
    chatStuckMs: 60_000,
    askedMs: 10_000,
    lookMs: 3_000,
    inVainMs: 12 * 60 * 60_000,
  };
  const STUCK = 'encrypted chats stuck';
  const HANGS = "encrypted chats' worker hangs";
  // Debug builds: what happened, for live checks (with the time, in ms).
  const recoverNote = (text) => window.__fmessErrors?.push(`recover: ${text} @${Date.now()}`);
  const lastRecovery = () => {
    try {
      return JSON.parse(sessionStorage.getItem('fmess.recovered') || 'null');
    } catch {
      return null;
    }
  };

  // Messenger's WebSockets to Facebook, by kind (the path after /ws/): the
  // newest of each is the one in use (Messenger leaves a dead one behind
  // without closing it, and opens another).
  const gatewaySockets = new Map();
  if (!window.opener) {
    const Native = window.WebSocket;
    window.WebSocket = new Proxy(Native, {
      construct(target, args, newTarget) {
        const socket = Reflect.construct(target, args, newTarget);
        try {
          const url = new URL(String(args[0]));
          const kind = url.hostname.endsWith('facebook.com') && url.pathname.startsWith('/ws/') ? url.pathname.slice(4) : null;
          if (kind) {
            const entry = { socket, since: Date.now(), open: false, worked: gatewaySockets.get(kind)?.worked ?? false };
            gatewaySockets.set(kind, entry);
            socket.addEventListener('open', () => {
              entry.open = true;
              entry.worked = true;
              entry.since = Date.now();
            });
            socket.addEventListener('close', () => {
              entry.open = false;
              entry.since = Date.now();
            });
          }
        } catch {}
        return socket;
      },
    });
  }
  // Kinds that have worked and have been down for DOWN_MS.
  const deadSockets = (now) =>
    [...gatewaySockets]
      .filter(([, entry]) => entry.worked && !entry.open && now - entry.since >= RECOVER.downMs)
      .map(([kind]) => kind);

  let recovering = false;
  const typing = () => {
    const box = document.activeElement;
    return Boolean(box?.isContentEditable && box.textContent.trim());
  };
  // Whether Facebook answers. On a network that's still dead a request gets
  // no answer at all, hence the timeout. And after one, WebKit kept sending
  // requests to www.facebook.com down its old, dead connection until it gave
  // up on it, 44 s later (live checks): m.facebook.com, which the page
  // doesn't use, is asked at the same time on a connection of its own (no
  // CORS there, so only whether it answers counts).
  const answering = () => {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 5_000);
    const ask = { cache: 'no-store', credentials: 'omit', signal: timeout.signal };
    return Promise.any([
      fetch('/favicon.ico', ask).then((response) => response.ok || Promise.reject(new Error(`HTTP ${response.status}`))),
      fetch('https://m.facebook.com/favicon.ico', { ...ask, mode: 'no-cors' }),
    ])
      .then(
        () => true,
        () => false,
      )
      .finally(() => clearTimeout(timer));
  };
  // Whether the screen is on (recover.rs); if it can't be told, yes.
  const screenOn = () => invoke('screen_on').catch(() => true);
  // The open encrypted chat spins with no message of its own; every encrypted
  // chat in the list shows no last message.
  const openChatStuck = () =>
    /\/e2ee\/t\//.test(location.pathname) &&
    Boolean(document.querySelector?.('[role="main"] [role="log"] [data-visualcompletion="loading-state"]')) &&
    !document.querySelector?.('[role="main"] [data-message-id]');
  const openChatLoaded = () => /\/e2ee\/t\//.test(location.pathname) && Boolean(document.querySelector?.('[role="main"] [data-message-id]'));
  const encryptedChatsStuck = () => {
    const rows = [...(document.querySelectorAll?.('[role="navigation"] [role="grid"] a[href*="/e2ee/t/"]') ?? [])].filter(
      (row) => row.getBoundingClientRect().width > 0,
    );
    // A loaded row has the name, the last message and its time; a stuck one
    // the name alone (grey bars for the rest). By lines, not words: no
    // language's text is matched.
    return rows.length >= 3 && rows.every((row) => row.innerText.split('\n').filter((line) => line.trim()).length <= 1);
  };
  // When fMess last started again for stuck chats, until one shows its messages.
  const RESTARTED = 'fmess.restartedForChats';
  const restartedInVain = () => Date.now() - Number(localStorage.getItem(RESTARTED) || 0) < RECOVER.inVainMs;
  // Reloads for `reason` as soon as it may.
  const recover = (reason) => {
    if (recovering || window.opener) return;
    const last = lastRecovery();
    const chats = ['chats error', STUCK, HANGS].includes(reason);
    const again = chats ? RECOVER.chatsErrorAgainMs : RECOVER.againMs;
    const recent = last && Date.now() - last.at < again && (!chats || last.reason === reason);
    // Stuck: what holds them outlives reloads, so fMess starts again.
    const restart = reason === STUCK;
    if (restart && restartedInVain()) return;
    if (recent && !restart) {
      recoverNote(`not again so soon: ${reason}`);
      return;
    }
    recovering = true;
    recoverNote(reason);
    // Awake since when: the tries come every few seconds, so a longer gap
    // between two is a sleep, and the count starts again.
    let awakeSince = Date.now();
    let lastTry = awakeSince;
    const attempt = async () => {
      // They loaded after all, or someone went to another app: tick looks again.
      if (restart && !((openChatStuck() || encryptedChatsStuck()) && document.hasFocus())) {
        recoverNote('no longer stuck, or not in use');
        recovering = false;
        return;
      }
      const now = Date.now();
      if (now - lastTry > RECOVER.retryMs + 12_000) awakeSince = now;
      lastTry = now;
      const awakeFor = now - awakeSince;
      const awake =
        awakeFor >= RECOVER.steadyMs &&
        performance.now() >= RECOVER.settledMs &&
        (awakeFor >= RECOVER.darkMs || (await screenOn()));
      if (awake && !typing() && navigator.onLine !== false && (await answering())) {
        if (restart) {
          recoverNote('starting fMess again');
          localStorage.setItem(RESTARTED, Date.now());
          const started = await invoke('restart_for_stuck_chats', { reason }).catch(() => false);
          if (started) return;
          localStorage.removeItem(RESTARTED);
          if (recent) {
            recoverNote(`not again so soon: ${reason}`);
            recovering = false;
            return;
          }
        }
        recoverNote('reloading');
        try {
          sessionStorage.setItem('fmess.recovered', JSON.stringify({ at: Date.now(), reason }));
        } catch {}
        location.reload();
        return;
      }
      setTimeout(attempt, RECOVER.retryMs);
    };
    attempt();
  };
  if (!window.opener) {
    const last = lastRecovery();
    // At the time of the reload: a note made just before it is lost with the page.
    if (last && Date.now() - last.at < 60_000) window.__fmessErrors?.push(`recover: reloaded (${last.reason}) @${last.at}`);
    let lastTick = Date.now();
    // Since when Facebook has answered while a socket was down.
    let answeringSince = 0;
    // Since when every encrypted chat in the list has shown no last message,
    // and since when the open encrypted chat has spun with none of its own.
    let stuckSince = 0;
    let chatStuckSince = 0;
    // Looks at the open chat, and tells fMess's native side when Ctrl+R is to
    // start it again. At first too: the page before this one may have said so.
    let told = null;
    const look = (now = Date.now()) => {
      if (!openChatStuck() || navigator.onLine === false) chatStuckSince = 0;
      else chatStuckSince ||= now;
      if (openChatLoaded()) localStorage.removeItem(RESTARTED);
      const stuck = [stuckSince, chatStuckSince].some((since) => since && now - since >= RECOVER.askedMs);
      if (stuck === told) return;
      told = stuck;
      invoke('chats_stuck', { stuck }).catch(() => {});
    };
    setInterval(look, RECOVER.lookMs);
    const tick = async (now = Date.now()) => {
      const slept = now - lastTick - RECOVER.tickMs;
      lastTick = now;
      // Time asleep isn't time stuck.
      if (slept >= RECOVER.chatStuckMs) stuckSince = chatStuckSince = 0;
      if (!encryptedChatsStuck() || navigator.onLine === false) stuckSince = 0;
      else stuckSince ||= now;
      look(now);
      if (recovering) return;
      if (slept >= RECOVER.sleptMs) return recover(`slept ${Math.round(slept / 1000)} s`);
      const stuck = (stuckSince && now - stuckSince >= RECOVER.stuckMs) || (chatStuckSince && now - chatStuckSince >= RECOVER.chatStuckMs);
      if (stuck && document.hasFocus() && !restartedInVain()) return recover(STUCK);
      const dead = deadSockets(now);
      if (!dead.length || !(await answering())) {
        answeringSince = 0;
        return;
      }
      answeringSince ||= now;
      if (now - answeringSince >= RECOVER.downMs) recover(`down: ${dead.join(', ')}`);
    };
    setInterval(tick, RECOVER.tickMs);
    // Messenger's own word that the encrypted chats' worker hangs: its calls
    // to it time out while it is there and connected. Twice in two minutes.
    let workerHangs = [];
    window.addEventListener('unhandledrejection', (event) => {
      if (!/shared_exists_and_connected/.test(String(event.reason?.message ?? event.reason))) return;
      const now = Date.now();
      workerHangs = workerHangs.filter((at) => now - at < 2 * 60_000).concat(now);
      if (workerHangs.length >= 2 && !recovering) recover(HANGS);
    });
    // Probes: a tick as if the computer had slept, and the sockets' state.
    if (window.__fmessDebug) {
      window.__fmessCheckAwake = tick;
      window.__fmessGatewaySockets = () => Object.fromEntries([...gatewaySockets].map(([kind, entry]) => [kind, { open: entry.open, worked: entry.worked, since: entry.since }]));
    }
  }

