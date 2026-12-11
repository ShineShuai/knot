// All DOM for the app. State lives in AppModel/Room; this file only renders it
// and forwards user actions. Layout: room list (rail) | active room (stage) | dialogs.
// The page keeps the room list, the stage and the unread bookkeeping; the rest has its own
// module: the message box (composer.js), messages (messages.js), image cards
// (image-cards.js) and the dialogs (dialog-kit.js, room-dialogs.js, join-dialogs.js,
// settings-dialogs.js and the settings pages).
import { authorIdOf } from '../chat/envelope.js';
import { searchLog } from '../chat/search.js';
import { plain } from '../util/text.js';
import { h, throttled } from './dom.js';
import { AT, peerEntries, peerLabel, stateHelp, stateName } from './alias.js';
import { setLanguage, t } from './i18n.js';
import { VERSION } from '../version.js';
import { buildInfo, versionLabel } from '../build.js';
import { dragHasFiles } from './attach.js';
import { BackupBar } from './backup-bar.js';
import { JoinFlow, waitPanel } from './join-flow.js';
import { ResetFlow } from './move-flow.js';
import { RemoveFlow } from './remove-device.js';
import { ProtectBar } from './protect-bar.js';
import { CallPanel } from './call-view.js';
import { Composer } from './composer.js';
import { DialogKit } from './dialog-kit.js';
import { ImageCards } from './image-cards.js';
import { JoinDialogs } from './join-dialogs.js';
import { Messages } from './messages.js';
import { Notifier } from './notifier.js';
import { holdToReveal } from './reveal.js';
import { RoomDialogs } from './room-dialogs.js';
import { RoomSettings } from './room-settings.js';
import { SettingsDialogs } from './settings-dialogs.js';

/** `opts`: `updates` (an UpdateWatcher), `notifierEnv` (tests): optional. */
export const mountUi = (root, model, opts) => new Ui(root, model, opts).start();

class Ui {
  #current = null;      // active Room
  #offStage = [];       // unsubscribers for the active room
  #titleEl = null;      // the name above the conversation, kept up to date
  #watched = new Set(); // rooms whose 'peers' events refresh the rail
  #updateReady = false; // a newer version of the app has been published
  #ownerEvents = new WeakSet(); // rooms whose owner events we already listen to

  constructor(root, model, opts = {}) {
    this.root = root;
    this.model = model;
    this.opts = opts;
    this.composer = new Composer(this);
    this.messages = new Messages(this);
    this.images = new ImageCards(this);
    this.roomDialogs = new RoomDialogs(this);
    this.roomSettings = new RoomSettings(this);
    this.joinDialogs = new JoinDialogs(this);
    this.settingsDialogs = new SettingsDialogs(this);
    this.notifier = new Notifier({
      settings: model.settings, env: opts.notifierEnv,
      isActive: (room) => room === this.#current && this.#viewing(),
      open: (id) => this.#openRoom(id),
    });
  }

