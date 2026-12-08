// Protect through the real UI over a fake DOM: the section and its gate, the dialog (passphrase
// typed twice, the meter, the devices to keep), the sheet that shows the code once, the page of a
// protected account, and the bar that asks again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, find } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { REPLACE_LEVEL } from '../src/crypto/chain.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { MemoryKV } from '../src/store/kv.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
import { until } from './fakes.js';

const { root: rootA } = installFakeDom();
const models = [];
const original = { confirm: globalThis.confirm, print: window.print, reload: location.reload };
test.afterEach(() => {
  models.splice(0).forEach((m) => m.rooms.forEach((r) => r.stop()));
  Object.assign(globalThis, { confirm: original.confirm });
  window.print = original.print;
  location.reload = original.reload;
  document.children = [];
});

const WORDS = 'correct horse battery staple';

async function person(opts = {}, kv = new MemoryKV()) {
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  const root = new rootA.constructor('div');
  return { kv, model, root, ui: mountUi(root, model, { protectLevel: PROTOCOL, ...opts }) };
}

const dialog = (p) => p.root.querySelector('dialog');
const button = (p, label) => find(dialog(p), 'button', label)[0];
const readOnly = (el) => el.getAttribute('readOnly') !== null;
const shown = (p) => dialog(p).querySelectorAll('textarea').filter(readOnly);
const typed = (el, value) => { el.value = value; el.fire('input'); };
const toast = (p) => p.ui.toast.textContent;

async function openDevices(p) {
  find(p.root, 'button', 'Settings')[0].click();
  button(p, 'Devices').click();
  await until(() => /Protect your account|Your account is protected/.test(dialog(p).textContent));
}
const passwords = (p) => dialog(p).querySelectorAll('input').filter((i) => i.type === 'password');
const boxes = (p) => dialog(p).querySelectorAll('input').filter((i) => i.type === 'checkbox');

async function openFlow(p) {
  await openDevices(p);
  button(p, 'Protect…').click();
  await until(() => !!button(p, 'Protect account'));
}

test('the Protect section is on the original device, and off while this build is too old', async () => {
  for (const level of [PROTOCOL, PROTOCOL + 1]) {
    const p = await person({ protectLevel: level });
    await p.model.addRoom(newRoomSecret(), 'Club');
    await openDevices(p);
    assert.match(dialog(p).textContent, /holds the only key of your account/);
    assert.equal(button(p, 'Protect…').disabled, level > PROTOCOL);
    assert.equal(/newer version of knot/.test(dialog(p).textContent), level > PROTOCOL);
  }
  // the real build: Protect is offered exactly from the protocol level that reads chains
  const real = await person({ protectLevel: undefined });
  await real.model.addRoom(newRoomSecret(), 'Club');
  await openDevices(real);
  assert.equal(button(real, 'Protect…').disabled, PROTOCOL < REPLACE_LEVEL);
});

test('the dialog: a short or different passphrase is refused, the meter speaks, none needs a yes', async () => {
  const p = await person();
  await p.model.addRoom(newRoomSecret(), 'Club');
  await openFlow(p);
  const [pass, again] = passwords(p);
  typed(pass, 'aaaaaaaa');
  assert.match(dialog(p).textContent, /Easy to guess/);
  typed(pass, WORDS);
  assert.match(dialog(p).textContent, /Good\./);
  typed(pass, 'short');
  button(p, 'Protect account').click();
  assert.match(toast(p), /at least 8 characters/);
  typed(pass, WORDS);
  typed(again, 'something else');
  button(p, 'Protect account').click();
  assert.match(toast(p), /two passphrases differ/);
  const asked = [];
  globalThis.confirm = (text) => { asked.push(text); return false; };
  typed(again, WORDS);
  button(p, 'Protect account').click();
  await until(() => asked.length === 1);
  assert.match(asked[0], /Protect the account now\?/);
  assert.equal(await p.kv.get('protect'), undefined);
  assert.equal(p.model.identity.cert, null, 'nothing was done');
  // none: the passphrase boxes go, the meter goes, a warning comes first
  const [none] = boxes(p);
  none.checked = true;
  none.fire('change');
  assert.equal(pass.disabled && again.disabled, true);
  asked.length = 0;
  button(p, 'Protect account').click();
  await until(() => asked.length === 1);
  assert.match(asked[0], /Without a passphrase/);
});

