// Join at the level of keys and storage: the typing check (which pair names which generation of a
// proof), what is made for the new device, the record that is written first and finished at the
// next start.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeEnd, makeStatement, retiredBy, rootHash, verifyCertG, verifyChain,
} from '../src/crypto/chain.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import {
  JOIN_MARKER, JoinError, checkJoin, commitJoin, parseProof, prepareJoin,
} from '../src/crypto/join.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { prepareProtect } from '../src/crypto/protect.js';
import { deriveAccount, makeSafetyCode } from '../src/crypto/safety-code.js';
import { toB64u } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { newIdentity } from './helpers.js';

const PASS = 'correct horse';
const T = 1_700_000_000_000;
const fails = (promise, code) => assert.rejects(promise, (err) => err instanceof JoinError
  && err.code === code, code);

/** An account of `generations` statements; `codes[i]` makes the key of statement i + 1. */
async function account(generations = 1) {
  const root = await newIdentity();
  const [codes, keys, proof] = [[], [], []];
  let [signer, prev] = [root, await rootHash(root.pub)];
  for (let i = 0; i < generations; i++) {
    codes.push(await makeSafetyCode());
    keys.push(await deriveAccount(codes[i], PASS));
    const made = await makeStatement(signer, {
      r: root.pub, n: i + 1, prev, t: keys[i].key.pub, ms: T + 1000 * i, keep: [],
    });
    proof.push(made.bytes);
    [signer, prev] = [keys[i].key, made.hash];
  }
  return { root, codes, keys, proof };
}

test('the typing check names the account and generation the pair speaks for', async () => {
  const w = await account(1);
  assert.deepEqual(await checkJoin({ code: w.codes[0], passphrase: PASS, proof: w.proof }),
    { member: w.root.id, generation: 1 });
  // as typed: lowercase, spaces for dashes, the passphrase in another case; the proof as pasted
  const typed = w.codes[0].text.toLowerCase().replaceAll('-', ' ');
  const pasted = parseProof(w.proof.map((s) => toB64u(s)).join('\n'));
  const read = await checkJoin({ code: typed, passphrase: ' Correct  HORSE ', proof: pasted });
  assert.equal(read.generation, 1);
});

test('a typo, or a pair of another account, is told apart from a good one', async () => {
  const w = await account(1);
  const other = await makeSafetyCode();
  const wrong = { code: w.codes[0], passphrase: 'correct horses', proof: w.proof };
  await fails(checkJoin(wrong), 'wrong_pair');
  await fails(checkJoin({ code: other, passphrase: PASS, proof: w.proof }), 'wrong_pair');
  await assert.rejects(checkJoin({ code: w.codes[0], passphrase: 'short', proof: w.proof }),
    { code: 'short_passphrase' });
  await assert.rejects(checkJoin({ code: 'not a code', passphrase: PASS, proof: w.proof }),
    { code: 'not_a_code' });
});

test('only the latest generation can join: an older sheet was replaced', async () => {
  const w = await account(2);
  const latest = await checkJoin({ code: w.codes[1], passphrase: PASS, proof: w.proof });
  assert.equal(latest.generation, 2);
  await fails(checkJoin({ code: w.codes[0], passphrase: PASS, proof: w.proof }), 'old_sheet');
  // with only statement 1 of the proof (an old copy of the proof), the old sheet still joins:
  // nothing in it says it was replaced, and the first room it meets will refuse it
  const oldCopy = await checkJoin({ code: w.codes[0], passphrase: PASS, proof: [w.proof[0]] });
  assert.equal(oldCopy.generation, 1);
});

test('a closed account cannot be joined', async () => {
  const w = await account(1);
  const { chain } = await verifyChain(w.root.pub, w.proof);
  const end = await makeEnd(w.keys[0].key, chain, { ms: T + 5000 });
  const closed = { code: w.codes[0], passphrase: PASS, proof: [...w.proof, end.bytes] };
  await fails(checkJoin(closed), 'ended');
});

test('a proof that is not a chain of one account is refused', async () => {
  const w = await account(2);
  const flipped = w.proof[0].slice();
  flipped[100] ^= 1;
  const stranger = await account(1);
  const bad = [[], null, [new Uint8Array(10)], [flipped, w.proof[1]], [w.proof[1], w.proof[0]],
    [w.proof[0], stranger.proof[0]], [w.proof[1]]];
  for (const proof of bad) {
    await fails(checkJoin({ code: w.codes[1], passphrase: PASS, proof }), 'bad_proof');
  }
  assert.throws(() => parseProof('abc def*'), { code: 'bad_proof' });
  assert.deepEqual(parseProof('  \n'), []);
});

test('what Join makes: a device key and a certificate of the generation, not retired', async () => {
  const w = await account(2);
  const { marker, member, generation } = await prepareJoin({
    code: w.codes[1], passphrase: PASS, proof: w.proof, alias: 'Phone', ms: T + 9000,
  });
  assert.deepEqual([member, generation], [w.root.id, 2]);
  const { chain } = await verifyChain(w.root.pub, w.proof);
  const read = await verifyCertG(marker.cert, chain);
  assert.deepEqual([read.member, read.k, read.retired], [w.root.id, 2, null]);
  assert.equal(marker.cert.n, 'Phone');
  const device = Uint8Array.from(Buffer.from(marker.cert.d, 'base64url'));
  assert.equal(await retiredBy(device, 2, chain), null);
  assert.deepEqual(Object.keys(marker).sort(), ['cert', 'chain', 'rv', 'stored', 'v']);
  const again = await deriveAccount(w.codes[1], PASS);
  assert.deepEqual([...marker.rv], [...again.rendezvous], 'the channel the pair makes');
  again.erase();
});

test('Protect and Join make the same rendezvous channel from the same pair', async () => {
  const root = await newIdentity();
  const code = await makeSafetyCode();
  const protectedBy = await prepareProtect(root, { code, passphrase: PASS, alias: 'Mac', ms: T });
  const joined = await prepareJoin({
    code, passphrase: PASS, proof: [protectedBy.statement], alias: 'Phone', ms: T + 1,
  });
  assert.deepEqual([...joined.marker.rv], [...protectedBy.marker.rv]);
  assert.equal(joined.generation, 1);
  assert.equal(joined.member, protectedBy.member);
});

test('committing makes the device one of the account; a restart reads it', async () => {
  const w = await account(1);
  const kv = new MemoryKV();
  const before = await loadIdentity(kv); // the fresh device's own key
  const { marker } = await prepareJoin({
    code: w.codes[0], passphrase: PASS, proof: w.proof, alias: 'Phone', ms: T + 5,
  });
  await kv.put(JOIN_MARKER, marker);
  await kv.put('identity', marker.stored); // died after the first write
  assert.equal(await commitJoin(kv), true);
  assert.equal(await kv.get(JOIN_MARKER), undefined);
  assert.equal(await commitJoin(kv), false, 'nothing left to do');
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  assert.equal(identity.member, w.root.id);
  assert.notEqual(identity.id, before.id);
  assert.equal(identity.cert.g.k, 1);
  assert.equal(identity.chain.length, 1);
  assert.deepEqual([...identity.rendezvous], [...marker.rv]);
  // and before any write the device is as it was
  const idle = new MemoryKV();
  const same = await loadIdentity(idle);
  assert.equal(await commitJoin(idle), false);
  assert.equal((await applyDelegation(await loadIdentity(idle), idle)).id, same.id);
});
