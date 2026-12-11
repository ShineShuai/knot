// Replace the safety code through the real UI over a fake DOM: the section on the page of a
// protected account, the dialog (the current pair, the new passphrase, the devices to keep, the
// policy), the new sheet shown once, and the bar that stays from the 4th replacement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, find } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { MemoryKV } from '../src/store/kv.js';
import { noteBackup } from '../src/store/reminder.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
import { randomBytes, toB64u } from '../src/util/bytes.js';
import { until } from './fakes.js';

const { root: rootA } = installFakeDom();
const models = [];
const original = { confirm: globalThis.confirm, reload: location.reload };
test.afterEach(() => {
  models.splice(0).forEach((m) => m.rooms.forEach((r) => r.stop()));
  Object.assign(globalThis, { confirm: original.confirm });
  location.reload = original.reload;
  document.children = [];
});

const WORDS = 'correct horse battery staple';
const NEXT = 'a different passphrase';

async function person(kv = new MemoryKV()) {
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  const root = new rootA.constructor('div');
  return { kv, model, root, ui: mountUi(root, model, { protectLevel: PROTOCOL }) };
}

/** A protected account with a room, its device after the restart, and a second device (a row
 *  that the model reports, as protect-ui does) that has not been seen. */
async function protectedAccount() {
  const kv = new MemoryKV();
  const first = await person(kv);
  await first.model.addRoom(newRoomSecret(), 'Club');
  const done = await first.model.protectAccount({ passphrase: WORDS, level: PROTOCOL });
  first.model.rooms.forEach((r) => r.stop());
  const p = await person(kv);
  const real = p.model.deviceRows.bind(p.model);
  const phone = {
    pub: toB64u(randomBytes(32)), alias: 'Phone', self: false, original: false, pv: PROTOCOL,
  };
  p.model.deviceRows = () => [...real(), phone];
  return { ...done, p, phone };
}

const dialog = (p) => p.root.querySelector('dialog');
const button = (p, label) => find(dialog(p), 'button', label)[0];
const typed = (el, value) => { el.value = value; el.fire('input'); };
const toast = (p) => p.ui.toast.textContent;
const inputs = (p, type) => dialog(p).querySelectorAll('input').filter((i) => i.type === type);
const readOnly = (el) => el.getAttribute('readOnly') !== null;
const shown = (p) => dialog(p).querySelectorAll('textarea').filter(readOnly);

async function openDevices(p) {
  find(p.root, 'button', 'Settings')[0].click();
  button(p, 'Devices').click();
  await until(() => /Your account is protected/.test(dialog(p).textContent));
}
async function openReplace(p) {
  await openDevices(p);
  button(p, 'Replace…').click();
  await until(() => !!button(p, 'Replace the safety code'));
}
/** Type the current pair and the new passphrase into the open dialog. */
function fill(p, code, current, next) {
  const [codeBox] = inputs(p, 'text');
  const [pass, newPass, again] = inputs(p, 'password');
  typed(codeBox, code);
  typed(pass, current);
  typed(newPass, next);
  typed(again, next);
}

test('a protected account\'s page offers Replace; an unprotected device does not', async () => {
  const { p } = await protectedAccount();
  await openDevices(p);
  assert.match(dialog(p).textContent, /Replace the safety code/);
  assert.equal(button(p, 'Replace…').disabled, false);
  const bare = await person();
  find(bare.root, 'button', 'Settings')[0].click();
  button(bare, 'Devices').click();
  await until(() => /Protect your account/.test(dialog(bare).textContent));
  assert.equal(/Replace…/.test(dialog(bare).textContent), false);
});

test('the dialog: this device is kept, others start unticked, a wrong pair is said', async () => {
  const { p, code, phone } = await protectedAccount();
  await openReplace(p);
  const boxes = inputs(p, 'checkbox'); // current: no passphrase; new: none; this device; the phone
  const [, , self, other] = boxes;
  assert.equal(self.checked && self.disabled, true);
  assert.equal(other.checked, false, 'left out until ticked');
  assert.match(dialog(p).textContent, /Phone/);
  assert.match(dialog(p).textContent, /never seen directly/);
  fill(p, code, 'not the passphrase', NEXT);
  globalThis.confirm = () => true;
  button(p, 'Replace the safety code').click();
  await until(() => /do not belong to this account/.test(toast(p)));
  assert.equal(p.model.replacementsMade, 0, 'nothing changed');
  typed(inputs(p, 'password')[1], 'short');
  button(p, 'Replace the safety code').click();
  assert.match(toast(p), /at least 8 characters/);
  fill(p, code, WORDS, NEXT);
  typed(inputs(p, 'password')[2], 'something else');
  button(p, 'Replace the safety code').click();
  assert.match(toast(p), /two passphrases differ/);
  assert.equal(phone.alias, 'Phone');
});

