// Unlink a device of ours (the owner of the room keys' side of it is in the model): what the
// device keeps, and the choice to change the keys of our rooms now (design section 7). Used by
// the devices page and by the bar that says a device joined.
import { plain } from '../util/text.js';
import { h } from './dom.js';
import { t } from './i18n.js';

export class RemoveFlow {
  constructor(ui) { this.ui = ui; }

  /** `row`: { pub, alias or name }. */
  open(row) {
    const { model, kit } = this.ui;
    const name = row.alias ?? row.name;
    const { owned, others } = model.rekeyReach;
    const older = model.rekeyOlder.map(plain);
    const keys = h('input', { type: 'checkbox', checked: true });
    const footer = kit.footer({ save: t('devicesUnlink'), onSave: () => go() });
    const go = async () => {
      footer.primary.disabled = true;
      try {
        const done = await model.unlinkDevice(row.pub, { keys: keys.checked });
        this.ui.notify(keys.checked && (done.rekeyed || done.asked)
          ? t('removeDoneKeys', done) : t('removeDone'));
      } catch (err) {
        this.ui.notify(err.message);
      }
      this.ui.settingsDialogs.open('devices');
    };
    kit.open(t('removeTitle', { name }),
      h('p', {}, t('devicesUnlinkConfirm', { name })),
      h('p', { class: 'warn' }, t('removeKeeps')),
      owned + others ? h('label', { class: 'check' }, keys, ' ', t('removeKeysNow')) : null,
      owned + others ? h('p', { class: 'muted' }, t('removeKeysReach', { owned, others })) : null,
      older.length
        ? h('p', { class: 'warn' }, t('removeOlder', { names: older.join(', ') })) : null,
      footer);
  }
}
