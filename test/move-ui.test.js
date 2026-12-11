// The Move wizard through the real UI over a fake DOM, from the sheet of the old account to the
// bar that follows the reset, and the reset of a device whose account was closed elsewhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, find } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { MemoryKV } from '../src/store/kv.js';
import { open, restore } from '../src/store/backup.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
import { until } from './fakes.js';

const { root: rootA } = installFakeDom();
const models = [];
const original = { confirm: globalThis.confirm, reload: location.reload };
test.afterEach(() => {
  models.splice(0).forEach((m) => { m.stop(); });
  Object.assign(globalThis, { confirm: original.confirm });
  location.reload = original.reload;
  document.children = [];
});

const WORDS = 'correct horse battery staple';
const NEXT = 'a different passphrase';
const BACKUP_PASS = 'backup passphrase';

async function person(kv = new MemoryKV(), extra = {}) {
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  const [root, saved, reloads] = [new rootA.constructor('div'), [], []];
  const opts = {
    protectLevel: PROTOCOL, backupIterations: 1000, reload: () => reloads.push(1), ...extra,
    saveFile: (name, bytes) => saved.push([name, bytes]),
  };
  return { kv, model, root, saved, reloads, ui: mountUi(root, model, opts) };
}

/** A protected account with a room that Ada owns, after the restart. */
async function protectedWithClub() {
  const kv = new MemoryKV();
  const first = await person(kv);
  await first.model.createRoom('Club');
  const sheet = await first.model.protectAccount({ passphrase: WORDS, level: PROTOCOL });
  first.model.stop();
  return { ...sheet, kv, p: await person(kv) };
}

const dialog = (p) => p.root.querySelector('dialog');
const button = (p, label) => find(dialog(p), 'button', label)[0];
const typed = (el, value) => { el.value = value; el.fire('input'); };
const inputs = (p, type) => dialog(p).querySelectorAll('input').filter((i) => i.type === type);
const text = (p) => dialog(p).textContent;
const click = async (p, label, until_ = null) => {
  await until(() => !!button(p, label));
  button(p, label).click();
  if (until_) await until(() => until_.test(text(p)));
};

async function openDevices(p) {
  find(p.root, 'button', 'Settings')[0].click();
  button(p, 'Devices').click();
  await until(() => /Your account is protected/.test(text(p)));
}

test('a protected account offers Move; a closed one offers neither Move nor Replace', async () => {
  const { p, code } = await protectedWithClub();
  await openDevices(p);
  assert.equal(!!button(p, 'Move to a new account…'), true);
  assert.equal(!!button(p, 'Replace…'), true);
  dialog(p).close();
  const fresh = await p.model.makeMoveAccount({ newPassphrase: null });
  await p.model.moveAway({ code, passphrase: WORDS, to: fresh.member });
  await until(() => p.ui.endedBar.hidden === false);
  await openDevices(p);
  assert.equal(/Move to a new account|Replace the safety code/.test(text(p)), false);
});

