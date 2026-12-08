// The rendezvous messages (crypto/rendezvous.js): what a new device says, what a device of the
// account decides and answers, and what the new device accepts. Pure: no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { newBoxKey } from '../src/crypto/box.js';
import { makeCertG, verifyChain } from '../src/crypto/chain.js';
import {
  decide, makeAnswer, makeHello, readAnswer, readHello, rendezvousKeys, statementBytes,
} from '../src/crypto/rendezvous.js';
import { fromUtf8, randomBytes, toB64u, utf8 } from '../src/util/bytes.js';
import { Account } from './chain-kit.js';
import { newIdentity } from './helpers.js';

const WORKING = randomBytes(16);
/** Text with one character in the middle changed (the last one of a base64 text can hold bits
 *  that decoding ignores, so a change there may change nothing). */
const flipped = (text) => `${text.slice(0, 20)}${text[20] === 'A' ? 'B' : 'A'}${text.slice(21)}`;

/** An account with statement 1, an answering device and a new device, both of generation 1. */
async function world() {
  const account = await Account.make();
  await account.statement();
  const [answerer, joiner] = [await account.device('Mac'), await account.device('Phone')];
  const keys = await rendezvousKeys(randomBytes(32));
  const chainOf = async (statements = account.statements) => {
    const checked = await verifyChain(account.root.pub, statements);
    assert.ok(checked.ok);
    return checked.chain;
  };
  const boxKey = await newBoxKey();
  Object.assign(joiner, { chain: account.statements });
  const hello = await makeHello(joiner, { channelId: keys.id, boxPub: boxKey.pub });
  const read = await readHello(hello, { channelId: keys.id });
  const own = async () => ({ cert: joiner.cert, pub: joiner.pub, chain: await chainOf() });
  return { account, answerer, joiner, keys, chainOf, boxKey, hello, read, own };
}

test('a hello carries the certificate and chain, and is read as the new device\'s', async () => {
  const { joiner, keys, hello, read, account } = await world();
  assert.equal(read.id, joiner.id);
  assert.equal(read.member, account.id);
  assert.deepEqual(read.cert, joiner.cert);
  assert.equal(read.chain.statements.length, 1);
  assert.equal(await readHello(hello, { channelId: 'another-channel' }), null, 'another channel');
  assert.equal(await readHello(hello, { channelId: keys.id, now: Date.now() + 11 * 60_000 }),
    null, 'old');
});

test('a hello that is forged or not of an account is not read', async () => {
  const { account, joiner, keys, boxKey } = await world();
  const make = (identity, mine) => makeHello(
    Object.assign(identity, mine), { channelId: keys.id, boxPub: boxKey.pub },
  );
  // a stranger names the account but holds no key of it: its certificate is signed by itself
  const stranger = await newIdentity();
  const forged = await makeCertG(stranger, {
    r: account.root.pub, d: stranger.pub, name: 'Eve', k: 1, h: account.hashes[0],
  });
  const fake = await make(stranger, { cert: forged, chain: account.statements });
  assert.equal(await readHello(fake, { channelId: keys.id }), null, 'certificate not signed');
  // the right certificate, sent by a device that does not hold its key
  const thief = await newIdentity();
  const stolen = await make(thief, { cert: joiner.cert, chain: account.statements });
  assert.equal(await readHello(stolen, { channelId: keys.id }), null, 'not its own key');
  // tampered in transit
  const real = await make(joiner, { chain: account.statements });
  const edited = JSON.parse(fromUtf8(real));
  edited.chain = [flipped(edited.chain[0])];
  assert.equal(await readHello(utf8.encode(JSON.stringify(edited)), { channelId: keys.id }), null);
  assert.equal(await readHello(utf8.encode('{"t":"hello"'), { channelId: keys.id }), null);
});

test('the answering device grants when the chains agree and it stands under them', async () => {
  const { answerer, chainOf, read } = await world();
  const own = { cert: answerer.cert, pub: answerer.pub, chain: await chainOf() };
  const verdict = await decide(read, own);
  assert.equal(verdict.kind, 'grant');
  assert.equal(verdict.chain.statements.length, 1);
  const other = await world(); // a hello of another account is not ours to answer
  assert.equal(await decide(other.read, own), null);
});

test('a device that is behind still answers a new device of a later generation', async () => {
  const { account, answerer, keys, chainOf } = await world();
  const behind = { cert: answerer.cert, pub: answerer.pub, chain: await chainOf() };
  await account.statement({ keep: [answerer] }); // statement 2 keeps it; it has not heard of it
  const tablet = Object.assign(await account.device('Tablet', { gen: 2 }), {
    chain: account.statements,
  });
  const hello = await readHello(
    await makeHello(tablet, { channelId: keys.id, boxPub: (await newBoxKey()).pub }),
    { channelId: keys.id },
  );
  const verdict = await decide(hello, behind);
  assert.equal(verdict.kind, 'grant');
  assert.equal(verdict.chain.statements.length, 2, 'it answers with the later chain');
});

test('a statement the new device lacks retires it: it is told, with no secret', async () => {
  const { answerer, account, chainOf, read } = await world();
  await account.statement({ keep: [answerer] }); // statement 2 keeps the answering device only
  const own = { cert: answerer.cert, pub: answerer.pub, chain: await chainOf() };
  const verdict = await decide(read, own);
  assert.equal(verdict.kind, 'stale');
  assert.equal(verdict.chain.statements.length, 2);
});

