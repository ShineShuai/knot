// The statements of the accounts in one room: what is stored, in which order a room follows them,
// which devices a statement retires, and the limits that keep a stranger's chain from costing much.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountChains } from '../src/chat/account-chains.js';
import { VerifyBudget, makeStatement, verifyCertG } from '../src/crypto/chain.js';
import { identityFromSeed } from '../src/crypto/identity.js';
import { randomBytes, toB64u } from '../src/util/bytes.js';
import { Account, T0, shuffled } from './chain-kit.js';

/** An account with `n` statements, each keeping the device made before it. */
async function story(n = 3) {
  const account = await Account.make();
  const devices = [];
  for (let i = 0; i < n; i++) {
    const keep = devices.length ? [devices.at(-1)] : [];
    await account.statement({ keep, ms: T0 + 1000 * (i + 1) });
    devices.push(await account.device(`d${i + 1}`));
  }
  return { account, devices };
}

const root = (account) => toB64u(account.root.pub);

test('a statement is held once it follows what is held, else it says what is missing', async () => {
  const { account } = await story(3);
  const chains = new AccountChains();
  const [s1, s2, s3] = account.statements;
  assert.equal((await chains.preview(s2)).status, 'gap');
  assert.equal((await chains.add(s2)).status, 'gap');
  assert.equal(chains.generation(root(account)), 0);
  assert.equal((await chains.add(s1)).status, 'new');
  assert.equal((await chains.add(s1)).status, 'known');
  assert.equal((await chains.add(s3)).status, 'gap');
  assert.equal((await chains.add(s2)).status, 'new');
  assert.equal((await chains.add(s3)).status, 'new');
  assert.equal(chains.generation(root(account)), 3);
  assert.equal(chains.rootOf(account.id), root(account));
  assert.equal(chains.ended(root(account)), false);
  const bad = s1.slice();
  bad[100] ^= 1;
  assert.equal((await new AccountChains().add(bad)).status, 'invalid');
  assert.equal((await new AccountChains().add(s1.subarray(1))).status, 'invalid');
});

test('in every order of arrival the same chain is held, gaps tried again', async () => {
  const { account } = await story(4);
  const heads = new Set();
  for (let seed = 1; seed <= 12; seed++) {
    const chains = new AccountChains();
    let waiting = shuffled(account.statements, seed);
    while (waiting.length) {
      const next = [];
      for (const bytes of waiting) if ((await chains.add(bytes)).status === 'gap') next.push(bytes);
      assert.ok(next.length < waiting.length, 'every round takes in at least one');
      waiting = next;
    }
    assert.equal(chains.generation(root(account)), 4);
    heads.add(toB64u((await chains.chainOf(root(account))).head));
  }
  assert.equal(heads.size, 1);
});

test('after an end statement nothing follows, and every device is retired', async () => {
  const { account, devices } = await story(2);
  const chains = new AccountChains();
  for (const bytes of account.statements) await chains.add(bytes);
  const end = await account.statement({ end: true, ms: T0 + 5000 });
  assert.equal((await chains.add(end.bytes)).status, 'new');
  assert.equal(chains.ended(root(account)), true);
  const rival = await identityFromSeed(randomBytes(32));
  const onTop = await makeStatement(rival, { // any key may sign it: none speaks for the account
    r: account.root.pub, n: 4, prev: end.hash, t: rival.pub, ms: T0 + 6000, keep: [],
  });
  assert.equal((await chains.add(onTop.bytes)).status, 'invalid');
  const d2 = { d: toB64u(devices[1].pub), k: 2, h: toB64u(account.hashes[1]) };
  assert.equal(await chains.retiredFrom(root(account), d2), T0 + 5000);
});

test('which stamp retires a device: the first statement that does not keep it', async () => {
  const account = await Account.make();
  const [kept, dropped] = [await account.legacy('kept'), await account.legacy('dropped')];
  await account.statement({ keep: [kept, dropped], ms: T0 + 1000 });
  const d1 = await account.device('d1');
  await account.statement({ keep: [kept, d1], ms: T0 + 2000 });
  await account.statement({ keep: [d1], ms: T0 + 3000 });
  const chains = new AccountChains();
  for (const bytes of account.statements) await chains.add(bytes);
  const r = root(account);
  const key = (device) => ({
    d: toB64u(device.pub), k: device.cert.g?.k ?? 0, h: device.cert.g?.h ?? null,
  });
  assert.equal(await chains.retiredFrom(r), T0 + 1000, 'the root key itself: from statement 1');
  assert.equal(await chains.retiredFrom(r, key(dropped)), T0 + 2000);
  assert.equal(await chains.retiredFrom(r, key(kept)), T0 + 3000);
  assert.equal(await chains.retiredFrom(r, key(d1)), null);
  const wrong = { ...key(d1), h: toB64u(account.hashes[1]) };
  assert.equal(await chains.retiredFrom(r, wrong), 0, 'a statement we do not follow');
  assert.equal(await chains.retiredFrom(r, { ...key(d1), k: 9 }), null, 'one we lack');
  assert.equal(await new AccountChains().retiredFrom(r), null, 'no chain: nothing retired');
});

