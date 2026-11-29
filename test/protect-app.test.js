// Protecting an account in the app model: the device swaps its key, restarts as a device of the
// chain, its rooms hold the statement, and other members judge the root key and the devices it
// certified by the statement. Nothing of the code or passphrase stays on the device.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { createEnvelope, statementOf } from '../src/chat/envelope.js';
import { REPLACE_LEVEL, keepHash } from '../src/crypto/chain.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { commitProtect } from '../src/crypto/protect.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { toB64u } from '../src/util/bytes.js';
import { HLC } from '../src/util/hlc.js';
import { MemoryKV } from '../src/store/kv.js';
import { PROTOCOL } from '../src/version.js';
import { newIdentity } from './helpers.js';
import { FakeBroker, FakeLink, until } from './fakes.js';
import { makeRoom, stopRooms } from './room-kit.js';
import { shuffled } from './chain-kit.js';

installFakeDom();
const models = [];
test.afterEach(() => { models.splice(0).forEach((m) => m.stop()); return stopRooms(); });

const PASS = 'correct horse';
const net = { brokersEnabled: true, brokers: ['wss://fake'] };
const open = async (identity, kv, name, broker) => {
  const settings = {
    ...DEFAULTS, name, ...net, gatherTimeoutMs: 10, presenceIntervalMs: 60,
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
/** The device after a restart: what main.js does before the model. */
const restart = async (kv, name, broker) => {
  await commitProtect(kv);
  return open(await applyDelegation(await loadIdentity(kv), kv), kv, name, broker);
};
const at = (identity, ms, roomId, body) => createEnvelope(
  identity, new HLC(() => ms, 0), roomId, 'text', body, 'Ada');
const replaces = (room) => room.log.list().filter((e) => e.kind === 'replace');
/** What a copy of the store holds, with keys and bytes made readable. */
const dumped = async (kv) => JSON.stringify(await kv.list(''), (k, v) => {
  if (v instanceof Uint8Array) return toB64u(v);
  const plain = !v || typeof v !== 'object' || Array.isArray(v)
    || Object.getPrototypeOf(v) === Object.prototype;
  return plain ? v : '[object]';
});

async function lone() {
  const [broker, kv] = [new FakeBroker(), new MemoryKV()];
  const root = await loadIdentity(kv);
  const model = await open(root, kv, 'Ada', broker);
  const secret = newRoomSecret();
  const room = await model.addRoom(secret, 'Room');
  return { broker, kv, root, model, secret, room };
}

test('Protect: a key of its own, a restart as a device of the chain, no secret kept', async () => {
  const { broker, kv, root, model, room } = await lone();
  await room.sendText('before');
  const result = await model.protectAccount({ passphrase: PASS, level: PROTOCOL });
  assert.match(result.code, /^1(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
  assert.deepEqual([result.member, result.reload, result.proof.length], [root.id, true, 1]);
  assert.equal(await kv.get('protect'), undefined);
  await assert.rejects(root.sign(new Uint8Array(1)), /erased/, 'the root key is let go of');
  const dump = await dumped(kv);
  assert.equal(dump.includes(result.code) || dump.includes(result.code.replaceAll('-', '')), false);
  assert.equal(dump.includes(PASS), false);
  model.stop();

  const again = await restart(kv, 'Ada', broker);
  assert.equal(again.isProtected, true);
  assert.deepEqual([again.identity.member, again.identity.cert.g.k], [root.id, 1]);
  assert.notEqual(again.identity.id, root.id);
  assert.deepEqual(again.accountProof, result.proof);
  const rows = again.deviceRows();
  assert.deepEqual(rows.map((r) => [r.self, r.original]), [[true, false]], 'no original device');
  const room2 = again.rooms.get(room.id);
  assert.equal(room2.generationOf(root.id), 1, 'the room holds the statement');
  assert.equal(replaces(room2).length, 1);
  assert.equal(room2.log.list().some((e) => e.body === 'before'), true);
  await room2.sendText('after');
  assert.equal(await room2.publishChain(again.identity.chain), 0, 'one statement, once');
  again.stop();

  const third = await restart(kv, 'Ada', broker);
  assert.equal(replaces(third.rooms.get(room.id)).length, 1);
  await assert.rejects(
    third.protectAccount({ passphrase: PASS, level: PROTOCOL }), /original device/);
});

test('other members: the root key counts before the statement, not after', async () => {
  const { broker, kv, root, model, secret, room } = await lone();
  // a stolen root key (a seed in memory is copied: erasing the original overwrites it)
  const key = root.privateKey instanceof Uint8Array ? root.privateKey.slice() : root.privateKey;
  const copy = Object.assign(Object.create(Object.getPrototypeOf(root)), root, { privateKey: key });
  await room.sendText('before');
  await model.protectAccount({ passphrase: PASS, level: PROTOCOL });
  const again = await restart(kv, 'Ada', broker);
  const mine = again.rooms.get(room.id);
  await mine.sendText('after');
  const ms1 = statementOf(replaces(mine)[0].body).ms;
  const bob = await makeRoom({ secret, name: 'Bob' });
  const late = await at(copy, ms1 + 5000, room.id, 'forged, after the statement');
  const early = await at(copy, ms1 - 5000, room.id, 'forged, before it');
  const history = [...mine.log.list(), late, early];
  for (const env of shuffled(history, 3)) await bob.receiveAdmin(env);
  await until(() => bob.parkedCount === 0 && bob.generationOf(root.id) === 1);
  const texts = bob.log.list().filter((e) => e.kind === 'text').map((e) => e.body).sort();
  assert.deepEqual(texts, ['after', 'before', 'forged, before it']);
  assert.equal(bob.dropped['retired key'].n >= 1, true);
});

async function withPhone() {
  const [broker, kv] = [new FakeBroker(), new MemoryKV()];
  const root = await loadIdentity(kv);
  const main = await open(root, kv, 'Ada', broker);
  const [pid, pkv] = [await newIdentity(), new MemoryKV()];
  const first = await open(pid, pkv, '', broker);
  const { code, read } = await first.startLinking('Phone');
  await (await read((await main.linkDevice(code)).code)).apply();
  const phone = await open(await applyDelegation(pid, pkv), pkv, '', broker);
  const secret = newRoomSecret();
  const room = await main.addRoom(secret, 'Room');
  await until(() => main.replaceGate({ level: PROTOCOL }).ok); // the phone told us its level
  return { broker, kv, root, main, phone, phoneId: pid, secret, room };
}

test('Protect keeps the ticked linked devices; the others stop counting from it', async () => {
  for (const kept of [true, false]) {
    const w = await withPhone();
    const phonePub = toB64u(w.phoneId.pub);
    const result = await w.main.protectAccount({
      passphrase: PASS, keep: kept ? [phonePub] : [], level: PROTOCOL,
    });
    w.main.stop();
    const again = await restart(w.kv, 'Ada', w.broker);
    const st = statementOf(replaces(again.rooms.get(w.room.id))[0].body);
    const phoneKeep = toB64u(await keepHash(w.phoneId.pub));
    assert.deepEqual(st.keep.map(toB64u), kept ? [phoneKeep] : []);
    assert.equal(result.proof.length, 1);
    const bob = await makeRoom({ secret: w.secret, name: 'Bob' });
    const after = await at(w.phoneId, st.ms + 5000, w.room.id, 'phone, after the statement');
    const before = await at(w.phoneId, st.ms - 5000, w.room.id, 'phone, before it');
    for (const env of [...replaces(again.rooms.get(w.room.id)), after, before]) {
      await bob.receiveAdmin(env);
    }
    await until(() => bob.parkedCount === 0);
    const texts = bob.log.list().filter((e) => e.kind === 'text').map((e) => e.body).sort();
    assert.deepEqual(texts, kept ? ['phone, after the statement', 'phone, before it']
      : ['phone, before it'], kept ? 'kept' : 'not kept');
  }
});

test('Protect is refused where it cannot work, and leaves the device as it was', async () => {
  const w = await withPhone();
  const phonePub = toB64u(w.phoneId.pub);
  await assert.rejects(
    w.main.protectAccount({ passphrase: PASS, keep: ['nobody'], level: PROTOCOL }), /Not a device/);
  await assert.rejects(w.main.protectAccount({ passphrase: PASS, level: PROTOCOL + 1 }),
    (err) => err.gate?.behind.includes(phonePub) && err.gate.behind.length === 2);
  await assert.rejects(w.main.protectAccount({ passphrase: 'short', level: PROTOCOL }),
    { code: 'short_passphrase' });
  // what a build offers: Protect only from the protocol level that reads chains (see version.js)
  assert.equal(w.main.replaceGate().ok, PROTOCOL >= REPLACE_LEVEL);
  assert.equal(await w.kv.get('protect'), undefined);
  assert.equal(w.main.identity.cert, null);
  await w.main.rooms.get(w.room.id).sendText('still the root key'); // it still signs
  await assert.rejects(w.phone.protectAccount({ passphrase: PASS, level: PROTOCOL }),
    /original device/, 'a linked device has no root key to give up');
});
