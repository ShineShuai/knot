// Join links with a certificate of a later generation (a protected account's device): the
// request, the answer and the grant carry the statements that show the certificate is the
// account's, so a protected account can ask to join a room, and a room that a protected account
// owns can let someone in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadIdentity } from '../src/crypto/identity.js';
import { MemoryKV } from '../src/store/kv.js';
import { PROTOCOL } from '../src/version.js';
import { FakeBroker, until } from './fakes.js';
import { FakeLink } from './fakes.js';
import {
  PASS, joinByLink, open, protectedAda, restart, stop, stopAll, textsOf,
} from './join-kit.js';

test.afterEach(stopAll);

/** A protected Ada who owns the room 'Club'. */
async function ownedProtected(broker) {
  const kv = new MemoryKV();
  const first = await open(await loadIdentity(kv), kv, 'Ada', broker);
  await first.createRoom('Club');
  const sheet = await first.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(first);
  const ada = await restart(kv, 'Ada', broker);
  return { ...sheet, kv, ada, club: [...ada.rooms.values()][0] };
}

test('a room that a protected account owns lets a new person in, and they talk', async () => {
  const broker = new FakeBroker();
  const { club } = await ownedProtected(broker);
  const bobKv = new MemoryKV();
  const bob = await open(await loadIdentity(bobKv), bobKv, 'Bob', broker);
  const theirs = await joinByLink(broker, club, bob, 'Bob');
  await until(() => theirs.roster.isMember(theirs.identity.id));
  await until(() => club.roster.isMember(bob.identity.id));
  await club.sendText('welcome, Bob');
  await until(() => textsOf(theirs).includes('welcome, Bob'), 10_000);
  await theirs.sendText('thanks, Ada');
  await until(() => textsOf(club).includes('thanks, Ada'), 10_000);
});

test('a protected account asks to join a room that someone else owns, and they talk', async () => {
  const broker = new FakeBroker();
  const olgaKv = new MemoryKV();
  const olga = await open(await loadIdentity(olgaKv), olgaKv, 'Olga', broker);
  const home = await olga.createRoom('Theirs');
  const { ada } = await protectedAda(broker);
  const mine = await joinByLink(broker, home, ada, 'Ada');
  await until(() => home.roster.isMember(ada.identity.member), 8000);
  await until(() => mine.roster.isMember(ada.identity.member) && !mine.unadmitted, 8000);
  await home.sendText('hello, Ada');
  await until(() => textsOf(mine).includes('hello, Ada'), 10_000);
  await mine.sendText('hello, Olga');
  await until(() => textsOf(home).includes('hello, Olga'), 10_000);
});

test('a person who started over knocks again at a protected account\'s room', async () => {
  const broker = new FakeBroker();
  const { club } = await ownedProtected(broker);
  const bobKv = new MemoryKV();
  const bob = await open(await loadIdentity(bobKv), bobKv, 'Bob', broker);
  await joinByLink(broker, club, bob, 'Bob');
  await until(() => club.roster.isMember(bob.identity.id), 8000);
  stop(bob);
  await bobKv.delete('identity'); // a new identity, the same rooms
  const again = await open(await loadIdentity(bobKv), bobKv, 'Bob', broker);
  const theirs = [...again.rooms.values()][0];
  await until(() => club.joinRequests.length === 1, 25_000);
  assert.equal(club.joinRequests[0].greeting, 'rejoining');
  await club.approveJoin(club.joinRequests[0].id);
  await until(() => !theirs.unadmitted, 10_000);
});

test('a protected owner is known by presence alone, with no link', async () => {
  const broker = new FakeBroker();
  const { club } = await ownedProtected(broker);
  const bobKv = new MemoryKV();
  class DeadLink extends FakeLink { // links with this device never open, whoever makes the offer
    async acceptOffer() { throw new Error('no link'); }

    async acceptAnswer() { /* never opens */ }
  }
  const bob = await open(await loadIdentity(bobKv), bobKv, 'Bob', broker, {
    linkFactory: () => new DeadLink(),
  });
  const theirs = await joinByLink(broker, club, bob, 'Bob');
  const owner = () => [...theirs.members.values()].some((m) => m.member === club.roster.owner);
  await until(owner, 10_000);
  assert.equal([...theirs.peers.values()].some((p) => p.state === 'p2p'), false, 'no link at all');
  assert.equal(theirs.ownerOnline, true);
});
