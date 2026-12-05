// The bar that asks again while the account is not protected: at the top, above the rooms,
// with the button that opens the Protect dialog. "Later" is quiet for a week. Not shown when
// this build cannot protect yet (the protocol level), when the device is not the original one
// (a linked or protected device has no key to give up), or before there is a room to lose.
import { REPLACE_LEVEL } from '../crypto/chain.js';
import { PROTOCOL } from '../version.js';
import { h } from './dom.js';
import { t } from './i18n.js';

const CHECK_MS = 6 * 3_600_000;
const LATER_MS = 7 * 24 * 3_600_000;
const KEY = 'protectask'; // { later: no asking before this time }

export class ProtectBar {
  constructor(ui) {
    this.ui = ui;
    this.node = h('div', { class: 'update-bar', role: 'status', hidden: true });
  }

  start() {
    this.check();
    const timer = setInterval(() => this.check(), CHECK_MS);
    timer.unref?.();
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.check(); });
  }

  async check() {
    const { model, opts } = this.ui;
    const now = opts.now?.() ?? Date.now();
    let show = false;
    try {
      const note = (await model.kv.get(KEY)) ?? {};
      show = !model.identity.cert && model.rooms.size > 0 && now >= (note.later ?? 0)
        && (opts.protectLevel ?? REPLACE_LEVEL) <= PROTOCOL;
    } catch { /* trouble with the store: no nagging on top of it */ }
    this.node.hidden = !show;
    if (!show) return;
    this.node.replaceChildren(
      h('span', {}, t('protectBarText')),
      h('button', { class: 'primary', onclick: () => this.ui.settingsDialogs.open('devices') },
        t('protectBarNow')),
      h('button', { class: 'ghost', onclick: async () => {
        await model.kv.put(KEY, { later: now + LATER_MS });
        this.check();
      } }, t('backupBarLater')),
    );
  }
}
