// The devices page of the settings: link a second device (original device: answer its code; new
// device: make a code) and the list of linked devices, with their names and "Unlink".
import { suggestAlias } from '../chat/device-sync.js';
import { ALIAS_MAX } from '../chat/envelope.js';
import { plain } from '../util/text.js';
import { h } from './dom.js';
import { t } from './i18n.js';
import { JoinFlow, waitPanel } from './join-flow.js';
import { printSheet } from './print-sheet.js';
import { RemoveFlow } from './remove-device.js';
import { MoveFlow } from './move-flow.js';
import { ReplaceFlow, policyNote } from './replace-flow.js';
import { ProtectFlow, gateNotes, protectLevel } from './protect-flow.js';
import { RecoverySection } from './settings-recovery.js';
import { applyBar } from './settings-shell.js';

const STALE_MS = 60 * 24 * 3600_000; // a device not seen for this long is probably lost

/** `2026-11-26 14:03` in local time. */
const when = (ms) => {
  const [d, p] = [new Date(ms), (n) => String(n).padStart(2, '0')];
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** Online now or last seen, when it last synced, and a warning for a device gone for long. */
export function deviceTimes(row, now = Date.now()) {
  if (row.self) return [];
  const seen = row.online ? t('deviceOnline')
    : row.seen ? t(row.reported ? 'deviceSeenReported' : 'deviceSeen', { when: when(row.seen) })
      : t('deviceNeverSeen');
  const out = [h('span', { class: 'muted' }, seen)];
  if (row.synced) out.push(h('span', { class: 'muted' }, t('deviceSynced', { when: when(row.synced) })));
  if (!row.online && row.seen && now - row.seen > STALE_MS) {
    out.push(h('span', { class: 'muted warn' }, t('deviceStale')));
  }
  return out;
}

export class DevicesPage {
  constructor(ui) { this.ui = ui; }

  render() {
    const { model } = this.ui;
    const holder = h('div'); // the list of devices; drawn again when one is added or removed
    let save = async () => {};
    const bar = applyBar(() => save(), () => draw());
    const draw = () => {
      const section = this.#list(draw);
      save = section.save;
      const waiting = model.rotationWaiting; // a change of the working secret that waits
      holder.replaceChildren(...section.nodes, ...(waiting.length ? [h('p', { class: 'warn' },
        t('rotationWaiting', { names: waiting.map(plain).join(', ') }))] : []));
      bar.hide();
    };
    draw();
    bar.watch(holder);
    if (model.isProtected) return this.#protectedPage(holder, bar);
    return model.isLinked
      ? h('div', {}, h('p', {}, t('linkIntro')),
        h('p', {}, t('linkedTo', { id: model.identity.member.slice(0, 4) })),
        holder, bar.node, this.#separate(), h('p', { class: 'muted' }, t('recoveryLinkedNote')))
      : h('div', {}, h('p', {}, t('linkIntro')),
        h('section', {}, h('h3', {}, t('devicesYours')), holder, bar.node),
        this.#protectSection(),
        h('section', {}, h('h3', {}, t('linkNew')), h('p', {}, t('linkNewHelp')),
          this.#linkNewDevice(draw)),
        h('section', {}, h('h3', {}, t('linkThis')), h('p', {}, t('linkThisHelp')),
          this.#linkThisDevice()),
        this.#joinSection(),
        h('section', {}, h('h3', {}, t('idRecoveryTitle')), new RecoverySection(this.ui).make()),
        h('section', {}, h('h3', {}, t('recoveryRestoreTitle')),
          new RecoverySection(this.ui).restore()));
  }

  /** Original device, not protected yet: what Protect does and the button for it. It is off
   *  while this build is too old for it; devices to keep that are old are for the dialog. */
  #protectSection() {
    const { model } = this.ui;
    const self = model.deviceRows().find((row) => row.self);
    const gate = model.replaceGate({ keep: [self.pub], level: protectLevel(this.ui) });
    return h('section', {}, h('h3', {}, t('protectTitle')), h('p', {}, t('protectIntro')),
      ...gateNotes(model, gate).map((text) => h('p', { class: 'warn' }, text)),
      h('button', {
        class: 'primary', disabled: !gate.ok,
        onclick: () => new ProtectFlow(this.ui).open(),
      }, t('protectStart')));
  }

  /** Protected account: what that means, the devices, the proof (public) to keep or print. */
  #protectedPage(holder, bar) {
    const { model, kit } = this.ui;
    const proof = model.accountProof;
    const joined = proof.join('\n');
    return h('div', {}, h('h3', {}, t('protectedTitle')), h('p', {}, t('protectedIntro')),
      model.awaitingGrant ? waitPanel(this.ui, { page: true }) : null,
      h('section', {}, h('h3', {}, t('devicesYours')), holder, bar.node),
      h('section', {}, h('h3', {}, t('protectedAddTitle')), h('p', {}, t('protectedAddHelp'))),
      h('section', {}, h('h3', {}, t('protectedProofTitle')), h('p', {}, t('protectedProofHelp')),
        kit.copyField(joined, 3), kit.qr(joined),
        h('button', {
          onclick: () => printSheet({ code: null, member: model.identity.member, proof }),
        }, t('protectPrint'))),
      h('section', {}, h('h3', {}, t('sheetTitle')), h('p', {}, t('sheetHelp')),
        h('button', { onclick: () => new JoinFlow(this.ui).check() }, t('sheetOpen'))),
      model.awaitingGrant || model.accountEnded ? null : this.#replaceSection(),
      model.awaitingGrant || model.accountEnded ? null : h('section', {},
        h('h3', {}, t('moveTitle')), h('p', {}, t('moveSectionHelp')),
        h('button', { onclick: () => new MoveFlow(this.ui).open() }, t('moveStart'))),
      this.#separate(true));
  }

  /** Protected account: Replace the safety code. Off while this build is too old (devices to keep
   *  that are old are for the dialog). */
  #replaceSection() {
    const { model } = this.ui;
    const self = model.deviceRows().find((row) => row.self);
    const gate = model.replaceGate({ keep: [self.pub], level: protectLevel(this.ui) });
    const said = [policyNote(model), ...gateNotes(model, gate)].filter(Boolean);
    return h('section', {}, h('h3', {}, t('replaceTitle')), h('p', {}, t('replaceIntro')),
      ...said.map((text) => h('p', { class: 'warn' }, text)),
      h('button', {
        disabled: !gate.ok, onclick: () => new ReplaceFlow(this.ui).open(),
      }, t('replaceStart')));
  }

  /** Not linked, not protected: join an account that a safety code protects. Only a device with
   *  nothing of its own can; any other is told what to do instead. */
  #joinSection() {
    const { model } = this.ui;
    return h('section', {}, h('h3', {}, t('joinTitle')),
      h('p', {}, model.canJoin ? t('joinHelp') : t('joinNotEmpty')),
      model.canJoin ? h('button', {
        onclick: () => new JoinFlow(this.ui).open(),
      }, t('joinStart')) : null);
  }

  /** The devices with their aliases, and what Apply does with the names typed there. */
  #list(draw) {
    const { model } = this.ui;
    if (!model.isLinked && model.deviceRows().length < 2) {
      return { nodes: [h('p', { class: 'muted' }, t('devicesNone'))], save: async () => {} };
    }
    const list = this.#deviceList(draw);
    const save = async () => {
      try {
        await list.save();
        this.ui.notify(t('devicesSaved'));
        draw(); // from what is saved now
      } catch (err) { this.ui.notify(t('badSettings', { why: err.message })); }
    };
    return { nodes: [h('p', { class: 'muted' }, t('deviceAliasHelp')), list.node], save };
  }

  /** All devices of this identity, each with an alias to edit and, except the original device
   *  and this one, an Unlink: any device may do either to any other. */
  #deviceList(draw) {
    const { model } = this.ui;
    const fields = [];
    const node = h('ul', { class: 'devices-list' }, ...model.deviceRows().map((row) => {
      const input = h('input', {
        type: 'text', class: 'device-alias', maxLength: ALIAS_MAX, value: row.alias,
        placeholder: row.original ? t('deviceMain') : '', 'aria-label': t('deviceAlias'),
      });
      fields.push({ row, input });
      return h('li', {}, input, h('code', { class: 'muted device-key' }, row.pub.slice(0, 6)),
        row.original ? h('span', { class: 'muted' }, t('deviceCanLink')) : null,
        row.self ? h('span', { class: 'muted' }, t('deviceThis')) : null,
        row.restored ? h('span', { class: 'muted' }, t('deviceRestored')) : null,
        ...deviceTimes(row),
        !row.original && !row.self ? h('button', {
          class: 'ghost',
          onclick: () => new RemoveFlow(this.ui).open(row),
        }, t('devicesUnlink')) : null);
    }));
    const save = async () => {
      for (const { row, input } of fields) {
        if (input.value.trim() !== row.alias) await model.setDeviceAlias(row.pub, input.value);
      }
    };
    return { node, save };
  }

  /** A linked device leaves the original device and becomes a device of its own. */
  #separate(protectedAccount = false) {
    return h('p', {}, h('button', {
      class: 'ghost',
      onclick: async () => {
        if (!confirm(t(protectedAccount ? 'leaveProtectedConfirm' : 'leaveLinkConfirm'))) return;
        try { await this.ui.model.leaveLink(); } catch (err) { this.ui.notify(err.message); }
      },
    }, t(protectedAccount ? 'leaveProtected' : 'leaveLink')));
  }

  /** Original device: paste or scan the new device's code, show the answer. */
  #linkNewDevice(onLinked) {
    const result = h('div', { class: 'link-result' });
    const input = this.ui.kit.codeInput(t('linkRequestPlaceholder'), async (text) => {
      try {
        const { code, sas, name } = await this.ui.model.linkDevice(text);
        result.replaceChildren(
          h('p', {}, t('linkGrantHelp', { name })), h('p', { class: 'sas-line' },
            h('strong', { class: 'sas' }, sas)),
          this.ui.kit.copyField(code, 4), this.ui.kit.qr(code),
        );
        input.area.value = ''; // the next code must not be pasted behind this one
        onLinked?.(); // the new device is in the list now
      } catch (err) { this.ui.notify(err.message); }
    });
    return h('div', {}, input.node,
      h('button', { class: 'primary', onclick: input.submit }, t('linkMake')), result);
  }

  /** New device: show our code, take the original device's answer, confirm, apply. */
  #linkThisDevice() {
    const area = h('div', { class: 'link-result' });
    const name = h('input', {
      type: 'text', maxLength: ALIAS_MAX, value: suggestAlias() ?? '',
      placeholder: t('linkDeviceName'),
    });
    const start = h('button', {
      onclick: async () => {
        start.disabled = true;
        try {
          const { code, read } = await this.ui.model.startLinking(name.value.trim());
          const confirmBox = h('div');
          const reply = this.ui.kit.codeInput(t('linkGrantPlaceholder'), async (text) => {
            const grant = await read(text);
            if (!grant) return this.ui.notify(t('linkInvalid'));
            return confirmBox.replaceChildren(
              h('p', {}, t('linkConfirm', { id: grant.mainId.slice(0, 4), rooms: grant.rooms })),
              h('p', { class: 'sas-line' }, h('strong', { class: 'sas' }, grant.sas)),
              h('button', {
                class: 'primary',
                onclick: async () => {
                  if (!confirm(t('linkWarn'))) return;
                  await grant.apply();
                  this.ui.notify(t('linkDone'));
                  location.reload();
                },
              }, t('linkDo')),
            );
          });
          area.replaceChildren(this.ui.kit.copyField(code, 4), this.ui.kit.qr(code), reply.node,
            h('button', { onclick: reply.submit }, t('connect')), confirmBox);
        } catch (err) { this.ui.notify(err.message); start.disabled = false; }
      },
    }, t('linkMakeCode'));
    return h('div', {}, name, start, area);
  }
}
