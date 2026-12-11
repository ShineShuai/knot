// Move to a new account, the two key operations (crypto/move.js): a new account that has no
// device (a root key that exists for one signature), and the `end` of the old one.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeStatement, parseStatement, retiredBy, rootHash, verifyChain,
} from '../src/crypto/chain.js';
import { JOIN_MARKER, commitJoin, prepareJoin } from '../src/crypto/join.js';
import { makeAccountSheet, prepareEnd } from '../src/crypto/move.js';
import { deriveAccount, makeSafetyCode } from '../src/crypto/safety-code.js';
import { peerIdOf } from '../src/crypto/identity.js';
import { equalBytes } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { newIdentity } from './helpers.js';

const PASS = 'correct horse';

test('a new account without a device: one statement, by a root key that is gone', async () => {
  const code = await makeSafetyCode();
  const made = await makeAccountSheet({ code, passphrase: PASS, ms: 5000 });
  const st = parseStatement(made.statement);
  assert.equal(st.n, 1);
  assert.equal(st.keep.length, 0, 'it keeps no device: there is none');
  assert.equal(made.member, await peerIdOf(st.r), 'its id is known from the start');
  const chain = (await verifyChain(st.r, made.proof)).chain;
  const account = await deriveAccount(code, PASS);
  assert.equal(equalBytes(chain.keys[1], account.key.pub), true, 'the pair speaks for it');
  account.erase();
  // a second account made from the same pair is another account: the root key is random
  const other = await makeAccountSheet({ code, passphrase: PASS });
  assert.notEqual(other.member, made.member);
});

test('the first device of that account joins without anyone to let it in', async () => {
  const code = await makeSafetyCode();
  const made = await makeAccountSheet({ code, passphrase: PASS });
  const join = async (first) => {
    const kv = new MemoryKV();
    const done = await prepareJoin({
      code, passphrase: PASS, proof: made.proof, alias: 'Mac', first,
    });
    assert.equal(done.generation, 1);
    await kv.put(JOIN_MARKER, done.marker);
    await commitJoin(kv);
    return (await kv.get('delegate')).awaiting;
  };
  assert.equal(await join(true), false, 'nothing to wait for');
  assert.equal(await join(false), true, 'any other device waits for the grant');
});

test('the end statement closes the account: no key stays valid, the pair is checked', async () => {
  const [root, code] = [await newIdentity(), await makeSafetyCode()];
  const keyed = await deriveAccount(code, PASS);
  const first = await makeStatement(root, {
    r: root.pub, n: 1, prev: await rootHash(root.pub), t: keyed.key.pub, ms: 1000, keep: [],
  });
  keyed.erase();
  const chain = (await verifyChain(root.pub, [first.bytes])).chain;
  await assert.rejects(
    prepareEnd({ chain, current: { code, passphrase: 'not the passphrase' }, ms: 2000 }),
    { code: 'wrong_pair' },
  );
  const end = await prepareEnd({ chain, current: { code, passphrase: PASS }, ms: 2000 });
  assert.equal(end.member, root.id);
  const closed = await verifyChain(root.pub, [first.bytes, end.statement]);
  assert.equal(closed.ok, true);
  assert.equal(closed.chain.ended, true);
  const device = await newIdentity();
  assert.deepEqual(await retiredBy(device.pub, 1, closed.chain), { j: 2, ms: 2000 }, 'everyone');
  // once closed, the pair cannot do anything more
  await assert.rejects(
    prepareEnd({ chain: closed.chain, current: { code, passphrase: PASS }, ms: 3000 }),
    { code: 'ended' },
  );
});
