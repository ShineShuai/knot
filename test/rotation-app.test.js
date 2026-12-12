// The working secret is changed when a device is removed, the code replaced or the account
// protected, and each device that stays gets the new one as a sealed grant: also one that was
// closed at the time, and one that joins later. A removed device gets none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { boxKeyKey, CHANNEL, deviceKey, grantKey } from '../src/chat/device-sync.js';
import { makeGrant } from '../src/crypto/channel-grant.js';
import { fromB64u, randomBytes, toB64u } from '../src/util/bytes.js';
import { PROTOCOL } from '../src/version.js';
import { newIdentity } from './helpers.js';
import { FakeBroker, until } from './fakes.js';
import {
  NEW_PASS, PASS, joined, pub, restart, stop, stopAll, trio,
} from './join-kit.js';

test.afterEach(stopAll);

/** The devices are one account on one working channel, changed `n` times. */
const together = (n, ...models) => models.every((m) => m.channelNumber === n
  && m.channelId === models[0].channelId);
/** The key of the grant that device `from` made for device `to`. */
const grantKeyOf = (to, from) => grantKey(pub(to), pub(from));
const announced = (ada, ...others) => others.every((m) => ada.sync.has(boxKeyKey(pub(m))));

test('removing a device changes the working secret for the devices that stay', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet));
  const [before, plain] = [ada.channelId, ada.sync.value(CHANNEL)];
  assert.equal(ada.channelNumber, 0);
  await ada.unlinkDevice(pub(tablet));
  await until(() => together(1, ada, phone));
  assert.notEqual(ada.channelId, before, 'a new channel');
  assert.equal(ada.sync.value(CHANNEL), plain, 'the old item is left as it was: not the carrier');
  assert.equal(await ada.kv.get('rotate'), undefined, 'done');
  // the devices still talk on it
  await until(() => ada.deviceRows().find((r) => r.pub === pub(phone))?.online);
  assert.equal(tablet.channelNumber === 1 && tablet.channelId === ada.channelId, false);
});

test('a device that was closed gets its grant when it meets another one', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet));
  const { kv } = phone;
  stop(phone);
  await ada.unlinkDevice(pub(tablet));
  await until(() => ada.channelNumber === 1);
  assert.equal(await kv.get('channel'), undefined, 'it was closed: it has not seen the rotation');
  const back = await restart(kv, 'Ada', broker);
  await until(() => together(1, ada, back)); // a grant, from the sync it has with Ada in a room
});

test('Replace changes the secret for the devices kept, not for the one left out', async () => {
  const broker = new FakeBroker();
  const { code, ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet));
  await ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL,
  });
  await until(() => together(1, ada, phone));
  assert.notEqual(tablet.channelNumber, 1, 'left out: it starts over, it gets nothing');
});

test('a device without a box key is waited for, and the job survives a restart', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet));
  const key = boxKeyKey(pub(phone));
  const real = ada.sync.items[key];
  // an announcement that is not the phone's: as if it had not announced one
  const forged = { k: real.v.k, g: 'A'.repeat(86) };
  await ada.sync.merge({ [key]: { v: forged, ms: Date.now() + 1000, c: 0, by: 'zz' } });
  const said = [];
  ada.on('rotation', (event) => said.push(event));
  await ada.unlinkDevice(pub(tablet));
  assert.deepEqual(said.at(-1), { waiting: ['Phone'] });
  assert.deepEqual(ada.rotationWaiting, ['Phone'], 'the devices page says so');
  assert.equal(ada.channelNumber, 0, 'nothing changed: Phone could not receive it');
  assert.deepEqual((await ada.kv.get('rotate')).to, [pub(phone)]);
  // the real announcement comes back (newer); the restarted device finishes the job
  await ada.sync.merge({ [key]: { ...real, ms: Date.now() + 5000 } });
  stop(ada);
  const again = await restart(ada.kv, 'Ada', broker);
  await until(() => together(1, again, phone));
  assert.equal(await again.kv.get('rotate'), undefined);
  assert.deepEqual(again.rotationWaiting, []);
});

test('a device that joins after a rotation is given the secret as it is now', async () => {
  const broker = new FakeBroker();
  const sheet = await trio(broker);
  const { ada, phone, tablet, club } = sheet;
  await until(() => announced(ada, phone, tablet));
  await ada.unlinkDevice(pub(tablet));
  await until(() => together(1, ada, phone));
  const laptop = await joined(broker, sheet, 'Laptop');
  await until(() => laptop.joinStatus === 'granted');
  assert.equal(laptop.channelNumber, 1, 'it is not the number of the shared item');
  await until(() => together(1, ada, phone, laptop));
  await until(() => laptop.rooms.has(club.id));
});

