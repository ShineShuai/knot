// Move to a new account (design 5.7), as the person sees it. Six steps in one dialog, nothing
// irreversible before the fourth:
//   1 the current pair, checked   2 the new account's passphrase   3 the new sheet, written down
//   4 hand the rooms over and close the old account   5 a backup file, saved and read back
//   6 reset this device (it then asks to join the new account and to restore the backup: the bar
//     of ui/view.js, `model.moveState`)
// What the steps hold (the pairs) lives in this object only and goes when the dialog closes.
// Also the reset on its own, for a device whose account was closed.
import { passphraseHint, passphraseOk } from '../crypto/safety-code.js';
import {
  FILE_EXT, ITERATIONS, MIN_PASSPHRASE, backupSecret, collect, countOf, open, seal,
} from '../store/backup.js';
import { noteBackup } from '../store/reminder.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { joinErrorText, onChange, sheetFields, wipeOnClose } from './join-flow.js';
import { printSheet } from './print-sheet.js';
import { saveFile } from './settings-backup.js';

const HINTS = { weak: 'protectHintWeak', ok: 'protectHintOk', good: 'protectHintGood' };
const password = () => h('input', {
  type: 'password', autocomplete: 'new-password', autocapitalize: 'off', autocorrect: 'off',
  spellcheck: 'false',
});
const reload = (ui) => (ui.opts.reload ?? (() => globalThis.location.reload()))();

export class MoveFlow {
  #held = {}; // the pairs and what was made, for the steps; emptied when the dialog closes

  constructor(ui) { this.ui = ui; }

