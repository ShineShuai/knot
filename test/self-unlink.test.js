// A device that withdraws itself (the unlink it signs is for its own key): it must finish, the
// unlink must stay in the log (it is the proof), and what the device writes after it counts for
// nothing, in whatever order things arrive. A regression: the unlink was cut out of the log by
// its own stamp and let in again, and leaving a room's account never finished.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './fake-dom.js';
import { AppModel } from '../src/app.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { MemoryKV } from '../src/store/kv.js';
import { newRoomSecret, deriveRoomKeys } from '../src/crypto/room-keys.js';
import { toB64u } from '../src/util/bytes.js';
import { newIdentity } from './helpers.js';
import { FakeBroker, FakeLink, until } from './fakes.js';
import { makeRoom, stopRooms } from './room-kit.js';
import { Account, T0, replace, shuffled, text, unlink } from './chain-kit.js';

installFakeDom();
test.afterEach(stopRooms);
const has = (room, env) => !!room.log.get(env.id);
const WAIT = { timeout: 30_000 };

for (const [label, make] of [
  ['of generation 0', (ada) => ada.legacy('phone')],
  ['of the chain', async (ada) => {
    const device = await newIdentity();
    await ada.statement({ keep: [], ms: T0 + 1000 });
    return ada.certify(device, 'phone', { gen: 1 });
  }],
]) {
  test(`a device ${label} withdraws itself and the room keeps the proof`, WAIT, async () => {
    const [secret, ada] = [newRoomSecret(), await Account.make()];
    const device = await make(ada);
    const room = await makeRoom({ secret, identity: device, name: 'Phone' });
    const events = [];
    room.on('unlinked', () => events.push(1));
    await room.unlinkDevice(toB64u(device.pub)); // it finishes
    assert.equal(room.log.list().filter((e) => e.kind === 'unlink').length, 1);
    await new Promise((resolve) => setTimeout(resolve, 150)); // and nothing undoes it afterwards
    assert.equal(room.log.list().filter((e) => e.kind === 'unlink').length, 1);
    assert.equal(events.length >= 1, true, 'the device learns it is withdrawn');
  });

  test(`a self-unlink ${label} stays in any order, the device is refused`, WAIT, async () => {
    const [secret, ada] = [newRoomSecret(), await Account.make()];
    const [roomId, device] = [(await deriveRoomKeys(secret)).id, await make(ada)];
    const e = {
      before: await text(device, 1000, 'before', roomId),
      self: await unlink(device, 2000, device, roomId),
      after: await text(device, 3000, 'after', roomId),
    };
    // a device of the chain is only read with its statement
    const chain = ada.statements.length
      ? [await replace(device, 500, { bytes: ada.statements[0] }, roomId)] : [];
    const all = [...Object.values(e), ...chain];
    const orders = [[...chain, e.before, e.self, e.after], [e.after, e.self, e.before, ...chain],
      ...[1, 2, 3, 4].map((seed) => shuffled(all, seed))];
    for (const [i, order] of orders.entries()) {
      const room = await makeRoom({ secret, name: 'Bob' });
      for (const env of order) await room.receiveAdmin(env);
      await until(() => has(room, e.self) && has(room, e.before) && !has(room, e.after));
      assert.equal(room.parkedCount, 0, `order ${i}`);
      room.stop();
    }
  });
}

test('a device with rooms leaves its account and finishes', WAIT, async () => {
  const [broker, kv] = [new FakeBroker(), new MemoryKV()];
  const open = async (identity, store, name) => {
    const settings = {
      ...DEFAULTS, name, brokersEnabled: true, brokers: ['wss://fake'], gatherTimeoutMs: 10,
      presenceIntervalMs: 60, connectTimeoutMs: 2000, messagesPerSecond: 1000,
    };
    const model = new AppModel({
      kv: store, identity, settings, iceServers: () => [], linkFactory: () => new FakeLink(),
      WS: broker.ws(),
    });
    await model.load();
    return model;
  };
  const main = await open(await loadIdentity(kv), kv, 'Ada');
  const [phoneKey, phoneKv] = [await newIdentity(), new MemoryKV()];
  const fresh = await open(phoneKey, phoneKv, '');
  const { code, read } = await fresh.startLinking('Phone');
  await (await read((await main.linkDevice(code)).code)).apply();
  const phone = await open(await applyDelegation(phoneKey, phoneKv), phoneKv, '');
  await main.addRoom(newRoomSecret(), 'Room');
  await until(() => phone.rooms.size === 1);
  const [here, there] = [[...main.rooms.values()][0], [...phone.rooms.values()][0]];
  // the unlink goes out over the links it has: both ends must be up before the phone leaves
  await until(() => [here, there].every((r) => r.peerList.some((p) => p.state === 'p2p')));
  await phone.leaveLink(); // it finishes, and the device starts over
  const mine = there.log.list().filter((e) => e.kind === 'unlink');
  assert.equal(mine.length, 1, 'its own proof stays');
  assert.equal(await phoneKv.get('delegate'), undefined);
  // (whether the others hold the unlink or already knew from the device list varies with timing;
  // that they refuse the device afterwards is tested above, room by room)
  [main, phone].forEach((m) => m.rooms.forEach((r) => r.stop()));
});