test('two devices that rotate at once end on one secret', async () => {
  const broker = new FakeBroker();
  const sheet = await trio(broker);
  const { ada, phone, tablet } = sheet;
  const laptop = await joined(broker, sheet, 'Laptop');
  await until(() => laptop.joinStatus === 'granted');
  await until(() => [ada, phone, tablet, laptop].every((m) => m.deviceRows().length === 4));
  await until(() => announced(ada, phone, tablet, laptop));
  await until(() => announced(phone, ada, tablet, laptop));
  await Promise.all([ada.unlinkDevice(pub(tablet)), phone.unlinkDevice(pub(laptop))]);
  await until(() => ada.channelNumber >= 1 && ada.channelId === phone.channelId
    && ada.channelNumber === phone.channelNumber);
  assert.equal(await ada.kv.get('rotate'), undefined);
  assert.equal(await phone.kv.get('rotate'), undefined);
});

test('a grant from a device that is not one of ours, or was removed, is not taken', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet));
  const toBoxPub = fromB64u(ada.sync.items[boxKeyKey(pub(phone))].v.k);
  const grantFrom = async (who) => ({
    v: await makeGrant(who, { to: pub(phone), toBoxPub, secret: randomBytes(16), n: 9 }),
    ms: Date.now() + 1000, c: 0, by: 'zz',
  });
  const stranger = await newIdentity(); // properly signed, by a key that is nobody's here
  const key = (who) => grantKey(pub(phone), toB64u(who.pub));
  await phone.sync.merge({ [key(stranger)]: await grantFrom(stranger) });
  // a device of ours that was removed: its `d:` item is null
  const gone = tablet.identity;
  const withdrawn = { v: null, ms: Date.now() + 1000, c: 0, by: 'zz' };
  await phone.sync.merge({ [deviceKey(pub(tablet))]: withdrawn });
  // the removed device writes its name back with a later stamp: the removal stays
  const back = { v: 'Tablet', ms: Date.now() + 9000, c: 0, by: 'zz' };
  assert.deepEqual(await phone.sync.merge({ [deviceKey(pub(tablet))]: back }), {});
  await phone.sync.merge({ [key(gone)]: await grantFrom(gone) });
  const { kv } = phone;
  stop(phone);
  const again = await restart(kv, 'Ada', broker); // load takes every grant there is
  assert.equal(again.channelNumber, 0, 'neither counted');
});

const live = (model, prefix) => model.sync.keys(prefix)
  .filter((key) => model.sync.value(key) !== null);

test('removing a device drops its box key and the grants that concern it', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet) && announced(phone, ada, tablet));
  await ada.unlinkDevice(pub(tablet));
  await until(() => together(1, ada, phone));
  const mine = (model) => [
    model.sync.value(boxKeyKey(pub(tablet))),
    live(model, 'w:').filter((key) => key.includes(pub(tablet))),
  ];
  assert.deepEqual(mine(ada), [null, []]);
  await until(() => mine(phone)[0] === null && mine(phone)[1].length === 0);
  assert.notEqual(phone.sync.value(boxKeyKey(pub(ada))), null, 'the others keep theirs');
});

test('a device that leaves by itself is dropped by the others the same way', async () => {
  const broker = new FakeBroker();
  const { ada, phone, tablet } = await trio(broker);
  await until(() => announced(ada, phone, tablet) && announced(tablet, ada, phone));
  await until(() => ada.deviceRows().find((r) => r.pub === pub(tablet))?.online);
  const gone = pub(tablet);
  await tablet.leaveLink();
  const dropped = (model) => model.sync.value(boxKeyKey(gone)) === null;
  await until(() => dropped(ada) && dropped(phone));
});

test('grants behind the number in use are dropped by the device they are for', async () => {
  const broker = new FakeBroker();
  const sheet = await trio(broker);
  const { ada, phone, tablet } = sheet;
  const laptop = await joined(broker, sheet, 'Laptop');
  await until(() => laptop.joinStatus === 'granted');
  await until(() => [ada, phone, tablet, laptop].every((m) => m.deviceRows().length === 4));
  await until(() => [phone, tablet, laptop].every((m) => announced(ada, m)));
  await until(() => [ada, tablet, laptop].every((m) => announced(phone, m)));
  await ada.unlinkDevice(pub(tablet)); // rotation 1, by Ada: grants for Phone and Laptop
  await until(() => together(1, ada, phone, laptop));
  const first = grantKeyOf(phone, ada);
  assert.equal(ada.sync.value(first)?.n ?? phone.sync.value(first)?.n, 1);
  await phone.unlinkDevice(pub(laptop)); // rotation 2, by Phone: a grant for Ada
  await until(() => together(2, ada, phone));
  // Phone's grant from Ada (number 1) is behind now: dropped, and Ada's own (from Phone, 2) stays
  await until(() => phone.sync.value(first) === null && ada.sync.value(first) === null);
  assert.notEqual(ada.sync.value(grantKeyOf(ada, phone)), null);
  assert.equal(ada.channelNumber, 2);
});
