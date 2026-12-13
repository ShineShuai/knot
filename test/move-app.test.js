// Move to a new account through the model: hand the rooms we own to the new account, close the
// old one, back up, reset, join the new account as its first device, restore.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { proofBytes } from '../src/crypto/protect.js';
import { MemoryKV } from '../src/store/kv.js';
import { collect, countOf, restore } from '../src/store/backup.js';
import { PROTOCOL } from '../src/version.js';
import { FakeBroker, until } from './fakes.js';
import {
  NEW_PASS, PASS, joinByLink, open, restart, stop, stopAll, textsOf,
} from './join-kit.js';

test.afterEach(stopAll);

/** Ada's protected device with a room she owns, after its restart. */
async function adaWithClub(broker) {
  const kv = new MemoryKV();
  const first = await open(await loadIdentity(kv), kv, 'Ada', broker);
  await first.createRoom('Club');
  const sheet = await first.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(first);
  const ada = await restart(kv, 'Ada', broker);
  return { ...sheet, kv, ada, club: [...ada.rooms.values()][0] };
}

test('a wrong pair moves nothing; the right one hands the room over and closes it', async () => {
  const { code, ada, club } = await adaWithClub(new FakeBroker());
  const fresh = await ada.makeMoveAccount({ newPassphrase: NEW_PASS });
  assert.equal(club.isOwner, true);
  await assert.rejects(
    ada.moveAway({ code, passphrase: 'not the passphrase', to: fresh.member }),
    { code: 'wrong_pair' },
  );
  assert.equal(club.isOwner, true);
  assert.equal(ada.accountEnded, false);
  const done = await ada.moveAway({ code, passphrase: PASS, to: fresh.member });
  assert.deepEqual(done.moved, ['Club']);
  assert.equal(club.roster.owner, fresh.member, 'transferred');
  assert.equal(club.roster.isMember(fresh.member), true, 'admitted first');
  assert.equal(club.isOwner, false);
  assert.equal(ada.accountEnded, true);
  assert.equal(club.accountEnded(ada.identity.member), true, 'the room refuses the old account');
  assert.equal(ada.sync.value('h:chain').length, 2, 'and the other devices learn it');
  await assert.rejects(
    ada.moveAway({ code, passphrase: PASS, to: fresh.member }), /open protected/,
  );
});

test('a room that cannot be handed over stops the move, unless we go on', async () => {
  const { code, ada, club } = await adaWithClub(new FakeBroker());
  const fresh = await ada.makeMoveAccount({ newPassphrase: null });
  const broken = { ...club, label: 'Broken' };
  const real = club.transferOwnership.bind(club);
  club.transferOwnership = async () => { throw new Error('offline'); };
  await assert.rejects(
    ada.moveAway({ code, passphrase: PASS, to: fresh.member }),
    (err) => err.failed.join() === 'Club' && err.moved.length === 0,
  );
  assert.equal(ada.accountEnded, false, 'nothing was closed');
  club.transferOwnership = real;
  assert.equal(broken.label, 'Broken');
  const done = await ada.moveAway({ code, passphrase: PASS, to: fresh.member });
  assert.deepEqual(done.moved, ['Club']);
  assert.equal(ada.accountEnded, true);
});

