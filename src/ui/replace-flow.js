// Replace the safety code (design 5.4), as the person sees it: the current pair typed once, the
// passphrase of the new code typed twice, the devices that stay valid (this one always; the
// others unticked until ticked), what the policy says about one more replacement (D20), and then
// the new sheet, shown once. The work is `model.replaceAccount`.
import { MAX_KEEP } from '../crypto/chain.js';
import { replacePolicy } from '../crypto/replace.js';
import { passphraseHint, passphraseOk } from '../crypto/safety-code.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { joinErrorText, onChange, sheetFields, wipeOnClose } from './join-flow.js';
import { MoveFlow } from './move-flow.js';
import { ProtectFlow, gateNotes, protectLevel } from './protect-flow.js';

const HINTS = { weak: 'protectHintWeak', ok: 'protectHintOk', good: 'protectHintGood' };

/** What the policy says about one more replacement (null: nothing to say yet). */
export function policyNote(model) {
  const policy = replacePolicy(model.replacementsMade);
  if (!policy.warn) return null;
  const key = policy.strong ? 'replaceWarnStrong' : 'replaceWarnSecond';
  return t(policy.over ? 'replaceWarnOver' : key, { n: policy.next });
}

export class ReplaceFlow {
  constructor(ui) { this.ui = ui; }

  async open() {
    const { model, kit } = this.ui;
    const level = protectLevel(this.ui);
    const policy = replacePolicy(model.replacementsMade);
    const backed = !policy.needsBackup || await model.backupFresh();
    const rows = model.deviceRows();
    const self = rows.find((row) => row.self);
    const current = sheetFields();
    const typed = (label) => h('input', {
      type: 'password', autocomplete: 'new-password', autocapitalize: 'off', autocorrect: 'off',
      spellcheck: 'false', 'aria-label': label,
    });
    const [pass, again] = [typed(t('protectPassLabel')), typed(t('protectPassAgain'))];
    const none = h('input', { type: 'checkbox' });
    const meter = h('p', { class: 'muted passphrase-hint' });
    const keeps = rows.filter((row) => !row.self && !row.original).map((row) => ({
      row, box: h('input', { type: 'checkbox' }), // unticked: leaving out is the safe way
    }));
    const notes = h('div', { class: 'protect-notes' });
    const go = h('button', { class: 'primary' }, t('replaceGo'));
    const kept = () => keeps.filter(({ box }) => box.checked).map(({ row }) => row.pub);
    const wipe = () => { current.wipe(); pass.value = again.value = ''; };

    const refresh = () => {
      pass.disabled = again.disabled = none.checked;
      const { level: how } = passphraseHint(pass.value);
      meter.textContent = none.checked || !HINTS[how] ? '' : t(HINTS[how]);
      const gate = model.replaceGate({ keep: [...kept(), self.pub], level });
      const tooMany = kept().length + 1 > MAX_KEEP;
      const said = [
        policyNote(model), ...gateNotes(model, gate), tooMany && t('replaceTooMany'),
        policy.blocked && t('replaceMoveHint'), !backed && t('replaceNeedsBackup'),
      ].filter(Boolean).map((text) => h('p', { class: 'warn' }, text));
      notes.replaceChildren(...said);
      go.disabled = !gate.ok || tooMany || policy.blocked || !backed;
    };
    for (const el of [pass, again, none, ...keeps.map(({ box }) => box)]) onChange(el, refresh);

    go.onclick = async () => {
      const newPassphrase = none.checked ? null : pass.value;
      const notify = (text) => this.ui.notify(text);
      const typedNew = newPassphrase !== null;
      if (typedNew && !passphraseOk(newPassphrase)) return notify(t('protectPassShort'));
      if (typedNew && newPassphrase !== again.value) return notify(t('protectPassDiffer'));
      if (newPassphrase === null && !confirm(t('protectNoPassWarn'))) return null;
      if (!confirm(t('replaceConfirm'))) return null;
      go.disabled = true;
      try {
        const result = await model.replaceAccount({
          ...current.read(), newPassphrase, keep: kept(), level,
        });
        wipe();
        return new ProtectFlow(this.ui).sheet(result, newPassphrase !== null, {
          restart: false, note: t('replaceSheetOld'),
        });
      } catch (err) {
        notify(t('replaceFailed', { why: joinErrorText(err) }));
        return refresh();
      }
    };

    kit.open(t('replaceTitle'),
      h('p', {}, t('replaceIntro')),
      h('h3', {}, t('replaceCurrent')),
      ...current.nodes,
      h('h3', {}, t('replaceNewTitle')),
      h('p', { class: 'muted' }, t('replaceNewHelp')),
      h('label', {}, t('protectPassLabel'), pass),
      h('label', {}, t('protectPassAgain'), again),
      meter,
      h('label', { class: 'check' }, none, ' ', t('protectNoPass')),
      h('h3', {}, t('protectKeepTitle')),
      h('p', { class: 'muted' }, keeps.length ? t('replaceKeepHelp') : t('protectKeepNone')),
      h('ul', { class: 'devices-list' },
        h('li', {}, h('label', { class: 'check' },
          h('input', { type: 'checkbox', checked: true, disabled: true }), ' ',
          t('replaceThisDevice', { name: self.alias || self.pub.slice(0, 6) }))),
        ...keeps.map(({ row, box }) => h('li', {}, h('label', { class: 'check' },
          box, ' ', row.alias || row.pub.slice(0, 6)),
        row.seen ? null : h('span', { class: 'muted warn' }, t('replaceNeverSeen'))))),
      notes,
      h('div', { class: 'actions dialog-footer' }, go,
        policy.blocked ? h('button', {
          onclick: () => new MoveFlow(this.ui).open(),
        }, t('moveStart')) : null,
        h('button', { onclick: () => this.ui.settingsDialogs.open('devices') }, t('cancel'))));
    wipeOnClose(kit, wipe);
    refresh();
  }
}
