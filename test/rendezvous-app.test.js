// A new device joins a protected account and gets its rooms from a device that answers on the
// rendezvous channel: the working secret comes sealed from one device, the rooms follow over the
// working channel, and the other devices say that a device joined.
import test from 'node:test';
import assert from 'node:assert/strict';
import { find, installFakeDom } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { CHAIN, CHANNEL, RENDEZVOUS, deviceKey, joinedKey } from '../src/chat/device-sync.js';
import { keepList, makeStatement, verifyChain } from '../src/crypto/chain.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { parseProof } from '../src/crypto/join.js';
import { commitProtect } from '../src/crypto/protect.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { deriveAccount, readSafetyCode } from '../src/crypto/safety-code.js';
import { fromB64u, toB64u } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { mountUi } from '../src/ui/view.js';
import { PROTOCOL } from '../src/version.js';
import { newIdentity } from './helpers.js';
import { FakeBroker, FakeLink, until } from './fakes.js';

const { root: fakeRoot } = installFakeDom();
const models = [];
test.afterEach(() => models.splice(0).forEach((m) => m.stop()));

const PASS = 'correct horse';
const net = { brokersEnabled: true, brokers: ['wss://fake'] };
const open = async (identity, kv, name, broker, extra = {}) => {
  const settings = {
    ...DEFAULTS, name, ...net, ...extra, gatherTimeoutMs: 10, presenceIntervalMs: 60,
    connectTimeoutMs: 2000, messagesPerSecond: 1000,
  };
  const model = new AppModel({
    kv, identity, settings, iceServers: () => [], linkFactory: () => new FakeLink(),
    WS: broker.ws(),
  });
  await model.load();
  models.push(model);
  return model;
};
/** A device after a restart: what main.js does before the model. */
const restart = async (kv, name, broker, extra) => {
  await commitProtect(kv);
  return open(await applyDelegation(await loadIdentity(kv), kv), kv, name, broker, extra);
};
const stop = (...ms) => ms.forEach((m) => m.stop());

/** Ada's only device protects the account (it has one room) and restarts. */
async function protectedAda(broker) {
  const kv = new MemoryKV();
  const first = await open(await loadIdentity(kv), kv, 'Ada', broker);
  const club = await first.addRoom(newRoomSecret(), 'Club');
  const done = await first.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(first);
  return { ...done, kv, club, ada: await restart(kv, 'Ada', broker) };
}

/** A device with nothing joins with the pair and proof; it is returned after its restart. */
async function joined(broker, { code, proof }, alias = 'Phone', extra) {
  const kv = new MemoryKV();
  const fresh = await open(await loadIdentity(kv), kv, 'Ada', broker);
  await fresh.joinAccount({ code, passphrase: PASS, proof: parseProof(proof.join('\n')), alias });
  stop(fresh);
  return restart(kv, 'Ada', broker, extra);
}

test('a joined device gets the working secret and rooms from a device that answers', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada, club } = await protectedAda(broker);
  assert.equal(ada.sync.value(CHANNEL), undefined, 'a lone protected device has no channel yet');
  const phone = await joined(broker, { code, proof });
  assert.equal(phone.awaitingGrant, true);
  assert.equal(phone.rooms.size, 0);
  await until(() => phone.joinStatus === 'granted');
  assert.equal(phone.awaitingGrant, false);
  assert.equal(phone.sync.value(CHANNEL), ada.sync.value(CHANNEL), 'one working channel');
  assert.equal((await phone.kv.get('delegate')).awaiting, undefined, 'recorded as done');
  await until(() => phone.rooms.has(club.id)); // by the device sync, as for any linked device
  assert.equal(phone.rooms.get(club.id).label, 'Club');
  await until(() => phone.deviceRows().length === 2 && ada.deviceRows().length === 2);
  const row = ada.deviceRows().find((r) => r.pub === toB64u(phone.identity.pub));
  assert.equal(row.alias, 'Phone');
  assert.equal(phone.identity.awaiting, false);
});