test('the Move wizard: the sheet, the handover, a checked backup, the reset', async () => {
  const { p, code, kv } = await protectedWithClub();
  globalThis.confirm = () => true;
  await openDevices(p);
  await click(p, 'Move to a new account…', /A Move makes a new account/);
  await click(p, 'Next', /Type the code and passphrase of the account you move away from/);
  // 1: the current pair, checked before anything is done
  typed(inputs(p, 'text')[0], code);
  typed(inputs(p, 'password')[0], 'not the passphrase');
  button(p, 'Check').click();
  await until(() => /do not belong to this account/.test(text(p)));
  assert.equal(button(p, 'Next').disabled, true);
  typed(inputs(p, 'password')[0], WORDS);
  button(p, 'Check').click();
  await until(() => /This sheet matches account/.test(text(p)));
  await click(p, 'Next', /Choose the passphrase of the new safety code/);
  // 2: the new account
  const [pass, again] = inputs(p, 'password');
  typed(pass, 'short');
  button(p, 'Make the new account').click();
  assert.match(p.ui.toast.textContent, /at least 8 characters/);
  typed(pass, NEXT);
  typed(again, NEXT);
  button(p, 'Make the new account').click();
  await until(() => /The new safety sheet/.test(text(p)));
  // 3: the sheet, shown once
  const newCode = dialog(p).querySelector('.safety-code').textContent;
  assert.match(newCode, /^1(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
  assert.notEqual(newCode, code);
  const readOnly = (el) => el.getAttribute('readOnly') !== null;
  const proof = dialog(p).querySelectorAll('textarea').filter(readOnly)[1].value;
  assert.equal(proof.split('\n').length, 1, 'statement 1 of the new account');
  assert.equal(button(p, 'Next').disabled, true, 'not before it is written down');
  const [saved] = inputs(p, 'checkbox');
  saved.checked = true;
  saved.fire('change');
  await click(p, 'Next', /You own 1 rooms/);
  assert.equal(p.model.accountEnded, false, 'nothing is closed yet');
  // 4: hand over and close
  await click(p, 'Close the old account', /The reset deletes everything/);
  assert.equal(p.model.accountEnded, true);
  assert.equal(p.ui.endedBar.hidden, false, 'every screen says so now');
  // 5: a backup file, saved and read back
  const [bpass, bagain] = inputs(p, 'password');
  typed(bpass, 'short');
  button(p, 'Save backup').click();
  await until(() => /at least 8/.test(text(p)));
  typed(bpass, BACKUP_PASS);
  typed(bagain, BACKUP_PASS);
  button(p, 'Save backup').click();
  await until(() => p.saved.length === 1);
  assert.equal(button(p, 'Next').disabled, true, 'saved is not yet checked');
  const file = inputs(p, 'file')[0];
  file.files = [{ arrayBuffer: async () => p.saved[0][1] }];
  button(p, 'Check the file').click();
  await until(() => /Backup checked: 1 rooms/.test(text(p)));
  await click(p, 'Next', /deletes everything on this device/);
  // 6: reset
  assert.equal(button(p, 'Reset this device').disabled, true);
  const [sure] = inputs(p, 'checkbox');
  sure.checked = true;
  sure.fire('change');
  button(p, 'Reset this device').click();
  await until(() => p.reloads.length === 1);
  assert.deepEqual((await kv.list('')).map(([key]) => key), ['move']);
  const note = await kv.get('move');
  assert.equal(note.step, 'join');
  assert.equal(note.proof.join('\n'), proof);
  assert.equal(note.oldMember, p.model.identity.member);

  // the device starts over: a bar says what is next, and Join knows it is the first device
  const q = await person(kv);
  assert.equal(q.ui.moveBar.hidden, false);
  assert.match(q.ui.moveBar.textContent, /join it with its safety code and proof/);
  find(q.ui.moveBar, 'button', 'Join the new account…')[0].click();
  await until(() => /first device of the new account/.test(text(q)));
  assert.equal(inputs(q, 'text').length > 0, true);
  const area = dialog(q).querySelector('textarea');
  assert.equal(area.value, proof, 'the proof is already there');
  typed(inputs(q, 'text')[0], newCode);
  typed(inputs(q, 'password')[0], NEXT);
  button(q, 'Check').click();
  await until(() => /This joins account/.test(text(q)));
  location.reload = () => {};
  button(q, 'Join this account').click();
  await until(async () => (await kv.get('move'))?.step === 'restore');
  assert.equal((await kv.get('delegate')).awaiting, false, 'the first device waits for no one');

  // the backup comes back (the backup page does it), and the bar is done with
  const snapshot = await open(new Uint8Array(p.saved[0][1]), BACKUP_PASS);
  await restore(kv, snapshot);
  q.model.stop();
  const r = await person(kv);
  assert.match(r.ui.moveBar.textContent, /Now restore your backup file/);
  assert.equal(r.model.rooms.size, 1);
  assert.equal([...r.model.rooms.values()][0].isOwner, true, 'the room is ours again');
  find(r.ui.moveBar, 'button', 'Done')[0].click();
  await until(() => r.ui.moveBar.hidden);
  assert.equal(await kv.get('move'), undefined);
});

test('a device whose account was closed shows it, and resets after a backup', async () => {
  const { p, code, kv } = await protectedWithClub();
  const fresh = await p.model.makeMoveAccount({ newPassphrase: null });
  await p.model.moveAway({ code, passphrase: WORDS, to: fresh.member });
  await until(() => p.ui.endedBar.hidden === false);
  assert.match(p.ui.endedBar.textContent, /closed by a Move/);
  find(p.ui.endedBar, 'button', 'Reset this device…')[0].click();
  await until(() => /deletes everything on this device/.test(text(p)));
  assert.equal(button(p, 'Reset this device').disabled, true);
  const [sure] = inputs(p, 'checkbox');
  sure.checked = true;
  sure.fire('change');
  button(p, 'Reset this device').click();
  await until(() => p.reloads.length === 1);
  const note = await kv.get('move');
  assert.deepEqual([note.step, note.newMember, note.proof], ['join', null, []]);
  assert.equal(note.oldMember, p.model.identity.member);
  assert.deepEqual((await kv.list('')).map(([key]) => key), ['move']);
});

test('giving up a Move forgets where it stood', async () => {
  const kv = new MemoryKV();
  await kv.put('move', { step: 'join', oldMember: 'abc', newMember: null, proof: [] });
  const p = await person(kv);
  assert.equal(p.ui.moveBar.hidden, false);
  globalThis.confirm = () => true;
  find(p.ui.moveBar, 'button', 'Give up')[0].click();
  await until(() => p.ui.moveBar.hidden);
  assert.equal(await kv.get('move'), undefined);
});
