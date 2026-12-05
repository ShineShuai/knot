// The safety code (writing, reading, typos) and the account key made from it and a passphrase.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SafetyCodeError, canonicalPassphrase, deriveAccount, makeSafetyCode, passphraseHint, passphraseOk,
  readSafetyCode,
} from '../src/crypto/safety-code.js';
import { verifySignature } from '../src/crypto/identity.js';
import { toB64u } from '../src/util/bytes.js';

const data = Uint8Array.from({ length: 16 }, (_, i) => i * 17 + 3);
const fails = (promise, code) => assert.rejects(promise, (err) => err.code === code
  && err instanceof SafetyCodeError, code);

test('a code: a version digit, 26 characters, 2 check characters, in groups of four', async () => {
  const code = await makeSafetyCode(data);
  assert.match(code.text, /^1(-[0-9A-HJKMNP-TV-Z]{4}){7}$/);
  const read = await readSafetyCode(code.text);
  assert.equal(read.version, 1);
  assert.deepEqual([...read.data], [...data]);
  const fresh = await Promise.all([makeSafetyCode(), makeSafetyCode()]);
  assert.notEqual(fresh[0].text, fresh[1].text);
  assert.equal(fresh[0].data.length, 16);
});

test('typing: any case, spaces and dashes anywhere, O for 0, I and L for 1', async () => {
  const zeros = await makeSafetyCode(new Uint8Array(16)); // every data character is 0
  const typed = zeros.text.toLowerCase().replaceAll('0', 'o').replaceAll('-', '  ');
  assert.deepEqual([...(await readSafetyCode(typed)).data], [...new Uint8Array(16)]);
  const ones = (await makeSafetyCode(data)).text;
  assert.deepEqual([...(await readSafetyCode(` ${ones.replaceAll('-', ' ')}\n`)).data], [...data]);
  const withOne = (await makeSafetyCode(Uint8Array.from({ length: 16 }, () => 8))).text; // 00001000
  assert.equal(withOne.includes('1'), true);
  const asL = withOne.replaceAll('1', 'l');
  assert.deepEqual([...(await readSafetyCode(asL)).data], new Array(16).fill(8));
});

test('what is not a code, or has a typo, or is from a newer version, is told apart', async () => {
  const text = (await makeSafetyCode(data)).text;
  await fails(readSafetyCode(''), 'not_a_code');
  await fails(readSafetyCode(text.slice(0, -1)), 'not_a_code');
  await fails(readSafetyCode(`${text}A`), 'not_a_code');
  await fails(readSafetyCode(text.replace(/[0-9A-Z]$/, 'U')), 'not_a_code'); // no U in the alphabet
  await fails(readSafetyCode(`0${text.slice(1)}`), 'not_a_code');
  await fails(readSafetyCode(`2${text.slice(1)}`), 'newer');
  const chars = [...text];
  const at = chars.findIndex((c, i) => i > 3 && c !== '-');
  chars[at] = chars[at] === 'A' ? 'B' : 'A';
  await fails(readSafetyCode(chars.join('')), 'bad_check');
  const swapped = text.replace(/^(1-.)(.)(.)/, (all, a, x, y) => (x === y ? all : `${a}${y}${x}`));
  assert.notEqual(swapped, text);
  await fails(readSafetyCode(swapped), 'bad_check');
  // the two spare bits of the last data character must be zero
  const loose = text.replace(/(.)(.{2})$/, (_, c, check) => `${c === 'Z' ? 'Y' : 'Z'}${check}`);
  await fails(readSafetyCode(loose), 'not_a_code');
});

test('the passphrase: canonical form, minimum of 8 characters after it', () => {
  assert.equal(canonicalPassphrase('  Correct   HORSE\t'), 'correct horse');
  assert.equal(canonicalPassphrase('ＡＢＣ１'), 'abc1', 'NFKC');
  assert.equal(passphraseOk('seven77'), false);
  assert.equal(passphraseOk('eight888'), true);
  assert.equal(passphraseOk('        a'), false, 'spaces count for nothing');
  assert.equal(passphraseOk('ａｂｃｄｅｆｇｈ'), true);
  assert.equal(passphraseOk('😀'.repeat(8)), true, 'code points, not UTF-16 units');
  assert.equal(passphraseOk(null), false);
});

test('the same code and passphrase give the same account key, anything else another', async () => {
  const code = await readSafetyCode((await makeSafetyCode(data)).text);
  const other = await makeSafetyCode();
  const [a, b, c, d, e] = await Promise.all([
    deriveAccount(code, 'correct horse'), deriveAccount(code, ' Correct  Horse '),
    deriveAccount(code, 'correct horses'), deriveAccount(code, null),
    deriveAccount(other, 'correct horse'),
  ]);
  assert.equal(toB64u(a.key.pub), toB64u(b.key.pub), 'case and spacing do not matter');
  assert.equal(new Set([a, c, d, e].map((x) => toB64u(x.key.pub))).size, 4);
  assert.equal(new Set([a, c, d, e].map((x) => toB64u(x.rendezvous))).size, 4);
  assert.notEqual(toB64u(a.rendezvous), toB64u(a.key.pub), 'the two are independent');
  const sig = await a.key.sign(new Uint8Array([1, 2, 3]));
  assert.equal(await verifySignature(a.key.pub, sig, new Uint8Array([1, 2, 3])), true);
  a.erase();
  assert.deepEqual([...a.rendezvous], new Array(32).fill(0));
  await assert.rejects(a.key.sign(new Uint8Array(1)), /erased/);
});

test('a short passphrase is refused, none (null) is a choice, newer is not guessed', async () => {
  const code = await readSafetyCode((await makeSafetyCode()).text);
  await fails(deriveAccount(code, 'short'), 'short_passphrase');
  await fails(deriveAccount(code, ''), 'short_passphrase');
  await fails(deriveAccount({ version: 9, data: code.data }, 'correct horse'), 'newer');
  const none = await deriveAccount(code, null);
  assert.equal(none.key.pub.length, 32);
  none.erase();
});

test('the meter is advice: runs and repeats are weak, a few words are good, capitals add nothing', () => {
  const level = (text) => passphraseHint(text).level;
  assert.equal(level('short'), 'short');
  for (const weak of ['aaaaaaaa', '12345678', 'abcdefgh', 'abababab', 'x7#k9!qz']) {
    assert.equal(level(weak), 'weak', weak);
  }
  assert.equal(level('Correct Horse'), 'ok');
  assert.equal(level('correct horse battery staple'), 'good');
  assert.equal(passphraseHint('Correct HORSE').bits, passphraseHint('correct horse').bits);
  assert.ok(passphraseHint('correct horse battery').bits > passphraseHint('correct horse').bits);
  assert.equal(passphraseHint('ａｂｃｄｅｆｇｈｉｊ').bits, passphraseHint('abcdefghij').bits, 'NFKC');
});
