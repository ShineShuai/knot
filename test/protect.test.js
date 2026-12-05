// Protect at the level of keys and storage: what is made, what is written down first, what a
// restart in the middle does, and the end statement.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AccountChains } from '../src/chat/account-chains.js';
import {
  keepList, makeEnd, parseStatement, verifyCertG, verifyChain,
} from '../src/crypto/chain.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity, newDeviceKey } from '../src/crypto/identity.js';
import { MARKER, commitProtect, prepareProtect } from '../src/crypto/protect.js';
import { deriveAccount, makeSafetyCode } from '../src/crypto/safety-code.js';
import { toB64u } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { newIdentity } from './helpers.js';

const PASS = 'correct horse';
const T = 1_700_000_000_000;

async function made({ keep = [], passphrase = PASS } = {}) {
  const root = await newIdentity();
  const code = await makeSafetyCode();
  const result = await prepareProtect(root, { code, passphrase, keep, alias: 'Mac', ms: T });
  return { root, code, ...result };
}

test('Protect: statement 1 under the root key, a certificate under the account key', async () => {
  const [phone, tablet] = [await newIdentity(), await newIdentity()];
  const { root, code, marker, member, statement } = await made({ keep: [tablet.pub, phone.pub] });
  const st = parseStatement(statement);
  assert.equal(member, root.id);
  assert.deepEqual([st.n, st.ms], [1, T]);
  assert.deepEqual(st.keep.map(toB64u), (await keepList([phone.pub, tablet.pub])).map(toB64u));
  const checked = await verifyChain(root.pub, [statement]);
  assert.equal(checked.ok, true, 'signed by the root key');
  const read = await verifyCertG(marker.cert, checked.chain);
  assert.deepEqual([read.member, read.k, read.retired], [root.id, 1, null]);
  assert.equal(marker.cert.n, 'Mac');
  assert.notEqual(marker.cert.d, toB64u(root.pub), 'the device gets a key of its own');
  // the account key is the one the code and passphrase make, and nothing else holds it
  const again = await deriveAccount(code, PASS);
  assert.deepEqual([...again.key.pub], [...st.t]);
  assert.deepEqual(Object.keys(marker).sort(), ['cert', 'rv', 'statement', 'stored', 'v']);
  assert.deepEqual([...marker.rv], [...again.rendezvous], 'the channel new devices meet on');
  assert.equal(st.keep.length, 2);
  again.erase();
});

test('without a passphrase the account key still comes from the code alone', async () => {
  const { code, statement } = await made({ passphrase: null });
  const key = await deriveAccount(code, null);
  assert.deepEqual([...key.key.pub], [...parseStatement(statement).t]);
  key.erase();
  const wrong = await deriveAccount(code, PASS);
  assert.notDeepEqual([...wrong.key.pub], [...parseStatement(statement).t]);
  wrong.erase();
  await assert.rejects(made({ passphrase: 'short' }), { code: 'short_passphrase' });
});

test('committing makes the device key the identity; a restart reads its chain', async () => {
  const kv = new MemoryKV();
  const root = await loadIdentity(kv); // the stored root key of an original device
  const code = await makeSafetyCode();
  const { marker } = await prepareProtect(root, { code, passphrase: PASS, alias: 'Mac', ms: T });
  await kv.put(MARKER, marker);
  assert.equal(await commitProtect(kv), true);
  assert.equal(await kv.get(MARKER), undefined);
  assert.equal(await commitProtect(kv), false, 'nothing left to do');
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  assert.equal(identity.member, root.id);
  assert.notEqual(identity.id, root.id);
  assert.equal(identity.cert.g.k, 1);
  assert.equal(identity.chain.length, 1);
  assert.equal(toB64u(identity.pub), marker.cert.d);
  // it signs as a device of the account, which the chain proves
  const checked = await verifyChain(root.pub, identity.chain);
  assert.equal((await verifyCertG(identity.cert, checked.chain)).member, root.id);
});

test('a page that went away half way is finished at the next start, from any point', async () => {
  const kv = new MemoryKV();
  const root = await loadIdentity(kv);
  const { marker } = await prepareProtect(root, {
    code: await makeSafetyCode(), passphrase: PASS, alias: 'Mac', ms: T,
  });
  await kv.put(MARKER, marker);
  await kv.put('identity', marker.stored); // died after the first write
  assert.equal((await loadIdentity(kv)).id === root.id, false);
  assert.equal(await commitProtect(kv), true);
  const identity = await applyDelegation(await loadIdentity(kv), kv);
  assert.equal(identity.member, root.id);
  assert.equal(identity.cert.g.k, 1);
  // and before any write: the device is as it was
  const idle = new MemoryKV();
  const same = await loadIdentity(idle);
  assert.equal(await commitProtect(idle), false);
  assert.equal((await applyDelegation(await loadIdentity(idle), idle)).id, same.id);
});

test('a damaged record leaves the device as it is: wrong chain, wrong device', async () => {
  const kv = new MemoryKV();
  const root = await loadIdentity(kv);
  const { marker } = await prepareProtect(root, {
    code: await makeSafetyCode(), passphrase: PASS, alias: 'Mac', ms: T,
  });
  await kv.put(MARKER, marker);
  await commitProtect(kv);
  const record = await kv.get('delegate');
  const device = await loadIdentity(kv);
  const bent = (chain) => kv.put('delegate', { ...record, chain });
  const flipped = Uint8Array.from(Buffer.from(record.chain[0], 'base64url'));
  flipped[150] ^= 1;
  for (const chain of [[toB64u(flipped)], [], null, ['x']]) {
    await bent(chain);
    const loaded = await applyDelegation(await loadIdentity(kv), kv);
    assert.equal(loaded.cert, null);
    assert.equal(loaded.member, device.id, 'it speaks for nobody');
  }
  const spare = await newDeviceKey(); // a certificate for another device's key
  await kv.put('identity', spare.stored);
  await kv.put('delegate', record);
  const stranger = await applyDelegation(await loadIdentity(kv), kv);
  assert.equal(stranger.cert, null);
  assert.equal(stranger.id, spare.identity.id);
});

test('an end statement closes the chain: nobody speaks for the account afterwards', async () => {
  const root = await newIdentity();
  const code = await makeSafetyCode();
  const { statement } = await prepareProtect(root, { code, passphrase: PASS, alias: 'Mac', ms: T });
  const { chain } = await verifyChain(root.pub, [statement]);
  const key = await deriveAccount(code, PASS); // the key of statement 1 signs the end
  const end = await makeEnd(key.key, chain, { ms: T + 5000 });
  key.erase();
  const parsed = parseStatement(end.bytes);
  assert.deepEqual([parsed.n, parsed.ms, parsed.keep.length], [2, T + 5000, 0]);
  const closed = await verifyChain(root.pub, [statement, end.bytes]);
  assert.equal(closed.ok && closed.chain.ended, true);
  const held = new AccountChains();
  assert.equal((await held.add(statement)).status, 'new');
  assert.equal((await held.add(end.bytes)).status, 'new');
  assert.equal(held.ended(toB64u(root.pub)), true);
});
