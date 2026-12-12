// The items that a protected account's devices share (see chat/device-sync.js): the rendezvous
// secret, the proof (only ever longer) and the mark of a device that joined (written once).
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../src/config.js';
import {
  CHAIN, DeviceSync, RENDEZVOUS, boxKeyKey, grantKey, joinedKey,
} from '../src/chat/device-sync.js';
import { MemoryKV } from '../src/store/kv.js';

const PUB = 'B'.repeat(43);
const stmt = (n) => `${String.fromCharCode(65 + n)}`.repeat(40); // a base64url text
const stamp = (v, ms, by = 'dev2') => ({ v, ms, c: 0, by });
const sync = async (id = 'dev1') => {
  const s = new DeviceSync({ kv: new MemoryKV(), settings: { ...DEFAULTS }, deviceId: id });
  await s.load();
  return s;
};

test('the rendezvous secret is 43 base64url characters', async () => {
  const s = await sync();
  await assert.rejects(s.set({ [RENDEZVOUS]: 'short' }), /invalid/);
  await assert.rejects(s.set({ [RENDEZVOUS]: `${'A'.repeat(42)}!` }), /invalid/);
  const sent = await s.set({ [RENDEZVOUS]: 'R'.repeat(43) });
  assert.deepEqual(Object.keys(sent), [RENDEZVOUS]);
  assert.equal(s.value(RENDEZVOUS), 'R'.repeat(43));
  assert.equal(s.has(RENDEZVOUS), true);
  assert.equal(s.has(CHAIN), false);
});

test('the proof is a list of statements and only ever gets longer', async () => {
  const s = await sync();
  await assert.rejects(s.set({ [CHAIN]: [] }), /invalid/, 'a proof has a statement');
  await assert.rejects(s.set({ [CHAIN]: ['not base64!'] }), /invalid/);
  await assert.rejects(s.set({ [CHAIN]: Array(101).fill(stmt(0)) }), /invalid/);
  await s.set({ [CHAIN]: [stmt(0), stmt(1)] });
  assert.deepEqual(await s.set({ [CHAIN]: [stmt(0)] }), {}, 'a shorter list is not news');
  assert.deepEqual(await s.set({ [CHAIN]: [stmt(2), stmt(3)] }), {}, 'nor is one as long');
  await s.set({ [CHAIN]: [stmt(0), stmt(1), stmt(2)] });
  assert.equal(s.value(CHAIN).length, 3);
  // from another device: newer stamp or not, only the longer list wins
  const old = Date.now() - 10_000;
  assert.deepEqual(await s.merge({ [CHAIN]: stamp([stmt(0)], Date.now() + 1000) }), {});
  assert.equal(s.value(CHAIN).length, 3);
  const longer = await s.merge({ [CHAIN]: stamp(Array(4).fill(stmt(0)), old) });
  assert.deepEqual(Object.keys(longer), [CHAIN]);
  assert.equal(s.value(CHAIN).length, 4);
});

test('the mark of a device that joined is its alias, written once', async () => {
  const s = await sync();
  const key = joinedKey(PUB);
  await assert.rejects(s.set({ [key]: '' }), /invalid/);
  await assert.rejects(s.set({ [key]: null }), /invalid/);
  await assert.rejects(s.set({ [key]: 'x'.repeat(17) }), /invalid/);
  await assert.rejects(s.set({ 'j:short': 'Phone' }), /not shared/);
  assert.deepEqual(Object.keys(await s.set({ [key]: 'Phone' })), [key]);
  assert.deepEqual(await s.set({ [key]: 'Tablet' }), {}, 'not rewritten here');
  const later = { [key]: stamp('Tablet', Date.now() + 1000) };
  assert.deepEqual(await s.merge(later), {}, 'nor from another device, however new');
  assert.equal(s.value(key), 'Phone');
});

test('the items survive a restart', async () => {
  const s = await sync();
  await s.set({ [RENDEZVOUS]: 'R'.repeat(43), [CHAIN]: [stmt(0)], [joinedKey(PUB)]: 'Phone' });
  const again = new DeviceSync({ kv: s.kv, settings: { ...DEFAULTS }, deviceId: 'dev1' });
  await again.load();
  assert.equal(again.value(RENDEZVOUS), 'R'.repeat(43));
  assert.deepEqual(again.value(CHAIN), [stmt(0)]);
  assert.equal(again.value(joinedKey(PUB)), 'Phone');
});

