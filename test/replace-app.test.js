// Replace the safety code over a fake broker: one typing on one device, the devices ticked keep
// working without a word, the others are retired and start over, the rooms learn the new
// statement, and new devices meet on a new channel with the new sheet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAIN, RENDEZVOUS } from '../src/chat/device-sync.js';
import { RendezvousDesk } from '../src/chat/rendezvous.js';
import { verifyChain } from '../src/crypto/chain.js';
import { replacePolicy } from '../src/crypto/replace.js';
import { fromB64u } from '../src/util/bytes.js';
import { PROTOCOL } from '../src/version.js';
import { FakeBroker, until } from './fakes.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { MemoryKV } from '../src/store/kv.js';
import { newIdentity } from './helpers.js';
import {
  NEW_PASS, PASS, joined, open, protectedAda, pub, restart, stop, stopAll, trio,
} from './join-kit.js';

test.afterEach(stopAll);

/** Do two devices hold the same rendezvous secrets (a list after a Replace)? */
const sameSecrets = (a, b) => JSON.stringify(a.sync.value(RENDEZVOUS))
  === JSON.stringify(b.sync.value(RENDEZVOUS));

test('Replace: the kept device goes on, the left-out one starts over, rooms learn', async () => {
  const broker = new FakeBroker();
  const { code, ada, phone, tablet, club } = await trio(broker);
  const [oldProof, oldRv] = [ada.sync.value(CHAIN), ada.sync.value(RENDEZVOUS)];
  const left = [];
  tablet.on('unlinked', () => left.push(1));
  const made = await ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL,
  });
  assert.equal(made.generation, 2);
  assert.equal(made.proof.length, 2);
  assert.equal(made.proof[0], oldProof[0], 'the proof goes on from the old one');
  assert.notEqual(made.code, code);
  assert.equal(ada.replacementsMade, 1);
  const channels = ada.sync.value(RENDEZVOUS);
  assert.equal(channels.length, 2, 'the new channel, then the one of the sheet it replaced');
  assert.notEqual(channels[0], oldRv, 'a new pair, a new channel');
  assert.equal(channels[1], oldRv);
  assert.deepEqual(ada.sync.value(CHAIN), made.proof);
  assert.deepEqual(ada.accountProof, made.proof);
  assert.deepEqual(ada.deviceRows().map((r) => r.pub).sort(), [pub(ada), pub(phone)].sort());
  // the kept device learns of it by the sync, without a word from its person
  const sameChannel = () => sameSecrets(phone, ada);
  await until(() => phone.replacementsMade === 1 && sameChannel());
  assert.deepEqual(phone.accountProof, made.proof);
  // the left-out device is told and starts over as a device of its own
  await until(() => left.length === 1);
  // the room holds the new statement
  const room = ada.rooms.get(club.id);
  await until(() => room.generationOf(ada.identity.member) === 2);
  await until(() => phone.rooms.get(club.id)?.generationOf(ada.identity.member) === 2);
});

test('Replace: the old sheet checks as replaced, the new one as the account', async () => {
  const broker = new FakeBroker();
  const { code, ada, phone } = await trio(broker);
  const first = await ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL,
  });
  await assert.rejects(ada.checkSheet({ code, passphrase: PASS }), { code: 'old_sheet' });
  const seen = await ada.checkSheet({ code: first.code, passphrase: NEW_PASS });
  assert.equal(seen.generation, 2);
  await assert.rejects(
    ada.replaceAccount({ code, passphrase: PASS, newPassphrase: PASS, keep: [], level: PROTOCOL }),
    { code: 'old_sheet' },
    'the old pair cannot replace again',
  );
  await until(() => phone.replacementsMade === 1);
  const second = await phone.replaceAccount({ // any device may, with the current pair
    code: first.code, passphrase: NEW_PASS, newPassphrase: null, keep: [pub(ada)], level: PROTOCOL,
  });
  assert.equal(second.generation, 3);
  assert.equal(second.proof.length, 3);
  assert.equal(phone.replacementsMade, 2);
  await until(() => ada.replacementsMade === 2);
  assert.equal(replacePolicy(ada.replacementsMade).warn, true, 'the next is the 3rd');
});

test('Replace: a wrong current pair changes nothing', async () => {
  const broker = new FakeBroker();
  const { code, ada, phone } = await trio(broker);
  const before = [ada.sync.value(CHAIN), ada.sync.value(RENDEZVOUS)];
  await assert.rejects(ada.replaceAccount({
    code, passphrase: 'not the passphrase', newPassphrase: NEW_PASS, keep: [], level: PROTOCOL,
  }), { code: 'wrong_pair' });
  await assert.rejects(ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: ['not a device'], level: PROTOCOL,
  }), /Not a device of this account/);
  assert.deepEqual([ada.sync.value(CHAIN), ada.sync.value(RENDEZVOUS)], before);
  assert.equal(ada.deviceRows().length, 3, 'nobody was removed');
  assert.equal(phone.replacementsMade, 0);
});

