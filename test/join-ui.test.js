// Join my account and Check my sheet through the real UI over a fake DOM: the section for a device
// with nothing, the typing check (what it says to a typo, a wrong passphrase, a bad proof), Join,
// the waiting screen of a device that joined, and the check of a sheet on a protected account.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, find } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { JoinError } from '../src/crypto/join.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { MemoryKV } from '../src/store/kv.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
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

async function person(kv = new MemoryKV()) {
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  const root = new rootA.constructor('div');
  return { kv, model, root, ui: mountUi(root, model, { protectLevel: PROTOCOL }) };
}

/** An account that is protected (with a room), and its device after the restart. */
async function protectedAccount() {
  const kv = new MemoryKV();
  const first = await person(kv);
  await first.model.addRoom(newRoomSecret(), 'Club');
  const done = await first.model.protectAccount({ passphrase: WORDS, level: PROTOCOL });
  first.model.rooms.forEach((r) => r.stop());
  return { ...done, owner: await person(kv) };
}

const dialog = (p) => p.root.querySelector('dialog');
const button = (p, label) => find(dialog(p), 'button', label)[0];
const typed = (el, value) => { el.value = value; el.fire('input'); };
const toast = (p) => p.ui.toast.textContent;
const fields = (p) => ({
  code: dialog(p).querySelectorAll('input').find((i) => i.type === 'text'),
  pass: dialog(p).querySelectorAll('input').find((i) => i.type === 'password'),
  none: dialog(p).querySelectorAll('input').find((i) => i.type === 'checkbox'),
  proof: dialog(p).querySelector('textarea'),
});

async function openDevices(p) {
  find(p.root, 'button', 'Settings')[0].click();
  button(p, 'Devices').click();
  await until(() => /Protect your account|Your account is protected/.test(dialog(p).textContent));
}

/** The Join dialog of a fresh device, with everything typed from the sheet. */
async function typeSheet(p, sheet, over = {}) {
  await openDevices(p);
  button(p, 'Join my account…').click();
  await until(() => !!button(p, 'Join this account'));
  const f = fields(p);
  typed(f.code, over.code ?? sheet.code);
  typed(f.pass, over.pass ?? WORDS);
  typed(f.proof, over.proof ?? sheet.proof.join('\n'));
  return f;
}
const check = async (p, said) => {
  button(p, 'Check').click();
  await until(() => said.test(dialog(p).textContent));
};

test('only a device with nothing is offered Join; any other is told what to do', async () => {
  const bare = await person();
  assert.equal(bare.model.canJoin, true);
  assert.match(bare.root.textContent, /Is your account protected by a safety code/);
  await openDevices(bare);
  assert.equal(!!button(bare, 'Join my account…'), true);
  const busy = await person();
  await busy.model.addRoom(newRoomSecret(), 'Club');
  assert.equal(busy.model.canJoin, false);
  busy.ui.renderStage(); // the stage is drawn again when the person picks a room
  assert.equal(/Is your account protected by a safety code/.test(busy.root.textContent), false);
  await openDevices(busy);
  assert.equal(!!button(busy, 'Join my account…'), false);
  assert.match(dialog(busy).textContent, /must have nothing of its own/);
  await assert.rejects(busy.model.joinAccount({ code: 'x', passphrase: null, proof: [] }),
    /account of its own already/);
});

test('the typing check says which account, and each mistake in its own words', async () => {
  const sheet = await protectedAccount();
  const p = await person();
  const f = await typeSheet(p, sheet);
  const join = button(p, 'Join this account');
  assert.equal(join.disabled, true, 'not before it was checked');
  await check(p, /This joins account \S{6}, generation 1\. Correct\?/);
  assert.equal(join.disabled, false);
  assert.match(dialog(p).textContent, new RegExp(`account ${sheet.member.slice(0, 6)}`));
  typed(f.pass, 'another passphrase'); // anything typed after a check needs a new check
  assert.equal(join.disabled, true);
  assert.equal(/This joins account/.test(dialog(p).textContent), false);
  await check(p, /do not belong to this account/);
  typed(f.pass, 'short');
  await check(p, /at least 8 characters/);
  typed(f.pass, WORDS);
  typed(f.code, sheet.code.replace(/.$/, (c) => (c === '0' ? '1' : '0'))); // a typo in the check
  await check(p, /typing mistake/);
  typed(f.code, 'not a code');
  await check(p, /not a safety code/);
  typed(f.code, sheet.code);
  typed(f.proof, sheet.proof[0].slice(5)); // a proof cut short
  await check(p, /not a valid proof/);
  typed(f.proof, 'not base64!');
  await check(p, /not a valid proof/);
  typed(f.proof, sheet.proof.join('\n'));
  f.none.checked = true; // the account has a passphrase, so "none" is wrong
  f.none.fire('change');
  await check(p, /do not belong to this account/);
});