test('the other devices say that a device joined, until the person says it was them', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof }, 'Phone');
  await until(() => phone.joinStatus === 'granted');
  assert.deepEqual(ada.joinedNotices.map((n) => n.name), ['Phone'], 'the one that let it in');
  assert.deepEqual(phone.joinedNotices, [], 'the new device itself is no news');
  const pub = toB64u(phone.identity.pub);
  assert.equal(ada.sync.value(joinedKey(pub)), 'Phone');
  // a second device joins: the first one (joined earlier, and a device of ours) hears of it
  const tablet = await joined(broker, { code, proof }, 'Tablet');
  await until(() => tablet.joinStatus === 'granted');
  await until(() => phone.joinedNotices.length === 1 && ada.joinedNotices.length === 2);
  assert.equal(phone.joinedNotices[0].name, 'Tablet', 'not Ada\'s own device, not itself');
  await ada.dismissJoined();
  assert.deepEqual(ada.joinedNotices, []);
  const again = await restart(ada.kv, 'Ada', broker); // the notice stays answered after a restart
  assert.deepEqual(again.joinedNotices, []);
});

test('removing a device that joined takes its notice away', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof });
  await until(() => phone.joinStatus === 'granted');
  assert.equal(ada.joinedNotices.length, 1);
  await ada.unlinkDevice(toB64u(phone.identity.pub));
  assert.deepEqual(ada.joinedNotices, []);
});

test('a device calls until one of the account answers, however late it comes online', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada, kv } = await protectedAda(broker);
  stop(ada);
  const phone = await joined(broker, { code, proof });
  await until(() => phone.joinStatus === 'waiting');
  assert.equal(phone.awaitingGrant, true);
  await restart(kv, 'Ada', broker); // Ada's device comes online
  await until(() => phone.joinStatus === 'granted');
  assert.equal(phone.awaitingGrant, false);
});

test('a device that joined before a restart asks again, and keeps what it was given', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof });
  await until(() => phone.joinStatus === 'granted');
  const { kv } = phone;
  stop(phone);
  const again = await restart(kv, 'Ada', broker);
  assert.equal(again.awaitingGrant, false);
  assert.equal(again.sync.value(CHANNEL), ada.sync.value(CHANNEL));
  assert.equal(again.joinStatus, null);
});

test('a later statement replaced the sheet: the new device is told and gets nothing', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  // statement 2, as a Replace made elsewhere would write it (the account key is the pair's)
  const account = await deriveAccount(await readSafetyCode(code), PASS);
  const chain = (await verifyChain(fromB64u(ada.identity.cert.r), ada.identity.chain)).chain;
  const next = await newIdentity();
  const second = await makeStatement(account.key, {
    r: chain.r, n: 2, prev: chain.head, t: next.pub, ms: Date.now() + 1,
    keep: await keepList([ada.identity.pub]),
  });
  account.erase();
  await ada.sync.set({ [CHAIN]: [...proof, toB64u(second.bytes)] });
  const phone = await joined(broker, { code, proof });
  await until(() => phone.joinStatus === 'replaced');
  assert.equal(phone.sync.value(CHANNEL), undefined);
  assert.equal(phone.awaitingGrant, true, 'it still has nothing');
  assert.deepEqual(ada.joinedNotices, []);
});

