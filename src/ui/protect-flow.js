// Protect the account (design 5.1), as the person sees it: what it does, a passphrase typed twice
// with an advisory meter (or none, after a warning), the devices that stay valid, and then the
// sheet with the safety code, which is shown once. The work is `model.protectAccount`.
import { REPLACE_LEVEL } from '../crypto/chain.js';
import { passphraseHint, passphraseOk } from '../crypto/safety-code.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { printSheet } from './print-sheet.js';

const HINTS = { weak: 'protectHintWeak', ok: 'protectHintOk', good: 'protectHintGood' };

/** The protocol level Protect needs (tests lower it: `opts.protectLevel`). */
export const protectLevel = (ui) => ui.opts.protectLevel ?? REPLACE_LEVEL;

/** What stands in the way of Protect, as texts: this device is too old, or other devices that
 *  are to stay valid are old or have not been seen yet (`gate`: see `AppModel.replaceGate`). */
export function gateNotes(model, gate) {
  const rows = model.deviceRows();
  const self = rows.find((row) => row.self);
  if (gate.behind.includes(self.pub) || gate.unknown.includes(self.pub)) {
    return [t('protectNeedsUpdate')];
  }
  const names = (pubs) => pubs.map((pub) => {
    const row = rows.find((r) => r.pub === pub);
    return row.alias || pub.slice(0, 6);
  }).join(', ');
  return [
    gate.behind.length && t('protectOldDevices', { names: names(gate.behind) }),
    gate.unknown.length && t('protectUnknownDevices', { names: names(gate.unknown) }),
  ].filter(Boolean);
}

export class ProtectFlow {
  constructor(ui) { this.ui = ui; }

  /** Step 1: the explanation, the passphrase, the devices to keep. */
  open() {
    const { model, kit } = this.ui;
    const level = protectLevel(this.ui);
    const others = model.deviceRows().filter((row) => !row.self);
    const self = model.deviceRows().find((row) => row.self);
    const typed = (label) => h('input', {
      type: 'password', autocomplete: 'new-password', autocapitalize: 'off', autocorrect: 'off',
      spellcheck: 'false', 'aria-label': label,
    });
    const [pass, again] = [typed(t('protectPassLabel')), typed(t('protectPassAgain'))];
    const none = h('input', { type: 'checkbox' });
    const meter = h('p', { class: 'muted passphrase-hint' });
    const keeps = others.map((row) => ({
      row, box: h('input', { type: 'checkbox', checked: true }),
    }));
    const notes = h('div', { class: 'protect-notes' });
    const go = h('button', { class: 'primary' }, t('protectGo'));
    const kept = () => keeps.filter(({ box }) => box.checked).map(({ row }) => row.pub);

    const refresh = () => {
      pass.disabled = again.disabled = none.checked;
      const { level: how } = passphraseHint(pass.value);
      meter.textContent = none.checked || !HINTS[how] ? '' : t(HINTS[how]);
      const gate = model.replaceGate({ keep: [...kept(), self.pub], level });
      const said = gateNotes(model, gate).map((text) => h('p', { class: 'warn' }, text));
      notes.replaceChildren(...said);
      go.disabled = !gate.ok;
    };
    for (const el of [pass, again, none, ...keeps.map(({ box }) => box)]) {
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', refresh);
    }

    go.onclick = async () => {
      const passphrase = none.checked ? null : pass.value;
      const notify = (text) => this.ui.notify(text);
      if (passphrase !== null && !passphraseOk(passphrase)) return notify(t('protectPassShort'));
      if (passphrase !== null && passphrase !== again.value) return notify(t('protectPassDiffer'));
      if (passphrase === null && !confirm(t('protectNoPassWarn'))) return null;
      if (!confirm(t('protectConfirm'))) return null;
      go.disabled = true;
      try {
        const result = await model.protectAccount({ passphrase, keep: kept(), level });
        return this.sheet(result, passphrase !== null);
      } catch (err) {
        this.ui.notify(t('protectFailed', { why: err.message }));
        return refresh();
      }
    };

    kit.open(t('protectTitle'),
      h('p', {}, t('protectExplain')),
      h('label', {}, t('protectPassLabel'), pass),
      h('label', {}, t('protectPassAgain'), again),
      meter,
      h('label', { class: 'check' }, none, ' ', t('protectNoPass')),
      h('h3', {}, t('protectKeepTitle')),
      h('p', { class: 'muted' }, keeps.length ? t('protectKeepHelp') : t('protectKeepNone')),
      h('ul', { class: 'devices-list' }, ...keeps.map(({ row, box }) => h('li', {},
        h('label', { class: 'check' }, box, ' ', row.alias || row.pub.slice(0, 6))))),
      notes,
      h('div', { class: 'actions dialog-footer' }, go, h('button', {
        onclick: () => this.ui.settingsDialogs.open('devices'),
      }, t('cancel'))));
    refresh();
  }

  /** Step 2: the safety sheet. It is the only time the code is shown, so leaving asks first, and
   *  the device restarts when it closes after Protect (the key it held is gone; `restart`: false
   *  for Replace, which keeps this device's key). `note`: one more paragraph for the top. */
  sheet({ code, proof, member }, passphrase, { restart = true, note = null } = {}) {
    const { kit } = this.ui;
    const saved = h('input', { type: 'checkbox' });
    const footer = kit.footer({
      save: t('protectDone'), onSave: () => kit.dialog.close(), cancel: t('close'),
    });
    footer.primary.disabled = true;
    saved.addEventListener('change', () => { footer.primary.disabled = !saved.checked; });
    const joined = proof.join('\n');
    kit.open(t('protectSheetTitle'),
      h('p', { class: 'warn' }, t('protectSheetWarn')),
      note ? h('p', { class: 'warn' }, note) : null,
      h('h3', {}, t('protectCode')),
      h('code', { class: 'safety-code' }, code),
      kit.copyField(code),
      h('p', { class: 'muted' }, t('protectAccountLine', { id: member.slice(0, 6) })),
      h('h3', {}, t('protectProof')),
      kit.copyField(joined, 3),
      kit.qr(joined),
      h('p', { class: 'muted' }, passphrase ? t('protectPassNote') : t('protectNoPassNote')),
      h('button', {
        onclick: () => printSheet({ code, member, proof, passphrase }),
      }, t('protectPrint')),
      h('label', { class: 'check' }, saved, ' ', t('protectSaved')),
      footer);
    kit.guard = () => saved.checked || confirm(t('protectLeaveSheet'));
    if (!restart) return;
    const reload = () => {
      kit.dialog.removeEventListener('close', reload);
      location.reload();
    };
    kit.dialog.addEventListener('close', reload);
  }
}
