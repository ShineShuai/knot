// Replace the safety code (crypto/replace.js): the statement that the current pair signs, who
// stays valid, the new rendezvous secret, what a wrong or old pair gets, and the policy of D20.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  keepList, makeEnd, makeStatement, retiredBy, rootHash, verifyChain,
} from '../src/crypto/chain.js';
import {
  MOVE_SHIPPED, REPLACE_MAX, REPLACE_RECOMMENDED, prepareReplace, replacePolicy,
} from '../src/crypto/replace.js';
import { deriveAccount, makeSafetyCode } from '../src/crypto/safety-code.js';
import { equalBytes } from '../src/util/bytes.js';
import { newIdentity } from './helpers.js';

const PASS = 'correct horse';

/** An account made from a real pair: statement 1 names the key that `code` and PASS make. */
async function account() {
  const [root, code] = [await newIdentity(), await makeSafetyCode()];
  const keyed = await deriveAccount(code, PASS);
  const first = await makeStatement(root, {
    r: root.pub, n: 1, prev: await rootHash(root.pub), t: keyed.key.pub, ms: 1000, keep: [],
  });
  keyed.erase();
  const chain = (await verifyChain(root.pub, [first.bytes])).chain;
  return { root, code, chain, devices: [await newIdentity(), await newIdentity()] };
}
const next = async () => ({ code: await makeSafetyCode(), passphrase: 'another passphrase' });
const bytesOf = (chain) => chain.statements.map((s) => s.bytes);

test('the statement goes on from the chain, names the new key, keeps the given', async () => {
  const { chain, code, devices: [kept, left] } = await account();
  const fresh = await next();
  const made = await prepareReplace({
    chain, current: { code, passphrase: PASS }, next: fresh, keep: [kept.pub], ms: 2000,
  });
  assert.equal(made.generation, 2);
  const longer = await verifyChain(chain.r, [...bytesOf(chain), made.statement]);
  assert.equal(longer.ok, true, 'signed by the key of statement 1, on its head');
  const [{ chain: after }, newKey] = [longer, await deriveAccount(fresh.code, fresh.passphrase)];
  assert.equal(equalBytes(after.keys[2], newKey.key.pub), true, 'the new pair speaks from now on');
  assert.deepEqual([...made.rv], [...newKey.rendezvous], 'and meets on its own channel');
  newKey.erase();
  assert.equal(await retiredBy(kept.pub, 1, after), null);
  assert.equal((await retiredBy(left.pub, 1, after)).j, 2);
});

test('the new pair makes a new rendezvous secret, not the old one', async () => {
  const { chain, code } = await account();
  const [a, b] = [await next(), await next()];
  const [one, two] = await Promise.all([a, b].map((n) => prepareReplace({
    chain, current: { code, passphrase: PASS }, next: n, keep: [], ms: 2000,
  })));
  assert.equal(equalBytes(one.rv, two.rv), false);
  const old = await deriveAccount(code, PASS);
  assert.equal(equalBytes(one.rv, old.rendezvous), false);
  old.erase();
});

test('a pair that is not the latest generation is refused, each for its own reason', async () => {
  const { chain, code, root } = await account();
  const wrong = { code, passphrase: 'not the passphrase' };
  await assert.rejects(
    prepareReplace({ chain, current: wrong, next: await next(), keep: [], ms: 2 }),
    { code: 'wrong_pair' },
  );
  const fresh = await next();
  const made = await prepareReplace({
    chain, current: { code, passphrase: PASS }, next: fresh, keep: [], ms: 2000,
  });
  const second = (await verifyChain(chain.r, [...bytesOf(chain), made.statement])).chain;
  await assert.rejects(
    prepareReplace({
      chain: second, current: { code, passphrase: PASS }, next: await next(), keep: [], ms: 3,
    }),
    { code: 'old_sheet' },
  );
  const now = await prepareReplace({
    chain: second, current: { code: fresh.code, passphrase: fresh.passphrase },
    next: await next(), keep: [], ms: 3000,
  });
  assert.equal(now.generation, 3);
  // an account that was closed has no pair that can replace it
  const keyed = await deriveAccount(fresh.code, fresh.passphrase);
  const end = await makeEnd(keyed.key, second);
  keyed.erase();
  const closed = (await verifyChain(root.pub, [...bytesOf(second), end.bytes])).chain;
  await assert.rejects(
    prepareReplace({
      chain: closed, current: { code: fresh.code, passphrase: fresh.passphrase },
      next: await next(), keep: [], ms: 4,
    }),
    { code: 'ended' },
  );
});

test('at most 16 devices can stay valid', async () => {
  const { chain, code } = await account();
  const made = await Promise.all(Array.from({ length: 17 }, () => newIdentity()));
  const keys = made.map((identity) => identity.pub);
  assert.equal((await keepList(keys.slice(0, 16))).length, 16);
  await assert.rejects(
    prepareReplace({
      chain, current: { code, passphrase: PASS }, next: await next(), keep: keys, ms: 2,
    }),
    /At most 16/,
  );
});

test('the policy: warnings from the 2nd, a backup from the 4th, refused from the 6th', () => {
  assert.equal(REPLACE_RECOMMENDED, 3);
  assert.equal(REPLACE_MAX, 5);
  assert.equal(MOVE_SHIPPED, true, 'Move exists (D21), so the limits hold');
  const at = (made) => replacePolicy(made);
  assert.deepEqual([at(0).next, at(0).warn, at(0).strong, at(0).over], [1, false, false, false]);
  assert.deepEqual([at(1).next, at(1).warn, at(1).strong], [2, true, false]);
  assert.deepEqual([at(2).warn, at(2).strong], [true, false]);
  assert.deepEqual([at(3).next, at(3).strong, at(3).over], [4, true, false]);
  assert.deepEqual([at(4).next, at(4).strong, at(4).over], [5, true, false]);
  assert.deepEqual([at(5).next, at(5).over], [6, true]);
  for (let made = 0; made < 9; made++) {
    assert.deepEqual(
      [at(made).blocked, at(made).needsBackup], [made + 1 > 5, made + 1 >= 4], `after ${made}`,
    );
  }
});