test('a device linked before Protect answers when the protected one is offline', async () => {
  const broker = new FakeBroker();
  const kv = new MemoryKV();
  const mainId = await loadIdentity(kv);
  const main = await open(mainId, kv, 'Ada', broker);
  const club = await main.addRoom(newRoomSecret(), 'Club');
  const [phoneId, phoneKv] = [await newIdentity(), new MemoryKV()];
  const first = await open(phoneId, phoneKv, '', broker);
  const { code: request, read } = await first.startLinking('One');
  await (await read((await main.linkDevice(request)).code)).apply();
  const one = await open(await applyDelegation(phoneId, phoneKv), phoneKv, '', broker);
  await until(() => main.deviceRows().length === 2 && one.deviceRows().length === 2);
  await until(() => main.replaceGate({ level: PROTOCOL }).ok);
  const done = await main.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(main);
  const ada = await restart(kv, 'Ada', broker);
  await until(() => one.sync.value(RENDEZVOUS) && one.sync.value(CHAIN)); // shared on the channel
  assert.equal(one.sync.value(CHAIN).length, 1);
  stop(ada); // only the device linked before Protect is online
  const tablet = await joined(broker, done, 'Tablet');
  await until(() => tablet.joinStatus === 'granted');
  await until(() => tablet.rooms.has(club.id));
  assert.deepEqual(one.joinedNotices.map((n) => n.name), ['Tablet']);
  assert.equal(one.deviceRows().some((r) => r.original), false, 'the root key is not a device');
  assert.equal(one.sync.has(deviceKey(toB64u(tablet.identity.pub))), true);
});

test('the notice is a bar with the device\'s name; "That was me" takes it away', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  const root = new fakeRoot.constructor('div');
  mountUi(root, ada, {});
  const bars = () => root.querySelectorAll('.update-bar').filter((el) => !el.hidden);
  assert.equal(bars().length, 0, 'nothing joined yet');
  const phone = await joined(broker, { code, proof }, 'Phone');
  await until(() => phone.joinStatus === 'granted');
  await until(() => bars().length === 1);
  assert.match(bars()[0].textContent, /A device joined your account: Phone/);
  assert.equal(find(bars()[0], 'button', 'Remove this device').length, 1, 'one device: removable');
  find(bars()[0], 'button', 'That was me')[0].click();
  await until(() => bars().length === 0);
});

test('a device that joined with the brokers off calls once they are switched on', async () => {
  const broker = new FakeBroker();
  const { code, proof } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof }, 'Phone', { brokersEnabled: false });
  assert.equal(phone.joinStatus, 'offline');
  await phone.updateSettings({ brokersEnabled: true });
  await until(() => phone.joinStatus === 'granted');
});

test('a device that was removed gets no second grant', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof }, 'Phone');
  await until(() => phone.joinStatus === 'granted');
  // a device that calls again within two seconds is answered once: let that pass, so that the
  // call below is judged on its own
  await new Promise((resolve) => setTimeout(resolve, 2100));
  // what the device keeps, copied before it learns of its removal (it then forgets the account)
  const kv = new MemoryKV();
  for (const [key, value] of await phone.kv.list('')) if (key !== 'sync') await kv.put(key, value);
  await kv.put('delegate', { ...(await phone.kv.get('delegate')), awaiting: true });
  await ada.unlinkDevice(toB64u(phone.identity.pub));
  stop(phone);
  const back = await restart(kv, 'Ada', broker);
  assert.equal(back.awaitingGrant, true);
  await until(() => back.joinStatus === 'waiting'); // its call went out
  const tablet = await joined(broker, { code, proof }, 'Tablet'); // and one that is let in
  await until(() => tablet.joinStatus === 'granted');
  await new Promise((resolve) => setTimeout(resolve, 500)); // an answer would have come by now
  assert.equal(back.awaitingGrant, true);
  assert.equal(back.sync.value(CHANNEL), undefined);
  assert.deepEqual(ada.joinedNotices.map((n) => n.name), ['Tablet']);
});

test('the waiting screen gives way to the rooms once a device lets the new one in', async () => {
  const broker = new FakeBroker();
  const { code, proof, club } = await protectedAda(broker);
  const phone = await joined(broker, { code, proof });
  const root = new fakeRoot.constructor('div');
  mountUi(root, phone, {});
  assert.equal(phone.awaitingGrant || phone.joinStatus === 'granted', true);
  await until(() => /Club/.test(root.textContent)); // the room is in the list
  assert.equal(/Waiting for one of your devices/.test(root.textContent), false);
  assert.equal(phone.joinStatus, 'granted');
});