  /** The room on the stage (null: the room list is showing). */
  get current() { return this.#current; }

  start() {
    this.rail = h('aside', { class: 'rail' });
    this.stage = h('main', { class: 'stage' });
    this.toast = h('div', { class: 'toast', role: 'status', popover: 'manual' });
    this.dialog = h('dialog');
    this.kit = new DialogKit(this.dialog);
    this.shell = h('div', { class: 'shell', 'data-view': 'rooms' }, this.rail, this.stage);
    this.callPanel = new CallPanel({
      notify: (text) => this.notify(text),
      openChat: (room) => (room === this.#current ? this.#markViewed() : this.select(room)),
      onMode: (mode) => { this.shell.dataset.call = mode; this.#markViewed(); },
      speaking: this.opts.speaking,
    });
    this.updateBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.folderBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.backupBar = new BackupBar(this);
    this.protectBar = new ProtectBar(this);
    this.restoredBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.joinedBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.replacedBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.moveBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.endedBar = h('div', { class: 'update-bar', role: 'status', hidden: true });
    this.root.replaceChildren(
      this.updateBar, this.folderBar, this.restoredBar, this.joinedBar, this.replacedBar,
      this.moveBar, this.endedBar, this.backupBar.node,
      this.protectBar.node, this.shell,
      this.callPanel.element, this.toast, this.dialog,
    );
    this.opts.updates?.on('update', () => { this.#updateReady = true; this.#drawUpdateBar(); });
    this.opts.folder?.on('state', () => this.#drawFolderBar());
    this.model.on('restored', () => this.#drawRestoredBar());
    this.model.on('joined', () => this.#drawJoinedBar());
    this.model.on('chain', () => { this.#drawReplacedBar(); this.#drawEndedBar(); });
    this.model.on('move', () => this.#drawMoveBar());
    this.model.on('rotation', ({ waiting }) => {
      if (!waiting.length) return;
      this.notify(t('rotationWaiting', { names: waiting.map(plain).join(', ') }));
    });
    this.model.on('join', (status) => { // a device that joined: waiting, replaced, let in
      if (status === 'granted') this.notify(t('joinGranted'));
      if (!this.#current) this.renderStage();
    });
    globalThis.navigator?.serviceWorker?.addEventListener?.( // a clicked notification
      'message', (e) => e.data?.knot === 'open-room' && this.#openRoom(e.data.room),
    );
    document.addEventListener('visibilitychange', () => this.#markViewed());
    window.addEventListener('focus', () => this.#markViewed());
    this.model.on('rooms', () => {
      if (this.#current && !this.model.rooms.has(this.#current.id)) { // left on another device
        this.images.disposeRoom(this.#current.id);
        this.composer.forget(this.#current);
        this.select(null);
      }
      this.#renderRail();
      this.#watchRooms();
    });
    this.model.on('unlinked', () => { // left or withdrawn: start over as a device of its own
      this.notify(t('unlinkedNotice'));
      setTimeout(() => globalThis.location?.reload?.(), 2500);
    });
    this.model.on('prefs', (room) => { // a room was muted, or named, on one of our devices
      this.#refreshUnread();
      this.#retitle(room);
    });
    this.model.on('settings', (keys) => { // another device of ours changed them
      if (!keys.includes('language')) return;
      setLanguage(this.model.settings.language);
      this.relocalize();
    });
    this.#watchRooms();
    const failed = this.model.loadErrors ?? []; // rooms that did not open at start
    if (failed.length) {
      this.notify(t('roomsFailed', { names: failed.map((f) => f.label).join(', ') }));
    }
    document.addEventListener('paste', (e) => this.composer.onPaste(e));
    for (const type of ['dragover', 'drop']) { // a file dropped beside the chat must not open
      window.addEventListener(type, (e) => dragHasFiles(e) && e.preventDefault());
    }
    this.#renderRail();
    this.renderStage();
    this.#drawUpdateBar();
    this.#drawFolderBar();
    this.#drawRestoredBar();
    this.#drawJoinedBar();
    this.#drawReplacedBar();
    this.#drawMoveBar();
    this.#drawEndedBar();
    this.backupBar.start();
    this.protectBar.start();
    return this;
  }

  // ---- unread, updates ------------------------------------------------------------------

  /** On screen right now: the page is visible and has the focus, and a full-screen call is
   *  not covering the conversation. */
  #viewing() {
    return document.hidden !== true && (document.hasFocus?.() ?? true)
      && !this.callPanel.covers(this.#current);
  }

  /** The room in view counts as read. */
  #markViewed() {
    if (this.#current && this.#viewing()) this.#current.markRead();
  }

  /** The original device withdrew this device. */
  async #onUnlinked() {
    if (this.model.isLinked) await this.model.forgetLinking();
  }

  #openRoom(id) {
    const room = this.model.rooms.get(id);
    if (!room) return;
    window.focus?.();
    this.select(room);
  }

  /** Unread counts: in the room list, in the tab title and on the installed app's icon. */
  #refreshUnread() {
    const total = [...this.model.rooms.values()]
      .reduce((sum, room) => sum + (room.muted ? 0 : room.unread), 0);
    document.title = total ? `(${total}) knot` : 'knot';
    const badge = total ? navigator.setAppBadge?.(total) : navigator.clearAppBadge?.();
    badge?.catch?.(() => {}); // not every installed app may show a badge
    this.#renderRail();
  }

  #drawUpdateBar() {
    this.updateBar.hidden = !this.#updateReady;
    this.updateBar.replaceChildren(
      h('span', {}, t('updateAvailable')),
      h('button', { class: 'primary', onclick: () => this.#reload() }, t('updateReload')),
      h('button', {
        class: 'ghost', title: t('close'), 'aria-label': t('close'),
        onclick: () => { this.updateBar.hidden = true; },
      }, '×'),
    );
  }

  /** The folder backup needs a click to go on (the browser asks again after a restart), or
   *  failed: said at the top, with the button that fixes it, not only inside Settings. */
  #drawFolderBar() {
    const { folder } = this.opts;
    const asking = folder?.state === 'needs_permission';
    this.folderBar.hidden = !(asking || folder?.state === 'error');
    if (this.folderBar.hidden) return;
    const text = asking ? t('folderPausedBar', { name: folder.name })
      : t('folderFailedBar', { why: folder.error });
    this.folderBar.replaceChildren(h('span', {}, text), h('button', {
      class: 'primary',
      onclick: asking ? () => folder.allow() : () => this.settingsDialogs.open('data'),
    }, t(asking ? 'folderAllow' : 'settings')));
  }

  /** A device joined with the recovery code: said until the person acknowledges it, with the
   *  way to cancel the code (any device can, the main one may be the lost one). */
  #drawRestoredBar() {
    const { model } = this;
    const notices = model.restoredNotices;
    this.restoredBar.hidden = !notices.length;
    if (!notices.length) return;
    const names = notices.map((d) => d.name).join(', ');
    this.restoredBar.replaceChildren(
      h('span', {}, t('restoredBar', { names })),
      h('button', { onclick: () => this.settingsDialogs.devices() }, t('restoredBarOpen')),
      h('button', { class: 'ghost', onclick: () => model.dismissRestored() }, t('restoredBarOk')),
      h('button', { class: 'ghost', onclick: async () => {
        if (!confirm(t('recoveryCancelConfirm'))) return;
        for (const q of new Set(notices.map((d) => d.q))) await model.cancelRecovery(q);
        this.notify(t('recoveryCancelled'));
      } }, t('restoredBarCancel')),
    );
  }

  /** A device joined with the safety code: said until the person acknowledges it (design D14).
   *  One device can be removed from here; for more, the device list. */
  #drawJoinedBar() {
    const { model } = this;
    const notices = model.joinedNotices;
    this.joinedBar.hidden = !notices.length;
    if (!notices.length) return;
    const names = notices.map((d) => plain(d.name)).join(', ');
    this.joinedBar.replaceChildren(
      h('span', {}, t('joinedBar', { names })),
      h('button', { onclick: () => this.settingsDialogs.devices() }, t('joinedBarOpen')),
      h('button', { class: 'ghost', onclick: () => model.dismissJoined() }, t('joinedBarOk')),
      ...(notices.length === 1 ? [h('button', {
        class: 'ghost', onclick: () => new RemoveFlow(this).open(notices[0]),
      }, t('joinedBarRemove'))] : []),
    );
  }

  /** From the 4th replacement of the safety code on, a bar that stays (design D20): each
   *  replacement leaves an old sheet, and the way out is a new account. */
  #drawReplacedBar() {
    const made = this.model.replacementsMade;
    this.replacedBar.hidden = made < 4;
    if (made < 4) return;
    this.replacedBar.replaceChildren(
      h('span', {}, t('replacedBar', { n: made })),
      h('button', { onclick: () => this.settingsDialogs.devices() }, t('joinedBarOpen')),
    );
  }

  /** After the reset of a Move: what to do next, until the person says it is done. */
  #drawMoveBar() {
    const move = this.model.moveState;
    this.moveBar.hidden = !move;
    if (!move) return;
    const giveUp = h('button', { class: 'ghost', onclick: async () => {
      if (confirm(t('moveBarGiveUpConfirm'))) await this.model.finishMove();
    } }, t('moveBarGiveUp'));
    this.moveBar.replaceChildren(
      ...(move.step === 'join' ? [
        h('span', {}, t('moveBarJoin')),
        h('button', {
          onclick: () => new JoinFlow(this).open({ first: true, proof: move.proof.join('\n') }),
        }, t('moveBarJoinGo')),
      ] : [
        h('span', {}, t('moveBarRestore')),
        h('button', { onclick: () => this.settingsDialogs.open('data') }, t('moveBarRestoreGo')),
        h('button', { class: 'ghost', onclick: () => this.model.finishMove() }, t('moveBarDone')),
      ]),
      giveUp,
    );
  }

  /** The account was closed (a Move on another device): this device cannot write as it. */
  #drawEndedBar() {
    const ended = this.model.accountEnded;
    this.endedBar.hidden = !ended;
    if (!ended) return;
    this.endedBar.replaceChildren(
      h('span', {}, t('endedBar')),
      h('button', { onclick: () => this.settingsDialogs.open('data') }, t('endedBarBackup')),
      h('button', { onclick: () => new ResetFlow(this).open() }, t('endedBarReset')),
    );
  }

  #reload() {
    const calling = [...this.model.rooms.values()].some((room) => room.call.joined);
    if (calling && !confirm(t('updateEndsCall'))) return;
    location.reload();
  }

  /** Owner events that matter wherever the user currently is. */
  #watchRooms() {
    for (const room of this.model.rooms.values()) {
      if (this.#ownerEvents.has(room)) continue;
      this.#ownerEvents.add(room);
      let asking = room.joinRequests.length;
      room.on('requests', () => { // only a new request is news, not another one being answered
        const last = room.joinRequests.at(-1);
        const news = room.joinRequests.length > asking;
        asking = room.joinRequests.length;
        if (news && last) {
          this.notify(t('joinRequestFrom', { name: plain(last.name), greeting: last.greeting }));
        }
      });
      room.on('roster', () => { // the original device offers it: two owner devices would each make one
        if (room.isOwner && !room.identity.cert) this.roomDialogs.ensureRecovery(room);
      });
      room.call.on('change', () => this.callPanel.sync(room));
      room.call.on('alone', () => this.notify(t('callAlone', { room: room.title })));
      room.on('unread', () => this.#refreshUnread());
      room.on('unlinked', () => this.#onUnlinked());
      this.notifier.watch(room);
      room.on('removed', () => {
        this.notify(t('removedBanner'));
        if (room === this.#current) this.renderStage();
      });
    }
  }

  select(room) {
    this.#current = room;
    this.shell.dataset.view = room ? 'chat' : 'rooms';
    this.renderStage();
    this.#markViewed();
    this.#refreshUnread();
  }

  /** The language changed: redraw everything on screen in the new one. */
  relocalize() {
    this.images.disposeAll(); // their labels are baked in
    this.#renderRail();
    this.renderStage();
    this.callPanel.relabel();
    this.#drawUpdateBar();
  }

  notify(text) {
    this.toast.textContent = text;
    this.toast.classList.add('show');
    // A modal dialog hides everything outside it; the top layer puts the toast above it (shown
    // again each time, so it also lands above a dialog opened after the last notice).
    try { this.toast.hidePopover?.(); } catch { /* not showing */ }
    try { this.toast.showPopover?.(); } catch { /* browser without popovers */ }
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toast.classList.remove('show'), 4500);
  }

  /** A link or code from the address bar: open the Join dialog with it. */
  openJoin(prefill) { this.joinDialogs.open(prefill); }

  // ---- rail: room list ---------------------------------------------------------------

  #renderRail() {
    const rooms = [...this.model.rooms.values()];
    const version = versionLabel(VERSION, buildInfo(globalThis.document ?? null));
    for (const room of rooms) {
      if (this.#watched.has(room)) continue;
      this.#watched.add(room);
      room.on('peers', () => this.#renderRail());
    }
    const items = rooms.map((room) => {
      const direct = peerEntries(room.peerList).filter((e) => e.state === 'p2p').length;
      const unread = room.unread;
      return h('li', {},
        h('button', { class: 'room-item', 'aria-current': room === this.#current ? 'true'
          : null, onclick: () => this.select(room) },
          h('span', { class: unread ? 'room-name new' : 'room-name' },
            room.title || t('roomDefault')),
          room.muted ? h('span', { class: 'muted-mark', title: t('mutePref') }, '🔕') : null,
          unread ? h('span', {
            class: 'unread', title: t('unread', { n: unread }),
            'aria-label': t('unread', { n: unread }),
          }, unread > 99 ? '99+' : String(unread)) : null,
          h(
            'span',
            { class: direct ? 'dot on' : 'dot', title: t('direct') },
            direct ? String(direct) : '',
          )));
    });
    this.rail.replaceChildren(
      h(
        'header',
        {},
        h('h1', {}, 'knot', h('small', { class: 'version' }, version)),
        h('button', { class: 'ghost', onclick: () => this.settingsDialogs.open() }, t('settings')),
      ),
      h('ul', { class: 'rooms' }, items),
      h('footer', {},
        h('button', { class: 'primary', onclick: () => this.roomDialogs.newRoom() }, t('newRoom')),
        h('button', { onclick: () => this.joinDialogs.open() }, t('joinRoom'))),
    );
  }








  // ---- stage: active room ------------------------------------------------------------------


  // ---- stage: active room ------------------------------------------------------------------

  renderStage() {
    this.#offStage.splice(0).forEach((off) => off());
    this.images.reset();
    this.composer.reset();
    this.messages.reset();
    const room = this.#current;
    if (!room && this.model.awaitingGrant) { // joined; nothing here until a device lets it in
      this.stage.replaceChildren(waitPanel(this));
      return;
    }
    if (!room) {
      this.stage.replaceChildren(
        h('div', { class: 'empty' }, h('h2', {}, t('noRoomTitle')), h('p', {}, t('noRoomHelp')),
          this.model.isLinked ? null : h('p', {}, t('noRoomLink'), ' ',
            h('button', { onclick: () => this.settingsDialogs.devices() }, t('linkThis'))),
          this.model.canJoin ? h('p', {}, t('noRoomJoin'), ' ',
            h('button', { onclick: () => new JoinFlow(this).open() }, t('joinStart'))) : null,
          h('p', {}, t('noRoomIdentity'), ' ',
            h('button', { onclick: () => this.settingsDialogs.devices() }, t('restoreIdentity'))),
          h('p', {}, t('noRoomRestore'), ' ',
            h('button', { onclick: () => this.settingsDialogs.open('data') },
              t('restoreFromBackup')))),
      );
      return;
    }
    const peers = h('ul', { class: 'peers', title: t('connHint') });
    const conn = h('div', { class: 'conninfo', hidden: true, role: 'status' });
    const brokers = h('span', { class: 'brokers' });
    const searchInput = h('input', {
      type: 'text', placeholder: t('search'), 'aria-label': t('search'),
    });
    const searchCount = h('span', { class: 'search-count' });
    const searchBar = h('div', { class: 'searchbar', hidden: true },
      searchInput, searchCount,
      h('button', {
        class: 'ghost', title: t('searchClose'), 'aria-label': t('searchClose'),
        onclick: () => closeSearch(),
      }, '×'));
    let query = '';   // what the search box holds: while it is not empty, only hits are shown
    let shown = 300;  // how many of the newest messages the log shows
    const callButtons = h('span', { class: 'call-buttons' });
    const callBanner = h('div', { class: 'call-banner', hidden: true, role: 'status' });
    // (not `conninfo`: that is the hold-to-reveal panel above, and tests look it up by class)
    const waiting = h('div', { class: 'waiting', hidden: true, role: 'status' });
    const drawWaiting = () => {
      const n = room.pendingCount;
      waiting.hidden = !n;
      waiting.textContent = n ? [
        t('waitingMembers', { n }),
        room.isStaff && t('waitingAsOwner'),
        room.roster && !room.isStaff && !room.ownerOnline
          && t('waitingOwner', { owner: plain(room.ownerName) }),
      ].filter(Boolean).join(' ') : '';
    };
    // Members whose app is older or newer than ours: say so, rather than fail without a word.
    const appNote = h('div', { class: 'appnote', hidden: true, role: 'status' });
    const drawAppNote = () => {
      const { older, newer } = room.appGaps;
      const names = (list) => list.map(plain).join(', ');
      appNote.textContent = [
        room.unadmitted && t('notAdmitted', { owner: plain(room.ownerName) }),
        older.length && t('appOlder', { names: names(older) }),
        newer.length && t('appNewer', { names: names(newer) }),
      ].filter(Boolean).join(' ');
      appNote.hidden = !appNote.textContent;
    };
    const log = h('ol', { class: 'log', 'aria-live': 'polite' });
    /** Run `change`, and keep the newest messages in view if that is where we were. */
    const keepBottom = (change) => {
      const stick = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      change();
      if (stick) log.scrollTop = log.scrollHeight;
    };

    const drawPeers = () => {
      const entries = peerEntries(room.peerList, room.selfRow).map((e) => {
        const title = [e.title, e.help].filter(Boolean).join('\n'); // digits, then meanings
        if (e.parts.length === 1) { // one connection: the whole entry has its colour
          const cls = `peer ${e.mine ? 'me ' : ''}${e.state}`;
          return h('li', { class: cls, title }, e.text);
        }
        const segments = e.parts.flatMap((p, i) => [
          i ? ' | ' : '', h('span', { class: `seg ${p.state}` }, p.text),
        ]);
        return h('li', { class: `peer group${e.mine ? ' me' : ''}`, title },
          h('span', { class: 'who' }, `${e.name}${AT}`), ...segments);
      });
      const legend = h('li', { class: 'legend' }, h('button', {
        class: 'ghost', title: t('connHelpTitle'), 'aria-label': t('connHelpTitle'),
        onclick: () => this.#connHelp(),
      }, '?'));
      peers.replaceChildren(...entries, legend);
    };
    const drawLog = (stickToBottom = false) => {
      const nearBottom = stickToBottom || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      const hits = query ? searchLog(room, query) : null;
      searchCount.textContent = hits ? t(hits.length ? 'searchCount' : 'searchNone',
        { n: hits.length }) : '';
      const opts = hits ? { onShow: (env) => showInChat(env) } : {};
      log.replaceChildren(
        ...(hits ?? room.log.timeline().slice(-shown)).map(
          (env) => this.messages.render(room, env, () => drawLog(), opts),
        )
      );
      if (nearBottom) log.scrollTop = log.scrollHeight;
    };
    const closeSearch = () => {
      query = '';
      searchInput.value = '';
      searchBar.hidden = true;
      drawLog(true);
    };
    const toggleSearch = () => {
      if (!searchBar.hidden) return closeSearch();
      searchBar.hidden = false;
      return searchInput.focus();
    };
    /** Leave the search and scroll to the message in the conversation. */
    const showInChat = (env) => {
      shown = Infinity;
      closeSearch();
      this.messages.jumpTo(env.id);
    };
    searchInput.addEventListener('input', () => {
      query = searchInput.value.trim();
      drawLog(true);
    });
    searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSearch(); });
    const drawBrokers = (s = room.settings.brokersEnabled
      ? { connected: 0, total: room.settings.brokers.length } : null) => {
      brokers.textContent = s ? t('brokers', { n: s.connected, m: s.total }) : '';
    };
    const drawCall = () => {
      const { call } = room;
      const canStart = call.supported && !call.joined && !room.removed && room.rules.calls;
      callButtons.replaceChildren(...(canStart ? [
        this.#iconButton('📞', t('callAudio'), () => this.#startCall(room, false)),
        this.#iconButton('🎥', t('callVideo'), () => this.#startCall(room, true)),
      ] : []));
      const others = call.joined ? [] : [...call.members.keys()].map((id) => peerLabel(room, id));
      callBanner.hidden = !others.length;
      callBanner.replaceChildren(...(others.length ? [
        h('span', { class: 'call-names' }, t('callInCall', { names: others.join(', ') })),
        canStart ? h('button', {
          class: 'primary', onclick: () => this.#startCall(room, false),
        }, t('callJoin')) : null,
      ] : []));
    };
    this.#offStage.push(room.call.on('change', drawCall));
    const composer = this.composer.mount(room, { keepBottom, drawLog });

    const title = h('h2', {}, room.title || t('roomDefault'));
    this.#titleEl = title;
    // One button for everything about the room; the owner sees how many are waiting to get in.
    const gear = h('button', {
      title: t('roomSettings'), 'aria-label': t('roomSettings'),
      onclick: () => this.roomSettings.open(room),
    });
    const drawGear = () => {
      const open = room.isStaff ? room.joinRequests.length + room.waitingSenders.length : 0;
      gear.replaceChildren('⚙', ...(open ? [' ', h('em', { class: 'count' }, String(open))]
        : []));
    };
    drawGear();
    this.#offStage.push(room.on('requests', drawGear), room.on('roster', drawGear),
      room.on('pending', drawGear));

    this.stage.replaceChildren(
      h('header', { class: 'stage-head' },
        h('button', { class: 'ghost back', onclick: () => this.select(null) }, t('rooms')),
        title,
        this.#iconButton('🔍', t('search'), toggleSearch),
        brokers,
        callButtons,
        h('button', { onclick: () => this.roomDialogs.invite(room) }, t('invite')),
        gear),
      callBanner, searchBar, peers, conn, waiting, appNote, log, composer.quoteBar, composer.chips,
      composer.bar,
    );

    // A batch of messages (history catching up) redraws the log a few times, not once each;
    // what we did ourselves shows at once.
    const draw = () => { drawLog(); this.#markViewed(); };
    const redraw = throttled(draw, 80);
    this.#offStage.push(
      redraw.cancel,
      room.on('message', (env) => {
        if (!env || !room.isMine(authorIdOf(env))) return redraw();
        redraw.cancel();
        return draw();
      }),
      room.on('peers', () => { drawPeers(); drawAppNote(); }),
      room.on('pending', drawWaiting),
      room.on('peers', drawWaiting), // the owner may have come or gone
      room.on('delivery', redraw),
      room.on('files', () => drawLog()), // image previews start or wait with the transfers
      room.on('policy', () => { // the owner changed the rules
        composer.drawRules();
        drawCall();
        this.#retitle(room);
        this.#refreshUnread();
      }),
      room.on('brokers', () => { drawBrokers(); drawPeers(); }),
      holdToReveal(room, peers, conn));
    drawPeers(); drawBrokers(); drawLog(true); drawCall(); drawWaiting(); drawAppNote();
    composer.draw();
  }

  /** What the connection types in the bar mean. */
  #connHelp() {
    const item = (term, text) => [h('dt', {}, term), h('dd', {}, text)];
    this.kit.open(t('connHelpTitle'),
      h('p', {}, t('connHelpIntro')),
      h('dl', { class: 'help' },
        ...item(t('you'), t('helpYou')),
        ...['p2p', 'relay', 'seen', 'connecting', 'offline']
          .flatMap((state) => item(stateName(state), stateHelp(state))),
        ...item(t('deviceThis'), t('helpThisDevice')),
        ...item('@', t('helpAt'))));
  }

  /** Show a room's current name (the person's own, the owner's, or the first) where it is shown. */
  #retitle(room) {
    if (room === this.#current && this.#titleEl) {
      this.#titleEl.textContent = room.title || t('roomDefault');
    }
  }

  #iconButton(glyph, label, onclick) {
    return h('button', { class: 'ghost icon', title: label, 'aria-label': label, onclick }, glyph);
  }

  /** One call at a time: starting one here ends the call in any other room. */
  async #startCall(room, video) {
    try {
      for (const other of this.model.rooms.values()) if (other !== room) other.call.leave();
      const got = await room.call.join({ video });
      if (!got.audio) this.notify(t('callNoMic'));
      else if (video && !got.video) this.notify(t('callNoCam'));
    } catch (err) { this.notify(err.message); }
  }











  // ---- linked devices ---------------------------------------------------------------------




  // ---- export ---------------------------------------------------------------------------------




  // ---- image cards ----------------------------------------------------------------------------












  // ---- dialogs ---------------------------------------------------------------------------------












}
