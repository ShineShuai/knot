// Join an account on this device (design 5.2), as the person sees it: type the safety code and
// passphrase from the sheet, give the proof (paste or scan), see which account they name, say
// yes, and then wait for a device of the account to let this one in. Also Check my sheet: the
// same typing, checked against the account this device is in. The work is in the model
// (`previewJoin`, `joinAccount`, `checkSheet`, `joinStatus`).
import { suggestAlias } from '../chat/device-sync.js';
import { ALIAS_MAX } from '../chat/envelope.js';
import { parseProof } from '../crypto/join.js';
import { h } from './dom.js';
import { t } from './i18n.js';

/** A typing or proof error (JoinError, SafetyCodeError) as text for the screen. */
export function joinErrorText(err) {
  const key = `joinErr_${err?.code}`;
  const text = t(key);
  return text === key ? String(err?.message ?? err) : text;
}

/** The safety code and the passphrase, as inputs that do not correct what is typed. `read()`
 *  gives { code, passphrase } (passphrase null if the account has none); `wipe()` empties them. */
export function sheetFields() {
  const plain = {
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: 'false',
  };
  const code = h('input', {
    type: 'text', ...plain, placeholder: t('joinCodePlaceholder'), 'aria-label': t('protectCode'),
  });
  const pass = h('input', { type: 'password', ...plain, 'aria-label': t('protectPassLabel') });
  const none = h('input', { type: 'checkbox' });
  none.addEventListener('change', () => { pass.disabled = none.checked; });
  return {
    inputs: [code, pass, none],
    nodes: [
      h('label', {}, t('protectCode'), code),
      h('label', {}, t('protectPassLabel'), pass),
      h('label', { class: 'check' }, none, ' ', t('joinNoPass')),
    ],
    read: () => ({ code: code.value.trim(), passphrase: none.checked ? null : pass.value }),
    wipe() { code.value = pass.value = ''; },
  };
}

export const onChange = (el, fn) => {
  el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', fn);
};

/** Empty the typed pair when the dialog closes: it is the key to the account. */
export function wipeOnClose(kit, wipe) {
  const done = () => {
    kit.dialog.removeEventListener('close', done);
    wipe();
  };
  kit.dialog.addEventListener('close', done);
}

export class JoinFlow {
  constructor(ui) { this.ui = ui; }

  /** Join my account: the pair and the proof, the typing check, then Join. `first`: the account
   *  has no device (a Move made it), so none will let this one in; `proof`: its text if known. */
  open({ first = false, proof: known = '' } = {}) {
    const { model, kit } = this.ui;
    if (!model.canJoin) {
      return kit.open(t('joinTitle'), h('p', { class: 'warn' }, t('joinNotEmpty')));
    }
    const fields = sheetFields();
    const proof = kit.codeInput(t('joinProofPlaceholder'), () => check());
    proof.area.value = known;
    const name = h('input', {
      type: 'text', maxLength: ALIAS_MAX, value: suggestAlias() ?? '',
      placeholder: t('linkDeviceName'), 'aria-label': t('linkDeviceName'),
    });
    const result = h('div', { role: 'status' });
    const footer = kit.footer({ save: t('joinGo'), onSave: () => join() });
    footer.primary.disabled = true;
    let [ticket, approved] = [0, null]; // `approved`: what the last check said yes to

    const forget = () => { // anything typed after a check needs a new check
      ticket++;
      approved = null;
      footer.primary.disabled = true;
      result.replaceChildren();
    };
    for (const el of [...fields.inputs, proof.area]) onChange(el, forget);

    async function check() {
      forget();
      const mine = ticket;
      const { code, passphrase } = fields.read();
      try {
        const statements = parseProof(proof.area.value);
        const found = await model.previewJoin({ code, passphrase, proof: statements });
        if (mine !== ticket) return;
        approved = { code, passphrase, proof: statements };
        result.replaceChildren(h('p', {}, t('joinChecked', {
          id: found.member.slice(0, 6), generation: found.generation,
        })));
        footer.primary.disabled = false;
      } catch (err) {
        if (mine === ticket) result.replaceChildren(h('p', { class: 'warn' }, joinErrorText(err)));
      }
    }
    const join = async () => {
      if (!approved || !confirm(t('joinConfirm'))) return;
      footer.primary.disabled = true;
      try {
        await model.joinAccount({ ...approved, alias: name.value.trim(), first });
        if (first) await model.moveToRestore();
        fields.wipe();
        this.ui.notify(t('joinDone'));
        location.reload();
      } catch (err) {
        this.ui.notify(t('joinFailed', { why: joinErrorText(err) }));
        footer.primary.disabled = !approved;
      }
    };

    kit.open(t('joinTitle'),
      h('p', {}, first ? t('moveJoinFirst') : t('joinHelp')),
      ...fields.nodes,
      h('h3', {}, t('joinProofLabel')), proof.node,
      h('label', {}, t('linkDeviceName'), name),
      h('p', {}, h('button', { onclick: check }, t('joinCheck'))),
      result,
      footer);
    wipeOnClose(kit, fields.wipe);
    return undefined;
  }

  /** Check my sheet: do the typed code and passphrase belong to this account? */
  check() {
    const { model, kit } = this.ui;
    const fields = sheetFields();
    const result = h('div', { role: 'status' });
    let ticket = 0;
    const run = async () => {
      const mine = ++ticket;
      result.replaceChildren();
      try {
        const found = await model.checkSheet(fields.read());
        if (mine !== ticket) return;
        result.replaceChildren(h('p', {}, t('sheetMatches', {
          id: found.member.slice(0, 6), generation: found.generation,
        })));
      } catch (err) {
        if (mine === ticket) result.replaceChildren(h('p', { class: 'warn' }, joinErrorText(err)));
      }
    };
    for (const el of fields.inputs) onChange(el, () => { ticket++; result.replaceChildren(); });
    kit.open(t('sheetTitle'),
      h('p', { class: 'muted' }, t('sheetHelp')),
      ...fields.nodes,
      h('p', {}, h('button', { class: 'primary', onclick: run }, t('sheetCheck'))),
      result);
    wipeOnClose(kit, fields.wipe);
  }
}

/** What a device that joined and has nothing yet shows while it waits for a device of the
 *  account (`model.joinStatus`): in the empty stage, or as a section of the devices page. */
export function waitPanel(ui, { page = false } = {}) {
  const { model } = ui;
  const status = model.joinStatus;
  const text = { offline: 'joinWaitOffline', replaced: 'joinReplaced', granted: 'joinGranted' };
  const leave = async () => {
    if (!confirm(t('leaveProtectedConfirm'))) return;
    try { await model.leaveLink(); } catch (err) { ui.notify(err.message); }
  };
  return h(page ? 'section' : 'div', { class: page ? '' : 'empty', role: 'status' },
    h(page ? 'h3' : 'h2', {}, t('joinWaitTitle')),
    h('p', {}, t(text[status] ?? 'joinWaitText')),
    status === 'offline' ? h('p', {}, h('button', {
      onclick: () => ui.settingsDialogs.open('network'),
    }, t('joinWaitNetwork'))) : null,
    h('p', {}, h('button', { class: 'ghost', onclick: leave }, t('leaveProtected'))));
}