test('a device that a later statement retired does not answer', async () => {
  const { account, answerer, chainOf, read } = await world();
  await account.statement({ keep: [] }); // statement 2 keeps nobody: the answering device is gone
  const own = { cert: answerer.cert, pub: answerer.pub, chain: await chainOf() };
  assert.equal(await decide(read, own), null);
});

test('chains that part at a statement are two branches: no answer', async () => {
  const { account, answerer, keys, chainOf } = await world();
  const rival = await account.statement({ after: 1, push: false, keep: [answerer] });
  await account.statement({ keep: [answerer] }); // the statement 2 this account follows
  const tablet = Object.assign(await account.device('Tablet', { gen: 2 }), {
    chain: account.statements,
  });
  const hello = await readHello(
    await makeHello(tablet, { channelId: keys.id, boxPub: (await newBoxKey()).pub }),
    { channelId: keys.id },
  );
  const forked = await chainOf([account.statements[0], rival.bytes]);
  const own = { cert: answerer.cert, pub: answerer.pub, chain: forked };
  assert.equal(await decide(hello, own), null);
});

test('the answer is sealed to the new device and carries the chain', async () => {
  const { answerer, keys, joiner, boxKey, chainOf, read, own } = await world();
  const chain = await chainOf();
  const answer = await makeAnswer(answerer, {
    channelId: keys.id, hello: read, secret: WORKING, chain,
  });
  assert.ok(!fromUtf8(answer).includes(toB64u(WORKING)), 'the secret is not in the open');
  const got = await readAnswer(answer, {
    channelId: keys.id, selfId: joiner.id, boxKey, own: await own(),
  });
  assert.equal(got.t, 'grant');
  assert.deepEqual([...got.secret], [...WORKING]);
  assert.equal(got.statements.length, 1);
});

test('an answer is accepted only by the device it is for, from one of the account', async () => {
  const { answerer, account, keys, joiner, boxKey, chainOf, read, own } = await world();
  const chain = await chainOf();
  const send = (who, opts = {}) => makeAnswer(who, {
    channelId: keys.id, hello: read, secret: WORKING, chain, ...opts,
  });
  const take = (bytes, extra = {}) => readAnswer(bytes, {
    channelId: keys.id, selfId: joiner.id, boxKey, ...extra,
  }).then(async (r) => r ?? null, () => null);
  const good = await send(answerer);
  assert.equal((await take(good, { own: await own() })).t, 'grant');
  assert.equal(await take(good, { own: await own(), selfId: 'x'.repeat(11) }), null, 'not for us');
  assert.equal(await take(good, { own: await own(), channelId: 'elsewhere' }), null, 'channel');
  assert.equal(await take(good, { own: await own(), boxKey: await newBoxKey() }), null, 'key');
  // a stranger who knows the channel: no certificate of the account, so no word of it counts
  const eve = await newIdentity();
  const eveCert = await makeCertG(eve, {
    r: account.root.pub, d: eve.pub, name: 'Eve', k: 1, h: account.hashes[0],
  });
  const fake = await send(Object.assign(eve, { cert: eveCert }), { secret: randomBytes(16) });
  assert.equal(await take(fake, { own: await own() }), null, 'a false secret');
  // a device of another account
  const other = await world();
  const alien = await send(other.answerer);
  assert.equal(await take(alien, { own: await own() }), null, 'another account');
  // the secret must be a room secret
  assert.equal(await take(await send(answerer, { secret: randomBytes(15) }),
    { own: await own() }), null, 'wrong size');
  // the signature covers the sealed part
  const edited = JSON.parse(fromUtf8(good));
  edited.sig = flipped(edited.sig);
  assert.equal(await take(utf8.encode(JSON.stringify(edited)), { own: await own() }), null);
});

test('an answer from a later chain that retired the new device says so, no secret', async () => {
  const { answerer, account, keys, joiner, boxKey, read, own } = await world();
  await account.statement({ keep: [answerer] });
  const chain = (await verifyChain(account.root.pub, account.statements)).chain;
  const bytes = await makeAnswer(answerer, {
    channelId: keys.id, hello: read, secret: null, chain,
  });
  const got = await readAnswer(bytes, {
    channelId: keys.id, selfId: joiner.id, boxKey, own: await own(),
  });
  assert.equal(got.t, 'stale');
  assert.equal(got.statements.length, 2);
  assert.equal(got.secret, undefined);
  // the same answer carrying a secret anyway is still only 'stale': a retired device gets none
  const sneaky = await makeAnswer(answerer, {
    channelId: keys.id, hello: read, secret: WORKING, chain,
  });
  const again = await readAnswer(sneaky, {
    channelId: keys.id, selfId: joiner.id, boxKey, own: await own(),
  });
  assert.equal(again.t, 'stale');
  assert.equal(again.secret, undefined);
});

test('statements in a message are limited in number and kind', () => {
  assert.equal(statementBytes([]), null);
  assert.equal(statementBytes('x'), null);
  assert.equal(statementBytes(['a b']), null);
  assert.equal(statementBytes(['A'.repeat(601)]), null);
  assert.equal(statementBytes(Array(101).fill('AAAA')), null);
  assert.equal(statementBytes(['AAAA']).length, 1);
});