test('Join asks first, makes the device a member that waits, and restarts', async () => {
  const sheet = await protectedAccount();
  const p = await person();
  await typeSheet(p, sheet);
  await check(p, /This joins account/);
  const reloads = [];
  location.reload = () => reloads.push(1);
  globalThis.confirm = () => false;
  button(p, 'Join this account').click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await p.kv.get('delegate'), undefined, 'a no changes nothing');
  assert.deepEqual(reloads, []);
  globalThis.confirm = () => true;
  button(p, 'Join this account').click();
  await until(() => reloads.length === 1);
  assert.match(toast(p), /Joined/);
  assert.equal((await p.kv.get('delegate')).awaiting, true);
  const bytes = (k, v) => (v instanceof Uint8Array ? 'bytes' : v);
  const dump = JSON.stringify(await p.kv.list(''), bytes);
  assert.equal(dump.includes(sheet.code.replaceAll('-', '')) || dump.includes(WORDS), false,
    'nothing of the code or passphrase is kept');
  assert.equal(fields(p).pass.value, '', 'and the typed passphrase is gone from the screen');
});

test('the typed pair is wiped when the dialog is closed', async () => {
  const sheet = await protectedAccount();
  const p = await person();
  const f = await typeSheet(p, sheet);
  assert.equal(f.pass.value, WORDS);
  dialog(p).close();
  assert.equal(f.pass.value + f.code.value, '');
});

test('a device that joined waits: the stage and the devices page say for what', async () => {
  const sheet = await protectedAccount();
  const first = await person();
  await first.model.joinAccount({
    code: sheet.code, passphrase: WORDS, proof: sheet.proof.map((s) => Uint8Array.from(
      Buffer.from(s, 'base64url'),
    )), alias: 'Phone',
  });
  const p = await person(first.kv); // after the restart
  assert.equal(p.model.awaitingGrant, true);
  assert.equal(p.model.canJoin, false);
  assert.match(p.root.textContent, /Waiting for one of your devices/);
  assert.match(p.root.textContent, /No broker is switched on/, 'this build has none on');
  assert.equal(!!find(p.root, 'button', 'Network settings')[0], true);
  const status = (value) => {
    Object.defineProperty(p.model, 'joinStatus', { get: () => value, configurable: true });
    p.model.emit('join', value);
  };
  status('waiting');
  assert.match(p.root.textContent, /Open knot on a device you already use/);
  assert.equal(/No broker is switched on/.test(p.root.textContent), false);
  status('replaced');
  assert.match(p.root.textContent, /A newer sheet replaced the one you typed/);
  await openDevices(p);
  assert.match(dialog(p).textContent, /Waiting for one of your devices/);
  assert.match(dialog(p).textContent, /Add a device/);
  globalThis.confirm = () => true;
  button(p, 'Take this device out of the account').click();
  await until(async () => (await first.kv.get('delegate')) === undefined);
  status('granted');
  assert.match(toast(p), /A device let this one in/);
});

test('Check my sheet: a protected account\'s page tells a good sheet from a bad one', async () => {
  const sheet = await protectedAccount();
  const p = sheet.owner;
  await openDevices(p);
  assert.match(dialog(p).textContent, /open Settings, then Devices, then Join my account/);
  assert.equal(/comes with a later update/.test(dialog(p).textContent), false);
  button(p, 'Check my sheet…').click();
  await until(() => !!button(p, 'Check'));
  const f = fields(p);
  typed(f.code, sheet.code);
  typed(f.pass, WORDS);
  button(p, 'Check').click();
  await until(() => /matches account \S{6} \(generation 1\)/.test(dialog(p).textContent));
  typed(f.pass, 'a wrong passphrase');
  assert.equal(/matches account/.test(dialog(p).textContent), false, 'a change clears the answer');
  button(p, 'Check').click();
  await until(() => /do not belong to this account/.test(dialog(p).textContent));
  typed(f.pass, WORDS);
  p.model.checkSheet = async () => { throw new JoinError('old_sheet'); }; // a later sheet exists
  button(p, 'Check').click();
  await until(() => /newer sheet replaced this one/.test(dialog(p).textContent));
  dialog(p).close();
  assert.equal(f.code.value + f.pass.value, '');
});