test('the chain a room holds reads certificates of every generation', async () => {
  const { account, devices } = await story(3);
  const chains = new AccountChains();
  for (const bytes of account.statements) await chains.add(bytes);
  const chain = await chains.chainOf(root(account));
  for (const [i, device] of devices.entries()) {
    const read = await verifyCertG(device.cert, chain);
    assert.equal(read.member, account.id);
    assert.equal(read.k, i + 1);
    assert.equal(read.retired?.j ?? null, [3, null, null][i], `d${i + 1}`);
  }
});

test('a fork: the first seen is followed and the choice is written down', async () => {
  const account = await Account.make();
  const d = await account.legacy('d');
  const first = await account.statement({ keep: [d], ms: T0 + 1000 });
  const rival = await account.statement({ after: 0, push: false, ms: T0 + 900 });
  for (const order of [[first, rival], [rival, first]]) {
    const chains = new AccountChains();
    assert.equal((await chains.add(order[0].bytes)).fork, false);
    assert.equal((await chains.add(order[1].bytes)).fork, true);
    const [{ chosen, keys, n }] = chains.forks();
    assert.equal(n, 1);
    assert.equal(chosen, toB64u(order[0].hash), 'the first seen');
    assert.deepEqual(keys, order.map((s) => toB64u(s.hash)));
    assert.equal(chains.onChosen(root(account), 1, toB64u(order[1].hash)), false);
    assert.equal(chains.holds(root(account), toB64u(order[1].hash)), true);
    // after a restart the order is lost: what was written down decides
    const again = new AccountChains({ saved: JSON.parse(JSON.stringify(chains.choices())) });
    await again.load([order[1].bytes, order[0].bytes]);
    assert.equal(again.forks()[0].chosen, toB64u(order[0].hash));
  }
});

test('a room stores a few statements per account a day, and stops at its own limit', async () => {
  const { account } = await story(4);
  let now = Date.now();
  const chains = new AccountChains({ perDay: 3, now: () => now });
  const results = [];
  for (const bytes of account.statements) results.push((await chains.add(bytes)).status);
  assert.deepEqual(results, ['new', 'new', 'new', 'full']);
  assert.equal(chains.canStore(root(account)), false);
  now += 25 * 60 * 60 * 1000;
  assert.equal(chains.canStore(root(account)), true);
  assert.equal((await chains.add(account.statements[3])).status, 'new');
  // what was stored before a restart is not counted again
  const loaded = new AccountChains({ perDay: 1 });
  await loaded.load(account.statements);
  assert.equal(loaded.generation(root(account)), 4);
});

test('a peer whose verification budget is used up gets pending, and is tried again', async () => {
  const { account } = await story(4);
  let now = 0;
  const budget = new VerifyBudget(60, 2, () => now); // 1 a second, 2 at once
  const chains = new AccountChains();
  const status = async (bytes) => (await chains.add(bytes, { budget })).status;
  assert.deepEqual(
    [await status(account.statements[0]), await status(account.statements[1])], ['new', 'new']);
  assert.equal(await status(account.statements[2]), 'pending');
  assert.equal(chains.generation(root(account)), 2, 'nothing was stored for it');
  now += 1000;
  assert.equal(await status(account.statements[2]), 'new');
  assert.equal(await status(account.statements[3]), 'pending');
  now += 1000;
  assert.equal(await status(account.statements[3]), 'new');
});

test('one statement added twice at once is held once, and is no fork of itself', async () => {
  const { account } = await story(2);
  const chains = new AccountChains({ perDay: 2 });
  const [first, second] = await Promise.all([chains.add(account.statements[0]),
    chains.add(account.statements[0])]);
  assert.deepEqual([first.status, second.status].sort(), ['known', 'new']);
  assert.deepEqual(chains.forks(), []);
  assert.equal((await chains.add(account.statements[1])).status, 'new', 'it counted once');
  assert.equal(chains.generation(root(account)), 2);
});