  open() {
    wipeOnClose(this.ui.kit, () => { this.#held = {}; });
    this.#intro();
  }

  #next(label, onSave, disabled = false) {
    const footer = this.ui.kit.footer({ save: label, onSave });
    footer.primary.disabled = disabled;
    return footer;
  }

  #intro() {
    this.ui.kit.open(t('moveTitle'),
      h('p', {}, t('moveIntro')), h('p', { class: 'warn' }, t('moveNeeds')),
      this.#next(t('moveNext'), () => this.#current()));
  }

  // 1: the pair of the account we leave ------------------------------------------------------

  #current() {
    const { model } = this.ui;
    const fields = sheetFields();
    const result = h('div', { role: 'status' });
    const footer = this.#next(t('moveNext'), () => {
      this.#held.current = fields.read();
      this.#fresh();
    }, true);
    let ticket = 0;
    const check = async () => {
      const mine = ++ticket;
      footer.primary.disabled = true;
      result.replaceChildren();
      try {
        const found = await model.checkSheet(fields.read());
        if (mine !== ticket) return;
        result.replaceChildren(h('p', {}, t('sheetMatches', {
          id: found.member.slice(0, 6), generation: found.generation,
        })));
        footer.primary.disabled = false;
      } catch (err) {
        if (mine === ticket) result.replaceChildren(h('p', { class: 'warn' }, joinErrorText(err)));
      }
    };
    for (const el of fields.inputs) {
      onChange(el, () => { ticket++; footer.primary.disabled = true; result.replaceChildren(); });
    }
    this.ui.kit.open(t('moveCurrentTitle'), h('p', { class: 'muted' }, t('moveCurrentHelp')),
      ...fields.nodes, h('p', {}, h('button', { onclick: check }, t('sheetCheck'))), result,
      footer);
    wipeOnClose(this.ui.kit, fields.wipe);
  }

  // 2: the new account -----------------------------------------------------------------------

  #fresh() {
    const { model, kit } = this.ui;
    const [pass, again] = [password(), password()];
    const none = h('input', { type: 'checkbox' });
    const meter = h('p', { class: 'muted passphrase-hint' });
    const make = h('button', { class: 'primary' }, t('moveMake'));
    const refresh = () => {
      pass.disabled = again.disabled = none.checked;
      const { level } = passphraseHint(pass.value);
      meter.textContent = none.checked || !HINTS[level] ? '' : t(HINTS[level]);
    };
    for (const el of [pass, again, none]) onChange(el, refresh);
    make.addEventListener('click', async () => {
      const newPassphrase = none.checked ? null : pass.value;
      const typed = newPassphrase !== null;
      if (typed && !passphraseOk(newPassphrase)) return this.ui.notify(t('protectPassShort'));
      if (typed && newPassphrase !== again.value) return this.ui.notify(t('protectPassDiffer'));
      if (!typed && !confirm(t('protectNoPassWarn'))) return null;
      make.disabled = true;
      try {
        this.#held.fresh = { ...(await model.makeMoveAccount({ newPassphrase })), newPassphrase };
        pass.value = again.value = '';
        return this.#sheet();
      } catch (err) {
        make.disabled = false;
        return this.ui.notify(err.message);
      }
    });
    kit.open(t('moveNewTitle'), h('p', { class: 'muted' }, t('moveNewHelp')),
      h('label', {}, t('protectPassLabel'), pass), h('label', {}, t('protectPassAgain'), again),
      meter, h('label', { class: 'check' }, none, ' ', t('protectNoPass')),
      h('div', { class: 'actions dialog-footer' }, make,
        h('button', { onclick: () => kit.dialog.close() }, t('cancel'))));
    wipeOnClose(kit, () => { pass.value = again.value = ''; });
  }

  // 3: the new sheet, written down -----------------------------------------------------------

  #sheet() {
    const { kit } = this.ui;
    const { code, proof, member, newPassphrase } = this.#held.fresh;
    const saved = h('input', { type: 'checkbox' });
    const footer = this.#next(t('moveNext'), () => this.#hand(), true);
    saved.addEventListener('change', () => { footer.primary.disabled = !saved.checked; });
    const joined = proof.join('\n');
    kit.open(t('moveSheetTitle'), h('p', { class: 'warn' }, t('moveSheetWarn')),
      h('h3', {}, t('protectCode')), h('code', { class: 'safety-code' }, code),
      kit.copyField(code),
      h('p', { class: 'muted' }, t('protectAccountLine', { id: member.slice(0, 6) })),
      h('h3', {}, t('protectProof')), kit.copyField(joined, 3), kit.qr(joined),
      h('p', { class: 'muted' }, newPassphrase ? t('protectPassNote') : t('protectNoPassNote')),
      h('button', {
        onclick: () => printSheet({ code, member, proof, passphrase: newPassphrase }),
      }, t('protectPrint')),
      h('label', { class: 'check' }, saved, ' ', t('moveSheetSaved')), footer);
    kit.guard = () => saved.checked || confirm(t('protectLeaveSheet'));
  }

  // 4: hand the rooms over, close the old account --------------------------------------------

  #hand(note = null) {
    const { model, kit } = this.ui;
    kit.guard = null;
    const status = h('div', { role: 'status' }, note);
    const go = h('button', { class: 'primary' }, t('moveHandGo'));
    const run = async (force = false) => {
      go.disabled = true;
      try {
        await model.moveAway({ ...this.#held.current, to: this.#held.fresh.member, force });
        return this.#backup();
      } catch (err) {
        if (!err.failed) {
          go.disabled = false;
          return status.replaceChildren(h('p', { class: 'warn' }, joinErrorText(err)));
        }
        return status.replaceChildren(
          h('p', { class: 'warn' }, t('moveHandFailed', { names: err.failed.join(', ') })),
          h('div', { class: 'actions' },
            h('button', { onclick: () => run(false) }, t('moveHandRetry')),
            h('button', { onclick: () => run(true) }, t('moveHandForce'))),
        );
      }
    };
    go.addEventListener('click', () => { if (confirm(t('moveHandConfirm'))) run(); });
    kit.open(t('moveHandTitle'),
      h('p', {}, t('moveHandHelp', { owned: model.rekeyReach.owned })), status,
      h('div', { class: 'actions dialog-footer' }, go,
        h('button', { onclick: () => kit.dialog.close() }, t('cancel'))));
  }

  // 5: a backup file, saved and read back ----------------------------------------------------

  async #backup() {
    const { model, kit } = this.ui;
    const snapshot = await collect(model.kv);
    const counts = countOf(snapshot);
    if (!counts.rooms) {
      return kit.open(t('moveBackupTitle'), h('p', {}, t('moveBackupNone')),
        this.#next(t('moveNext'), () => this.#reset()));
    }
    const [pass, again] = [password(), password()];
    const file = h('input', { type: 'file', class: 'backup-file', accept: FILE_EXT });
    const say = h('p', { role: 'status' });
    const footer = this.#next(t('moveNext'), () => this.#reset(), true);
    const note = (text) => { say.textContent = text; };
    const save = h('button', { class: 'primary' }, t('backupSave'));
    save.addEventListener('click', async () => {
      if (pass.value.length < MIN_PASSPHRASE) return note(t('backupShort', { n: MIN_PASSPHRASE }));
      if (pass.value !== again.value) return note(t('backupMismatch'));
      const iterations = this.ui.opts.backupIterations ?? ITERATIONS;
      const secret = await backupSecret(pass.value, { iterations });
      const made = await collect(model.kv);
      const name = `knot-backup-${new Date(made.at).toISOString().slice(0, 10)}${FILE_EXT}`;
      (this.ui.opts.saveFile ?? saveFile)(name, await seal(made, secret));
      await noteBackup(model.kv);
      this.#held.saved = countOf(made);
      return note(t('backupSaved', { name, ...this.#held.saved }));
    });
    const check = h('button', {}, t('moveBackupCheck'));
    check.addEventListener('click', async () => {
      const chosen = file.files?.[0];
      if (!chosen) return note(t('backupPickFile'));
      try {
        const back = countOf(await open(new Uint8Array(await chosen.arrayBuffer()), pass.value));
        const { saved } = this.#held;
        const same = back.rooms === saved?.rooms && back.messages === saved?.messages;
        footer.primary.disabled = !same;
        return note(same ? t('moveBackupChecked', back) : t('moveBackupMismatch'));
      } catch (err) {
        const known = t(`backupErr_${err.code}`);
        return note(known === `backupErr_${err.code}` ? err.message : known);
      }
    });
    kit.open(t('moveBackupTitle'), h('p', {}, t('moveBackupHelp')),
      h('label', {}, t('backupPass'), pass), h('label', {}, t('backupPassAgain'), again), save,
      h('label', {}, t('moveBackupPick'), file), check, say, footer);
    wipeOnClose(kit, () => { pass.value = again.value = ''; });
    return undefined;
  }

  // 6: reset ------------------------------------------------------------------------------

  #reset() {
    const { model, kit } = this.ui;
    const sure = h('input', { type: 'checkbox' });
    const go = h('button', { class: 'primary', disabled: true }, t('moveResetGo'));
    sure.addEventListener('change', () => { go.disabled = !sure.checked; });
    go.addEventListener('click', async () => {
      const { fresh } = this.#held;
      go.disabled = true;
      await model.resetDevice({
        oldMember: model.identity.member, newMember: fresh.member, proof: fresh.proof,
      });
      this.#held = {};
      reload(this.ui);
    });
    kit.open(t('moveResetTitle'), h('p', { class: 'warn' }, t('moveResetHelp')),
      h('label', { class: 'check' }, sure, ' ', t('moveResetSure')), h('div', {
        class: 'actions dialog-footer',
      }, go));
  }
}

/** Reset on its own: a device whose account was closed (the bar says so), after a backup. */
export class ResetFlow {
  constructor(ui) { this.ui = ui; }

  open() {
    const { model, kit } = this.ui;
    const sure = h('input', { type: 'checkbox' });
    const go = h('button', { class: 'primary', disabled: true }, t('moveResetGo'));
    sure.addEventListener('change', () => { go.disabled = !sure.checked; });
    go.addEventListener('click', async () => {
      go.disabled = true;
      await model.resetDevice({ oldMember: model.identity.member });
      reload(this.ui);
    });
    kit.open(t('moveResetTitle'), h('p', { class: 'warn' }, t('moveResetHelp')),
      h('label', { class: 'check' }, sure, ' ', t('moveResetSure')),
      h('div', { class: 'actions dialog-footer' }, go,
        h('button', { onclick: () => kit.dialog.close() }, t('cancel'))));
  }
}
