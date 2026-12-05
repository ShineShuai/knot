// A message that is held because its author is not on the member list yet: when it is let in by
// any route (the retry after the list grows, or the message arriving again), the held copy goes
// with it. A regression test for a flake: the message was in the log and the held copy was not
// gone yet ("1 !== 0" in member-list.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { admitBody, createEnvelope } from '../src/chat/envelope.js';
import { Roster } from '../src/chat/roster.js';
import { deriveRoomKeys, newRoomSecret } from '../src/crypto/room-keys.js';
import { HLC } from '../src/util/hlc.js';
import { newIdentity } from './helpers.js';
import { until } from './fakes.js';
import { makeRoom, stopRooms } from './room-kit.js';

test.afterEach(stopRooms);
const at = (ms) => new HLC(() => Date.now() - 60_000 + ms, 0);

test('a held message let in by any route leaves no held copy behind', async () => {
  for (let i = 0; i < 25; i++) {
    const [owner, bob] = [await newIdentity(), await newIdentity()];
    const secret = newRoomSecret();
    const roomId = (await deriveRoomKeys(secret)).id;
    const room = await makeRoom({ secret, owner: owner.id, name: 'Ada' });
    const head = new Roster(owner.id).head;
    const admit = await createEnvelope(
      owner, at(1), roomId, 'admit', admitBody({ id: bob.id, name: 'Bob' }, head), 'Owner');
    const said = await createEnvelope(bob, at(2), roomId, 'text', 'hello', 'Bob');
    await room.receiveAdmin(said);
    assert.equal(room.pendingCount, 1, 'held until Bob is on the list');
    const seen = [];
    room.on('message', (env) => { if (env.id === said.id) seen.push(room.pendingCount); });
    // the list grows while the message arrives again: either may get it in first
    await Promise.all([room.receiveAdmin(admit), room.receiveAdmin(said), room.receiveAdmin(said)]);
    await until(() => !!room.log.get(said.id));
    await until(() => room.pendingCount === 0);
    assert.deepEqual(seen, [0], `round ${i}: nothing held at the moment it was let in`);
    room.stop();
  }
});