test('Replace waits for devices that run an older protocol', async () => {
  const broker = new FakeBroker();
  const { code, ada, phone } = await trio(broker);
  await assert.rejects(ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL + 1,
  }), (err) => err.gate?.ok === false);
  assert.equal(ada.replacementsMade, 0);
});

test('a new device joins on the new channel; a device with the old sheet is told', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada, phone } = await trio(broker);
  const made = await ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL,
  });
  await until(() => sameSecrets(phone, ada));
  const old = await joined(broker, { code, proof }, 'Old'); // the sheet that was replaced
  const laptop = await joined(broker, made, 'Laptop', { pass: NEW_PASS });
  await until(() => laptop.joinStatus === 'granted');
  assert.equal(laptop.replacementsMade, 1);
  await until(() => old.joinStatus === 'replaced'); // on the channel of its own sheet, which stays
  assert.equal(old.awaitingGrant, true, 'it has nothing, and gets nothing');
  assert.equal(old.sync.value('c:devices'), undefined);
  assert.equal(ada.joinedNotices.some((n) => n.name === 'Laptop'), true);
});

test('a device linked before Protect learns the new channel and still answers', async () => {
  const broker = new FakeBroker();
  const kv = new MemoryKV();
  const main = await open(await loadIdentity(kv), kv, 'Ada', broker);
  await main.addRoom(newRoomSecret(), 'Club');
  const [phoneId, phoneKv] = [await newIdentity(), new MemoryKV()];
  const first = await open(phoneId, phoneKv, '', broker);
  const { code: request, read } = await first.startLinking('One');
  await (await read((await main.linkDevice(request)).code)).apply();
  const one = await open(await applyDelegation(phoneId, phoneKv), phoneKv, '', broker);
  await until(() => main.deviceRows().length === 2 && one.deviceRows().length === 2);
  await until(() => main.replaceGate({ level: PROTOCOL }).ok);
  const sheet = await main.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(main);
  const ada = await restart(kv, 'Ada', broker);
  await until(() => one.sync.value(RENDEZVOUS) && one.sync.value(CHAIN));
  await until(() => ada.replaceGate({ level: PROTOCOL }).ok);
  const made = await ada.replaceAccount({
    code: sheet.code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(one)], level: PROTOCOL,
  });
  const onNew = () => sameSecrets(one, ada);
  await until(() => one.replacementsMade === 1 && onNew());
  stop(ada); // only the device linked before Protect is online, and it is on the new channel
  const tablet = await joined(broker, made, 'Tablet', { pass: NEW_PASS });
  await until(() => tablet.joinStatus === 'granted');
  assert.equal(one.joinedNotices.some((n) => n.name === 'Tablet'), true);
  assert.deepEqual(tablet.accountProof, made.proof);
});

test('a sheet two replacements old is still told; the list of channels is short', async () => {
  const broker = new FakeBroker();
  const { code, proof, ada, phone } = await trio(broker);
  const first = await ada.replaceAccount({
    code, passphrase: PASS, newPassphrase: NEW_PASS, keep: [pub(phone)], level: PROTOCOL,
  });
  await until(() => phone.replacementsMade === 1);
  await phone.replaceAccount({
    code: first.code, passphrase: NEW_PASS, newPassphrase: PASS, keep: [pub(ada)], level: PROTOCOL,
  });
  await until(() => ada.replacementsMade === 2 && sameSecrets(ada, phone));
  assert.equal(ada.sync.value(RENDEZVOUS).length, 3, 'now, and the two sheets before');
  const old = await joined(broker, { code, proof }, 'Old'); // the very first sheet
  await until(() => old.joinStatus === 'replaced');
});

test('the channel of a replaced sheet tells, and never grants', async () => {
  const broker = new FakeBroker();
  const sheet = await protectedAda(broker);
  const { ada } = sheet;
  stop(ada); // its own desks are off: only the one below is listening
  const chain = (await verifyChain(fromB64u(ada.identity.cert.r), ada.identity.chain)).chain;
  const asked = [];
  const settings = { ...ada.settings, brokersEnabled: true, brokers: ['wss://fake'] };
  const desk = new RendezvousDesk({
    identity: ada.identity, secret: ada.identity.rendezvous, settings, WS: broker.ws(),
    staleOnly: true,
    hooks: {
      chain: async () => chain, refuses: () => false,
      secret: async () => { asked.push('secret'); return { secret: new Uint8Array(16), n: 0 }; },
      granted: async () => asked.push('granted'),
    },
  });
  await desk.start();
  const phone = await joined(broker, sheet, 'Phone'); // a current sheet: it would be let in
  await until(() => phone.joinStatus === 'waiting');
  await new Promise((resolve) => setTimeout(resolve, 600)); // an answer would have come by now
  desk.stop();
  assert.deepEqual(asked, []);
  assert.equal(phone.awaitingGrant, true);
});