test('the box key of a device and a grant for a device have a fixed shape', async () => {
  const s = await sync();
  const [to, from] = [PUB, 'C'.repeat(43)];
  const box = { k: 'K'.repeat(43), g: 'G'.repeat(86) };
  const grant = { n: 1, box: 'X'.repeat(102), sig: 'S'.repeat(86) };
  await assert.rejects(s.set({ [boxKeyKey(to)]: { ...box, extra: 1 } }), /invalid/);
  await assert.rejects(s.set({ [boxKeyKey(to)]: { k: 'short', g: box.g } }), /invalid/);
  await assert.rejects(s.set({ [grantKey(to, from)]: { ...grant, n: 0 } }), /invalid/);
  await assert.rejects(s.set({ [grantKey(to, from)]: { ...grant, box: 'short' } }), /invalid/);
  await assert.rejects(s.set({ [grantKey(to, from)]: { ...grant, n: 1.5 } }), /invalid/);
  await assert.rejects(s.set({ [`w:${to}`]: grant }), /not shared/, 'a grant names both');
  await s.set({ [boxKeyKey(to)]: box, [grantKey(to, from)]: grant });
  assert.deepEqual(s.value(boxKeyKey(to)), box);
  assert.deepEqual(s.keys(`w:${to}:`), [grantKey(to, from)]);
  assert.deepEqual(s.keys(`w:${from}:`), [], 'only the ones for that device');
  // an item cannot be deleted, so one that is used up or whose device is gone gets the value null
  await s.set({ [boxKeyKey(to)]: null, [grantKey(to, from)]: null });
  assert.equal(s.value(boxKeyKey(to)), null);
  assert.equal(s.value(grantKey(to, from)), null);
  assert.equal(s.has(grantKey(to, from)), true);
  await assert.rejects(s.set({ [joinedKey(to)]: null }), /invalid/, 'a mark of joining stays');
  await s.set({ [grantKey(to, from)]: grant });
  assert.equal(s.value(grantKey(to, from)).n, 1, 'and a newer grant replaces the null');
  // another device's newer item replaces it (not once, like `j:`)
  const newer = { ...grant, n: 2 };
  await s.merge({ [grantKey(to, from)]: stamp(newer, Date.now() + 1000) });
  assert.equal(s.value(grantKey(to, from)).n, 2);
});

test('the rendezvous item is one secret or a short list, the current one first', async () => {
  const s = await sync();
  const one = (c) => c.repeat(43);
  await s.set({ [RENDEZVOUS]: [one('A'), one('B'), one('C'), one('D')] });
  assert.equal(s.value(RENDEZVOUS).length, 4);
  await assert.rejects(s.set({ [RENDEZVOUS]: [] }), /invalid/);
  await assert.rejects(s.set({ [RENDEZVOUS]: [one('A'), 'short'] }), /invalid/);
  const five = Array(5).fill(one('A'));
  await assert.rejects(s.set({ [RENDEZVOUS]: five }), /invalid/, 'at most four');
  await s.set({ [RENDEZVOUS]: one('E') });
  assert.equal(s.value(RENDEZVOUS), one('E'), 'a single secret is still one');
});

test('a withdrawn device stays withdrawn: a later name does not bring it back', async () => {
  const s = await sync();
  const key = `d:${PUB}`;
  await s.set({ [key]: 'Phone' });
  await s.set({ [key]: null });
  assert.equal(s.value(key), null);
  // the removed device writes itself back with a newer stamp, or a device that had not heard does
  assert.deepEqual(await s.merge({ [key]: stamp('Phone', Date.now() + 60_000) }), {});
  assert.equal(s.value(key), null);
  assert.deepEqual(await s.set({ [key]: 'Phone again' }), {}, 'nor can a local write');
  assert.equal(s.value(key), null);
  // the other way round: the name arrived first, with a newer stamp, then the removal with an
  // older one: the removal wins
  const other = await sync('dev3');
  const k2 = `d:${'C'.repeat(43)}`;
  await other.merge({ [k2]: stamp('Tablet', Date.now() + 5000) });
  assert.equal(other.value(k2), 'Tablet');
  assert.deepEqual(Object.keys(await other.merge({ [k2]: stamp(null, Date.now() - 5000) })), [k2]);
  assert.equal(other.value(k2), null);
  // two withdrawals change nothing; a rename of a device that is there still works
  assert.deepEqual(await other.merge({ [k2]: stamp(null, Date.now() + 9000) }), {});
  await other.set({ [`d:${'D'.repeat(43)}`]: 'Mac' });
  const mac = `d:${'D'.repeat(43)}`;
  const renamed = await other.merge({ [mac]: stamp('Mac mini', Date.now() + 90_000) });
  assert.deepEqual(Object.keys(renamed), [mac]);
});
