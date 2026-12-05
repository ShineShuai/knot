// Join through the app model: a device with nothing joins a protected account with the safety
// code, the passphrase and the proof; it restarts as a device of that account and holds the
// channel its other devices meet new ones on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { JoinError, parseProof } from '../src/crypto/join.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { toB64u } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { PROTOCOL } from '../src/version.js';

installFakeDom();
const models = [];
test.afterEach(() => models.splice(0).forEach((m) => m.rooms.forEach((r) => r.stop())));

const PASS = 'correct horse';
async function person(kv = new MemoryKV()) {
  const settings = { ...DEFAULTS, name: 'Ada', brokersEnabled: false, brokers: [] };
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  const model = new AppModel({ kv, identity, settings, iceServers: () => [] });
  await model.load();
  models.push(model);
  return { kv, model };
}

/** Ada's original device protects the account; her device after the restart is returned. */
async function protectedAccount() {
  const first = await person();
  await first.model.addRoom(newRoomSecret(), 'Club');
  const done = await first.model.protectAccount({ passphrase: PASS, level: PROTOCOL });
  first.model.rooms.forEach((r) => r.stop());
  return { ...done, ada: await person(first.kv) };
}

test('a fresh device joins a protected account and restarts as one of its devices', async () => {
  const { code, proof, member, ada } = await protectedAccount();
  const fresh = await person();
  const typed = { code: code.toLowerCase(), passphrase: PASS, proof: parseProof(proof.join('\n')) };
  assert.deepEqual(await fresh.model.previewJoin(typed), { member, generation: 1 });
  const done = await fresh.model.joinAccount({ ...typed, alias: 'Phone' });
  assert.deepEqual([done.member, done.generation, done.reload], [member, 1, true]);
  assert.equal(await fresh.kv.get('join'), undefined);
  const phone = await person(fresh.kv); // after the restart
  assert.equal(phone.model.isProtected, true);
  assert.equal(phone.model.identity.member, member);
  assert.equal(phone.model.identity.cert.n, 'Phone');
  assert.equal(phone.model.identity.cert.g.k, 1);
  assert.deepEqual(phone.model.accountProof, proof);
  assert.notEqual(phone.model.identity.id, ada.model.identity.id, 'a key of its own');
  const [mine, hers] = [phone.model.identity.rendezvous, ada.model.identity.rendezvous];
  assert.equal(toB64u(mine), toB64u(hers), 'the channel Ada\'s devices wait on');
});

test('a wrong pair is refused and leaves the device as it was', async () => {
  const { code, proof } = await protectedAccount();
  const fresh = await person();
  const before = fresh.model.identity.id;
  const bytes = parseProof(proof.join('\n'));
  const wrong = { code, passphrase: 'correct horses', proof: bytes };
  await assert.rejects(fresh.model.joinAccount(wrong),
    (err) => err instanceof JoinError && err.code === 'wrong_pair');
  assert.equal(await fresh.kv.get('join'), undefined);
  assert.equal(fresh.model.identity.cert, null);
  assert.equal((await person(fresh.kv)).model.identity.id, before);
});

test('only a device with no account of its own joins: no rooms, no certificate', async () => {
  const { code, proof } = await protectedAccount();
  const bytes = parseProof(proof.join('\n'));
  const used = await person();
  await used.model.addRoom(newRoomSecret(), 'Mine');
  await assert.rejects(used.model.joinAccount({ code, passphrase: PASS, proof: bytes }),
    /account of its own already/);
  const again = await person(); // a joined device cannot join again
  await again.model.joinAccount({ code, passphrase: PASS, proof: bytes });
  const joined = await person(again.kv);
  await assert.rejects(joined.model.joinAccount({ code, passphrase: PASS, proof: bytes }),
    /account of its own already/);
});
