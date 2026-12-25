  // The Dock badge counts the newest chats that are unread, muted ones left out
  // (see countUnreadChats); the page title counts Facebook's own notifications
  // instead.
  let lastUnread = -1;
  // They are counted again only after a change: a message came in, a chat was
  // read or muted. Messenger's copy says so, also while the list is out of
  // sight (a narrow window, a search, the archive); the list says so too, in
  // case that copy can't be read.
  let watchingChats = false;
  const watchChats = async () => {
    const messenger = await messengerChats();
    if (!messenger || watchingChats) return;
    const { ReQL, threads } = messenger;
    try {
      ReQL.fromTableAscending(threads).subscribe(() => {
        listChanged = true;
      });
      watchingChats = true;
    } catch {}
  };
  let watchedList = null;
  let listChanged = true;
  let counting = false;
  const listWatcher = new MutationObserver(() => {
    listChanged = true;
  });
  setInterval(async () => {
    if (onChatsPage()) startNews();
    // Wait until scrolling stops.
    if (counting || !onChatsPage() || performance.now() - lastScrollAt < 1000) return;
    const list = document.querySelector('[role="grid"] [role="row"] a[href*="/messages/"]')?.closest('[role="grid"]') ?? null;
    if (list !== watchedList) {
      listWatcher.disconnect();
      if (list) listWatcher.observe(list, { subtree: true, childList: true, characterData: true, attributes: true });
      watchedList = list;
      listChanged = true;
    }
    if (!listChanged) return;
    listChanged = false;
    counting = true;
    let count;
    try {
      if (!watchingChats) await watchChats();
      count = await countUnreadChats();
    } finally {
      counting = false;
    }
    if (count === lastUnread) return;
    lastUnread = count;
    // A theme can show it (attr(data-fmess-unread)).
    if (count) document.documentElement.setAttribute('data-fmess-unread', count);
    else document.documentElement.removeAttribute('data-fmess-unread');
    invoke('set_unread_count', { count }).catch(() => {});
  }, 2000);