test('Replace shows the new sheet once, keeps the ticked device, and asks first', async () => {
  const { p, code, phone } = await protectedAccount();
  await openReplace(p);
  const reloads = [];
  location.reload = () => reloads.push(1);
  fill(p, code, WORDS, NEXT);
  globalThis.confirm = () => false;
  button(p, 'Replace the safety code').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(p.model.replacementsMade, 0, 'a no changes nothing');
  inputs(p, 'checkbox')[3].checked = true; // keep the phone
  inputs(p, 'checkbox')[3].fire('change');
  globalThis.confirm = () => true;
  button(p, 'Replace the safety code').click();
  await until(() => /Your safety sheet/.test(dialog(p).textContent));
  const shownCode = dialog(p).querySelector('.safety-code').textContent;
  assert.match(shownCode, /^1(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
  assert.notEqual(shownCode, code);
  const [codeField, proofField] = shown(p);
  assert.equal(codeField.value, shownCode);
  assert.deepEqual(proofField.value.split('\n'), p.model.accountProof, 'two statements');
  assert.equal(proofField.value.split('\n').length, 2);
  assert.match(dialog(p).textContent, /Destroy the old sheet/);
  const text = dialog(p).textContent;
  assert.equal(text.includes(NEXT) || text.includes(WORDS), false, 'no passphrase on the sheet');
  assert.equal(p.model.sync.value('c:devices'), undefined, 'a lone device made no channel');
  assert.equal(p.model.deviceRows().some((r) => r.pub === phone.pub), true, 'kept');
  assert.equal(inputs(p, 'password').length, 0, 'the typed pair is off the screen');
  dialog(p).fire('cancel', { preventDefault: () => {} }); // leaving the sheet asks first
  assert.equal(dialog(p).open, true);
  globalThis.confirm = () => true;
  const [saved] = inputs(p, 'checkbox');
  saved.checked = true;
  saved.fire('change');
  button(p, 'Done').click();
  assert.equal(dialog(p).open, false);
  assert.deepEqual(reloads, [], 'no restart: this device keeps its key');
  assert.equal(p.model.replacementsMade, 1);
  assert.equal((await p.model.checkSheet({ code: shownCode, passphrase: NEXT })).generation, 2);
});

test('the policy: speaks from the 2nd, a bar and a backup from the 4th, no 6th', async () => {
  const { p, code } = await protectedAccount();
  assert.equal(p.ui.replacedBar.hidden, true);
  let [current, pass] = [code, WORDS];
  const again = async () => {
    const made = await p.model.replaceAccount({
      code: current, passphrase: pass, newPassphrase: NEXT, keep: [], level: PROTOCOL,
    });
    [current, pass] = [made.code, NEXT];
  };
  await openReplace(p);
  assert.equal(/This is replacement/.test(dialog(p).textContent), false, 'no warning at first');
  dialog(p).close();
  await again();
  await openReplace(p);
  assert.match(dialog(p).textContent, /This is replacement 2\. .*at most 3/);
  dialog(p).close();
  await again();
  await again();
  assert.equal(p.ui.replacedBar.hidden, true, 'three replacements: no bar yet');
  await assert.rejects(again(), { code: 'backup' }); // the 4th needs a backup file of the last day
  assert.equal(p.model.replacementsMade, 3);
  await noteBackup(p.kv);
  await again();
  assert.equal(p.model.replacementsMade, 4);
  assert.equal(p.ui.replacedBar.hidden, false);
  assert.match(p.ui.replacedBar.textContent, /replaced 4 times/);
  assert.equal(find(p.ui.replacedBar, 'button', 'That was me').length, 0, 'it stays');
  await openReplace(p);
  assert.match(dialog(p).textContent, /This is replacement 5 of at most 5/);
  dialog(p).close();
  await again();
  await openReplace(p);
  assert.match(dialog(p).textContent, /This would be replacement 6, more than the maximum of 5/);
  assert.equal(button(p, 'Replace the safety code').disabled, true, 'refused');
  assert.equal(!!button(p, 'Move to a new account…'), true, 'the way out is offered');
  await assert.rejects(again(), { code: 'move' });
  assert.equal(p.model.replacementsMade, 5);
});

test('the 4th replacement: the dialog asks for a backup first', async () => {
  const { p, code } = await protectedAccount();
  let [current, pass] = [code, WORDS];
  for (let i = 0; i < 3; i++) {
    const made = await p.model.replaceAccount({
      code: current, passphrase: pass, newPassphrase: NEXT, keep: [], level: PROTOCOL,
    });
    [current, pass] = [made.code, NEXT];
  }
  await openReplace(p);
  assert.match(dialog(p).textContent, /Save one first/);
  assert.equal(button(p, 'Replace the safety code').disabled, true);
  dialog(p).close();
  await noteBackup(p.kv);
  await openReplace(p);
  assert.equal(/Save one first/.test(dialog(p).textContent), false);
  assert.equal(button(p, 'Replace the safety code').disabled, false);
});
