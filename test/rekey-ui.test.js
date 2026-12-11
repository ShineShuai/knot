// Change the keys of the rooms when a device is unlinked, and the owner's one tap on a member's
// request, through the real UI over a fake DOM; and the model's side of asking other owners.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, find } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { REKEY_REQUEST, createEnvelope } from '../src/chat/envelope.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { MemoryKV } from '../src/store/kv.js';
import { randomBytes, toB64u } from '../src/util/bytes.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
import { newIdentity } from './helpers.js';
import { until } from './fakes.js';

const { root: rootA } = installFakeDom();
const models = [];
const original = { confirm: globalThis.confirm };
test.afterEach(() => {
  models.splice(0).forEach((m) => m.rooms.forEach((r) => r.stop()));
  Object.assign(globalThis, { confirm: original.confirm });
  document.children = [];
});

/** An original device that owns the room 'Club', and a phone that the model reports. */
async function person() {
  const kv = new MemoryKV();
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  const club = await model.createRoom('Club');
  const root = new rootA.constructor('div');
  const ui = mountUi(root, model, { protectLevel: PROTOCOL });
  const phone = {
    pub: toB64u(randomBytes(32)), alias: 'Phone', self: false, original: false, pv: PROTOCOL,
  };
  const real = model.deviceRows.bind(model);
  model.deviceRows = () => [...real(), phone];
  return { kv, model, root, ui, club, phone };
}

const dialog = (p) => p.root.querySelector('dialog');
const button = (p, label) => find(dialog(p), 'button', label)[0];
const toast = (p) => p.ui.toast.textContent;
async function openUnlink(p) {
  find(p.root, 'button', 'Settings')[0].click();
  button(p, 'Devices').click();
  await until(() => !!button(p, 'Unlink'));
  button(p, 'Unlink').click();
  await until(() => /keeps the room keys it already has/.test(dialog(p).textContent));
}

test('Unlink says what the device keeps and offers new keys for the rooms we own', async () => {
  const p = await person();
  await openUnlink(p);
  const box = dialog(p).querySelectorAll('input').find((i) => i.type === 'checkbox');
  assert.equal(box.checked, true, 'on by default');
  assert.match(dialog(p).textContent, /You own 1 rooms: their keys change now/);
  assert.equal(p.club.epoch, 0);
  button(p, 'Unlink').click();
  await until(() => p.club.epoch === 1);
  await until(() => /Rooms with new keys: 1/.test(toast(p)));
  assert.equal(p.model.deviceRows().length > 0, true);
  assert.equal(p.model.sync.value(`d:${p.phone.pub}`), null, 'the phone was unlinked');
});

test('the keys stay as they are when the person turns the choice off', async () => {
  const p = await person();
  await openUnlink(p);
  const box = dialog(p).querySelectorAll('input').find((i) => i.type === 'checkbox');
  box.checked = false;
  button(p, 'Unlink').click();
  await until(() => toast(p) === 'Unlinked.');
  assert.equal(p.club.epoch, 0);
});

test('the owner changes the keys with one tap on a member\'s request', async () => {
  const p = await person();
  const bob = await newIdentity();
  const ask = await createEnvelope(bob, p.club.hlc, p.club.id, REKEY_REQUEST, {}, 'Bob');
  // open until the keys change, as the real list is
  Object.defineProperty(p.club, 'rekeyRequests', {
    get: () => (p.club.roster.chain.some((env) => env.kind === 'rekey')
      ? [] : [{ id: bob.id, env: ask }]),
  });
  p.club.log.add(ask);
  p.ui.select(p.club);
  await until(() => /Bob asks the owner to change the room keys/.test(p.root.textContent));
  const tap = find(p.root, 'button', 'Change the keys now')[0];
  assert.equal(!!tap, true);
  tap.click();
  await until(() => p.club.epoch === 1);
  await until(() => find(p.root, 'button', 'Change the keys now').length === 0); // answered
});

test('only the owner is offered the tap', async () => {
  const p = await person();
  const bob = await newIdentity();
  const ask = await createEnvelope(bob, p.club.hlc, p.club.id, REKEY_REQUEST, {}, 'Bob');
  Object.defineProperty(p.club, 'rekeyRequests', { get: () => [{ id: bob.id, env: ask }] });
  Object.defineProperty(p.club, 'isOwner', { get: () => false });
  p.club.log.add(ask);
  p.ui.select(p.club);
  await until(() => /Bob asks the owner/.test(p.root.textContent));
  assert.equal(find(p.root, 'button', 'Change the keys now').length, 0);
});

test('asking the owners of other rooms: once a day a room, never our own', async () => {
  const p = await person();
  const asked = [];
  const other = (id) => ({
    id, roster: {}, isOwner: false, removed: false, requestRekey: async () => asked.push(id),
  });
  p.model.rooms.set('theirs', other('theirs'));
  p.model.rooms.set('also', other('also'));
  assert.deepEqual(p.model.rekeyReach, { owned: 1, others: 2 });
  assert.equal(await p.model.askRekeys(), 2);
  assert.deepEqual(asked.sort(), ['also', 'theirs']);
  assert.equal(await p.model.askRekeys(), 0, 'not again within a day');
  const saved = await p.kv.get('rekeyAsked');
  saved.also -= 25 * 60 * 60 * 1000; // a day and an hour ago
  await p.kv.put('rekeyAsked', saved);
  assert.equal(await p.model.askRekeys(), 1);
  assert.equal(asked.at(-1), 'also');
  p.model.rooms.delete('theirs');
  p.model.rooms.delete('also');
  assert.equal(await p.model.rekeyOwnedRooms(), 1, 'our own room');
});

test('members on an older app are named before new keys cut them off', async () => {
  const p = await person();
  assert.deepEqual(p.model.rekeyOlder, []);
  Object.defineProperty(p.club, 'appGaps', { get: () => ({ older: ['Bob', 'Cy'], newer: [] }) });
  assert.deepEqual(p.model.rekeyOlder, ['Bob', 'Cy']);
  await openUnlink(p);
  assert.match(dialog(p).textContent, /Bob, Cy: older app than yours\. They cannot follow new/);
  // the owner's tap on a request asks first, and a no changes nothing
  dialog(p).close();
  const bob = await newIdentity();
  const ask = await createEnvelope(bob, p.club.hlc, p.club.id, REKEY_REQUEST, {}, 'Bob');
  Object.defineProperty(p.club, 'rekeyRequests', {
    get: () => (p.club.roster.chain.some((env) => env.kind === 'rekey')
      ? [] : [{ id: bob.id, env: ask }]),
  });
  p.club.log.add(ask);
  p.ui.select(p.club);
  await until(() => /Bob asks the owner/.test(p.root.textContent));
  globalThis.confirm = () => false;
  find(p.root, 'button', 'Change the keys now')[0].click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(p.club.epoch, 0);
  globalThis.confirm = () => true;
  find(p.root, 'button', 'Change the keys now')[0].click();
  await until(() => p.club.epoch === 1);
});

test('without an older app nothing is said and nothing is asked', async () => {
  const p = await person();
  await openUnlink(p);
  assert.equal(/older app/.test(dialog(p).textContent), false);
});
