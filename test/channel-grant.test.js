// Sealed grants of a new working secret (crypto/channel-grant.js): who can read one, what forges
// one, and how two rotations at about the same time end in one choice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { newBoxKey } from '../src/crypto/box.js';
import {
  betterChannel, makeBoxAnnouncement, makeGrant, readBoxAnnouncement, readGrant,
} from '../src/crypto/channel-grant.js';
import { randomBytes, sha256, toB64u } from '../src/util/bytes.js';
import { newIdentity } from './helpers.js';

/** Two devices of an account, each with a box key. */
async function pair() {
  const [from, to] = [await newIdentity(), await newIdentity()];
  const boxKey = await newBoxKey();
  return { from, to, boxKey };
}
const flip = (text) => `${text.slice(0, 20)}${text[20] === 'A' ? 'B' : 'A'}${text.slice(21)}`;

test('a box key is announced by its device, and by nobody else', async () => {
  const { to, from, boxKey } = await pair();
  const item = await makeBoxAnnouncement(to, boxKey.pub);
  assert.deepEqual([...await readBoxAnnouncement(toB64u(to.pub), item)], [...boxKey.pub]);
  assert.equal(await readBoxAnnouncement(toB64u(from.pub), item), null, 'another device\'s name');
  assert.equal(await readBoxAnnouncement(toB64u(to.pub), { ...item, k: flip(item.k) }), null);
  assert.equal(await readBoxAnnouncement(toB64u(to.pub), { ...item, g: flip(item.g) }), null);
  assert.equal(await readBoxAnnouncement(toB64u(to.pub), { k: 'AAAA', g: item.g }), null);
  assert.equal(await readBoxAnnouncement(toB64u(to.pub), null), null);
});

test('a grant gives the secret to the device it is for, and to no other', async () => {
  const { from, to, boxKey } = await pair();
  const [fromText, toText] = [toB64u(from.pub), toB64u(to.pub)];
  const secret = randomBytes(16);
  const item = await makeGrant(from, { to: toText, toBoxPub: boxKey.pub, secret, n: 3 });
  assert.equal(item.n, 3);
  assert.equal(JSON.stringify(item).includes(toB64u(secret)), false, 'sealed');
  const got = await readGrant({ to: toText, from: fromText, item, boxKey });
  assert.deepEqual([...got.secret], [...secret]);
  assert.equal(got.n, 3);
  // another device's box key cannot open it
  const other = await newBoxKey();
  assert.equal(await readGrant({ to: toText, from: fromText, item, boxKey: other }), null);
});

test('a grant that is changed, moved or forged is not read', async () => {
  const { from, to, boxKey } = await pair();
  const [fromText, toText] = [toB64u(from.pub), toB64u(to.pub)];
  const other = toB64u((await newIdentity()).pub);
  const item = await makeGrant(from, {
    to: toText, toBoxPub: boxKey.pub, secret: randomBytes(16), n: 2,
  });
  const read = (over) => readGrant({ to: toText, from: fromText, item, boxKey, ...over });
  assert.notEqual(await read({}), null);
  assert.equal(await read({ item: { ...item, n: 3 } }), null, 'another number');
  assert.equal(await read({ item: { ...item, box: flip(item.box) } }), null);
  assert.equal(await read({ item: { ...item, sig: flip(item.sig) } }), null);
  assert.equal(await read({ from: other }), null, 'signed by someone else');
  assert.equal(await read({ to: other }), null, 'meant for someone else');
  assert.equal(await read({ item: { ...item, n: 0 } }), null);
  assert.equal(await read({ item: null }), null);
  // a stranger who knows the box key but not the device key cannot make one that counts
  const eve = await newIdentity();
  const forged = await makeGrant(eve, {
    to: toText, toBoxPub: boxKey.pub, secret: randomBytes(16), n: 9,
  });
  assert.equal(await read({ item: forged }), null, 'not signed by the device it names');
  // only a secret of the size of a room secret is one
  const short = await makeGrant(from, {
    to: toText, toBoxPub: boxKey.pub, secret: randomBytes(15), n: 2,
  });
  assert.equal(await read({ item: short }), null);
});

test('two rotations at about the same time end in one choice, whatever the order', async () => {
  const [a, b, c] = [randomBytes(16), randomBytes(16), randomBytes(16)];
  const hashes = await Promise.all([a, b].map((s) => sha256(s)));
  const lower = Buffer.compare(hashes[0], hashes[1]) < 0 ? a : b;
  const same = [{ secret: a, n: 4 }, { secret: b, n: 4 }];
  for (const order of [same, [...same].reverse()]) {
    assert.deepEqual([...(await betterChannel(...order)).secret], [...lower], 'the lower hash');
  }
  const newer = { secret: c, n: 5 };
  assert.equal((await betterChannel(...same, newer)).secret, c, 'the higher number first');
  assert.equal((await betterChannel(newer, null, ...same)).n, 5);
  assert.equal(await betterChannel(null, undefined), null);
  assert.equal((await betterChannel({ secret: a, n: 1 })).n, 1);
});