test('protecting: the sheet shows the code once, Done waits for the tick, the device restarts', async () => {
  const kv = new MemoryKV();
  const p = await person({}, kv);
  await p.model.addRoom(newRoomSecret(), 'Club');
  await openFlow(p);
  const [pass, again] = passwords(p);
  typed(pass, WORDS);
  typed(again, WORDS);
  const [reloads, prints] = [[], []];
  location.reload = () => reloads.push(1);
  window.print = () => prints.push(1);
  button(p, 'Protect account').click();
  await until(() => /Your safety sheet/.test(dialog(p).textContent));
  const code = dialog(p).querySelector('.safety-code').textContent;
  assert.match(code, /^1(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
  const [codeField, proofField] = shown(p);
  assert.equal(codeField.value, code);
  const record = await kv.get('delegate');
  assert.deepEqual(proofField.value.split('\n'), record.chain, 'the proof is the chain');
  assert.equal(dialog(p).querySelectorAll('svg').length >= 1, true, 'and its QR code');
  assert.match(dialog(p).textContent, /passphrase is not on this sheet/);
  assert.equal(dialog(p).textContent.includes(WORDS), false);
  // nothing of the code or passphrase on the device
  const dump = JSON.stringify(await kv.list(''), (k, v) => (v instanceof Uint8Array ? 'bytes' : v));
  assert.equal(dump.includes(code.replaceAll('-', '')) || dump.includes(WORDS), false);

  const done = button(p, 'Done');
  assert.equal(done.disabled, true);
  globalThis.confirm = () => false; // leaving asks while the code is not saved
  let kept = 0;
  dialog(p).fire('cancel', { preventDefault: () => kept++ });
  assert.equal(kept, 1);
  assert.equal(dialog(p).open, true);

  button(p, 'Print').click();
  assert.equal(prints.length, 1);
  const sheet = document.querySelector('.print-sheet');
  assert.match(sheet.textContent, /knot safety sheet/);
  assert.equal(sheet.textContent.includes(code), true);
  assert.equal(sheet.textContent.includes(WORDS), false);
  window.fire('afterprint');
  assert.equal(document.querySelector('.print-sheet'), null, 'taken away after printing');

  const [saved] = boxes(p);
  saved.checked = true;
  saved.fire('change');
  assert.equal(done.disabled, false);
  done.click();
  assert.equal(dialog(p).open, false);
  assert.deepEqual(reloads, [1]);
});

test('devices to keep: ticked by default, one that cannot be kept holds Protect back until unticked', async () => {
  const p = await person();
  await p.model.addRoom(newRoomSecret(), 'Club');
  const real = p.model.deviceRows.bind(p.model);
  const phone = { pub: 'ZZZZZZZZ', alias: 'Phone', self: false, original: false, pv: null };
  p.model.deviceRows = () => [...real(), phone]; // a linked device we have not heard from
  await openFlow(p);
  assert.match(dialog(p).textContent, /Open knot once on Phone/);
  assert.equal(button(p, 'Protect account').disabled, true);
  const [pass, again] = passwords(p);
  const keepPhone = boxes(p)[1]; // the first box is "no passphrase"
  assert.equal(keepPhone.checked, true);
  keepPhone.checked = false;
  keepPhone.fire('change');
  assert.equal(button(p, 'Protect account').disabled, false);
  const calls = [];
  const protect = p.model.protectAccount.bind(p.model);
  p.model.protectAccount = (args) => { calls.push(args); return protect(args); };
  typed(pass, WORDS);
  typed(again, WORDS);
  button(p, 'Protect account').click();
  await until(() => /Your safety sheet/.test(dialog(p).textContent));
  assert.deepEqual(calls.map((c) => c.keep), [[]], 'the phone was left out of statement 1');
});

test('a protected account: its page shows the proof and how to add a device', async () => {
  const kv = new MemoryKV();
  const first = await person({}, kv);
  await first.model.addRoom(newRoomSecret(), 'Club');
  const { proof } = await first.model.protectAccount({ passphrase: WORDS, level: PROTOCOL });
  first.model.rooms.forEach((r) => r.stop());
  const p = await person({}, kv); // after the restart
  assert.equal(p.model.isProtected, true);
  await openDevices(p);
  assert.match(dialog(p).textContent, /Your account is protected/);
  assert.deepEqual(shown(p)[0].value.split('\n'), proof);
  assert.match(dialog(p).textContent, /open Settings, then Devices, then Join my account/);
  assert.equal(/Add a new device to this one|Create code|Protect…/.test(dialog(p).textContent), false);
  assert.equal(/original device|can link devices/.test(dialog(p).textContent), false);
  assert.equal(p.model.deviceRows().some((row) => row.original), false, 'no original device');
  assert.equal(!!button(p, 'Take this device out of the account'), true);
  const prints = [];
  window.print = () => prints.push(1);
  button(p, 'Print').click();
  assert.equal(prints.length, 1);
  assert.equal(document.querySelector('.print-sheet').textContent.includes('Safety code'), false);
});

test('the bar asks again: for an original device with a room, later for a week, not otherwise', async () => {
  let now = 1_800_000_000_000;
  const clock = { now: () => now };
  const bare = await person(clock);
  await bare.ui.protectBar.check();
  assert.equal(bare.ui.protectBar.node.hidden, true, 'nothing to lose yet');
  const p = await person(clock);
  await p.model.addRoom(newRoomSecret(), 'Club');
  await p.ui.protectBar.check();
  const bar = p.ui.protectBar.node;
  assert.equal(bar.hidden, false);
  assert.match(bar.textContent, /not protected yet/);
  find(bar, 'button', 'Later')[0].click();
  await until(() => bar.hidden === true);
  assert.equal((await p.kv.get('protectask')).later, now + 7 * 24 * 3_600_000);
  now += 6 * 24 * 3_600_000;
  await p.ui.protectBar.check();
  assert.equal(bar.hidden, true);
  now += 2 * 24 * 3_600_000;
  await p.ui.protectBar.check();
  assert.equal(bar.hidden, false);
  find(bar, 'button', 'Protect')[0].click(); // opens the devices page
  await until(() => /Protect your account/.test(dialog(p).textContent));
  const tooOld = await person({ ...clock, protectLevel: PROTOCOL + 1 });
  await tooOld.model.addRoom(newRoomSecret(), 'Club');
  await tooOld.ui.protectBar.check();
  assert.equal(tooOld.ui.protectBar.node.hidden, true, 'not while this build cannot protect');
});

test('a protected device can leave the account: it starts over with a new identity', async () => {
  const kv = new MemoryKV();
  const first = await person({}, kv);
  await first.model.addRoom(newRoomSecret(), 'Club');
  const { member } = await first.model.protectAccount({ passphrase: WORDS, level: PROTOCOL });
  first.model.rooms.forEach((r) => r.stop());
  const p = await person({}, kv);
  assert.equal(p.model.identity.member, member);
  await openDevices(p);
  button(p, 'Take this device out of the account').click();
  await until(async () => (await kv.get('delegate')) === undefined);
  const after = await person({}, kv); // the next start
  assert.equal(after.model.isProtected, false);
  assert.notEqual(after.model.identity.member, member);
  assert.equal(after.model.rooms.size, 1, 'the rooms and their history stay');
});