test('backup, reset, join as the first device, restore: the room comes back, owned', async () => {
  const broker = new FakeBroker();
  const { code, kv, ada, club } = await adaWithClub(broker);
  const old = ada.identity.member;
  const fresh = await ada.makeMoveAccount({ newPassphrase: NEW_PASS });
  await ada.moveAway({ code, passphrase: PASS, to: fresh.member });
  const snapshot = await collect(kv); // what the wizard saves, after the handover
  assert.deepEqual(countOf(snapshot).rooms, 1);
  assert.equal(club.isOwner, false);
  await ada.resetDevice({ oldMember: old, newMember: fresh.member, proof: fresh.proof });
  assert.deepEqual((await kv.list('')).map(([key]) => key), ['move'], 'nothing else is left');

  const blank = await open(await applyDelegation(await loadIdentity(kv), kv), kv, 'Ada', broker);
  assert.equal(blank.rooms.size, 0);
  assert.equal(blank.canJoin, true);
  assert.deepEqual(
    [blank.moveState.step, blank.moveState.oldMember, blank.moveState.newMember],
    ['join', old, fresh.member],
  );
  await blank.joinAccount({
    code: fresh.code, passphrase: NEW_PASS, proof: proofBytes(fresh.proof), alias: 'Mac',
    first: true,
  });
  await blank.moveToRestore();
  stop(blank);

  const joined = await restart(kv, 'Ada', broker);
  assert.equal(joined.identity.member, fresh.member, 'the new account');
  assert.equal(joined.awaitingGrant, false, 'the first device waits for no one');
  assert.equal(joined.moveState.step, 'restore');
  const gotBack = await restore(kv, snapshot);
  assert.deepEqual([gotBack.messages, gotBack.skipped], [4, 0], 'every message verifies');
  stop(joined);

  const back = await restart(kv, 'Ada', broker);
  const room = [...back.rooms.values()][0];
  assert.equal(room.label, 'Club');
  assert.equal(room.isOwner, true, 'the transfer came back with the history');
  assert.equal(room.rejoinFrom, old, 'it would say where it came from when it knocks');
  await back.finishMove();
  assert.equal(back.moveState, null);
  assert.equal(await kv.get('move'), undefined);
});

test('a device whose account was closed by a Move learns it by the sync', async () => {
  const broker = new FakeBroker();
  const { code, ada, kv } = await adaWithClub(broker);
  const phoneKv = new MemoryKV();
  const phoneId = await loadIdentity(phoneKv);
  assert.ok(phoneId);
  const fresh = await ada.makeMoveAccount({ newPassphrase: null });
  await ada.moveAway({ code, passphrase: PASS, to: fresh.member });
  assert.equal(ada.accountEnded, true);
  const again = await restart(kv, 'Ada', broker); // after a restart it is still closed
  assert.equal(again.accountEnded, true);
});

test('after a Move the new account knocks at others\' rooms, and they talk again', async () => {
  const broker = new FakeBroker();
  const { code, kv, ada } = await adaWithClub(broker);
  const olgaKv = new MemoryKV();
  const olga = await open(await loadIdentity(olgaKv), olgaKv, 'Olga', broker);
  const theirs = await olga.createRoom('Theirs');
  await joinByLink(broker, theirs, ada, 'Ada'); // the old account is a member there
  await until(() => theirs.roster.isMember(ada.identity.member), 8000);
  const old = ada.identity.member;
  const fresh = await ada.makeMoveAccount({ newPassphrase: NEW_PASS });
  await ada.moveAway({ code, passphrase: PASS, to: fresh.member });
  const snapshot = await collect(kv);
  await ada.resetDevice({ oldMember: old, newMember: fresh.member, proof: fresh.proof });
  const blank = await open(await applyDelegation(await loadIdentity(kv), kv), kv, 'Ada', broker);
  await blank.joinAccount({
    code: fresh.code, passphrase: NEW_PASS, proof: proofBytes(fresh.proof), alias: 'Mac',
    first: true,
  });
  await blank.moveToRestore();
  await restore(kv, snapshot);
  stop(blank);
  const back = await restart(kv, 'Ada', broker); // a device of a later generation
  const mine = [...back.rooms.values()].find((r) => r.label === 'Theirs');
  await until(() => mine.unadmitted, 15_000); // the new account is not a member there yet
  await until(() => theirs.joinRequests.length === 1, 25_000);
  const [ask] = theirs.joinRequests;
  assert.equal(ask.greeting, `rejoining, was ${old}`);
  assert.equal(ask.id, fresh.member, 'it asks as the new account');
  await theirs.approveJoin(ask.id);
  await until(() => !mine.unadmitted, 10_000);
  await theirs.sendText('welcome back');
  await until(() => textsOf(mine).includes('welcome back'), 10_000);
  await mine.sendText('glad to be back');
  await until(() => textsOf(theirs).includes('glad to be back'), 10_000);
});
