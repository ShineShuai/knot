// The safety code and the account key it makes (docs/accounts.md; design sections 3.1 and 4).
//
// A safety code is 128 random bits written as a version digit, 26 characters of Crockford base32
// and 2 check characters: `1-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. With the person's own
// passphrase (or none) it makes the account key: PBKDF2 gives a seed, HKDF gives the key and the
// rendezvous secret. Nothing here is stored: the key signs one statement or one certificate and
// is then erased (`erase`).
import { MIN_PASSPHRASE } from '../store/backup.js';
import { concat, randomBytes, sha256, utf8 } from '../util/bytes.js';
import { identityFromSeed } from './identity.js';

export const CODE_VERSION = 1;
/** Key stretching by code version. Read from here and never from a sheet: a number written on
 *  paper would be attacker input. A new version adds a row; old rows stay. */
const KDF = { 1: { iterations: 600_000 } };
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I, L, O, U
const [DATA_CHARS, CHECK_CHARS] = [26, 2];

/** `code`: not_a_code | bad_check | newer | short_passphrase (i18n `safetyErr_<code>`). */
export class SafetyCodeError extends Error {
  constructor(code) {
    super(code);
    this.name = 'SafetyCodeError';
    this.code = code;
  }
}

/** 16 bytes -> 26 characters (128 bits and 2 zero bits to fill the last character). */
function toChars(bytes, count) {
  let [bits, have, out] = [0, 0, ''];
  for (const byte of bytes) {
    bits = (bits << 8) | byte;
    have += 8;
    while (have >= 5) {
      out += ALPHABET[(bits >> (have - 5)) & 31];
      have -= 5;
    }
    bits &= (1 << have) - 1;
  }
  if (have) out += ALPHABET[(bits << (5 - have)) & 31];
  return out.slice(0, count);
}

/** 26 characters -> 16 bytes, or null if the two spare bits are not zero. */
function fromChars(text) {
  let [bits, have] = [0, 0];
  const out = [];
  for (const ch of text) {
    bits = (bits << 5) | ALPHABET.indexOf(ch);
    have += 5;
    if (have >= 8) {
      out.push((bits >> (have - 8)) & 255);
      have -= 8;
    }
    bits &= (1 << have) - 1;
  }
  return bits === 0 && out.length === 16 ? Uint8Array.from(out) : null;
}

/** The two check characters: the first 10 bits of SHA-256(version, data), so they cover the
 *  version too. */
async function checkOf(version, data) {
  const d = await sha256(concat(Uint8Array.of(version), data));
  return ALPHABET[d[0] >> 3] + ALPHABET[((d[0] & 7) << 2) | (d[1] >> 6)];
}

/** A new safety code: { text: `1-XXXX-...`, version, data: the 16 random bytes }. */
export async function makeSafetyCode(random = randomBytes(16)) {
  return { text: await writeCode(CODE_VERSION, random), version: CODE_VERSION, data: random };
}

async function writeCode(version, data) {
  const chars = toChars(data, DATA_CHARS) + await checkOf(version, data);
  return `${version}-${chars.match(/.{4}/g).join('-')}`;
}

/** Read a code as typed (spaces and dashes anywhere, any case; O reads as 0, I and L as 1).
 *  Resolves to { version, data }; throws SafetyCodeError. */
export async function readSafetyCode(input) {
  const squeezed = String(input ?? '').toUpperCase().replace(/[\s-]+/g, '')
    .replaceAll('O', '0').replace(/[IL]/g, '1');
  if (squeezed.length !== 1 + DATA_CHARS + CHECK_CHARS || ![...squeezed.slice(1)]
    .every((ch) => ALPHABET.includes(ch)) || !/^[1-9]$/.test(squeezed[0])) {
    throw new SafetyCodeError('not_a_code');
  }
  const version = Number(squeezed[0]);
  if (version > CODE_VERSION) throw new SafetyCodeError('newer');
  const data = fromChars(squeezed.slice(1, 1 + DATA_CHARS));
  if (!data) throw new SafetyCodeError('not_a_code');
  if (squeezed.slice(1 + DATA_CHARS) !== await checkOf(version, data)) {
    throw new SafetyCodeError('bad_check'); // a typo: the check covers the version too
  }
  return { version, data };
}

/** The passphrase as it is used: NFKC, lowercase, trimmed, runs of spaces made one. Lowercase
 *  costs a little strength and avoids the usual failure: a phone keyboard capitalising the first
 *  letter on another device. */
export const canonicalPassphrase = (text) => String(text ?? '').normalize('NFKC').toLowerCase()
  .trim().replace(/\s+/g, ' ');

/** Does this passphrase meet the minimum (in code points of its canonical form)? */
export const passphraseOk = (text) => [...canonicalPassphrase(text)].length >= MIN_PASSPHRASE;

/** An advisory estimate of how easy a passphrase is to guess, never a rule: { bits, level } with
 *  level `short` (under the minimum), `weak`, `ok` or `good`. Counted as NIST SP 800-63-2 does
 *  for text a person chose: 4 bits for the first character, 2 each up to the 8th, 1.5 up to the
 *  20th, 1 after. The count is made on the canonical form, so capitals add nothing; a passphrase
 *  of one or two characters repeated, or of a plain run (abcdefgh, 12345678), is `weak`. */
export function passphraseHint(text) {
  const chars = [...canonicalPassphrase(text)];
  if (chars.length < MIN_PASSPHRASE) return { bits: 0, level: 'short' };
  let bits = chars.reduce((sum, _, i) => sum + (i === 0 ? 4 : i < 8 ? 2 : i < 20 ? 1.5 : 1), 0);
  const steps = chars.slice(1).map((ch, i) => ch.codePointAt(0) - chars[i].codePointAt(0));
  const run = steps.filter((d) => d === 1 || d === -1 || d === 0).length >= chars.length - 2;
  if (run || new Set(chars).size <= 2) bits = Math.min(bits, 12);
  return { bits, level: bits < 24 ? 'weak' : bits < 34 ? 'ok' : 'good' };
}

/** The account key and the rendezvous secret for a code and a passphrase (`null`: no passphrase;
 *  an empty or short one is refused). Resolves to { key: an Identity, rendezvous: 32 bytes,
 *  erase() } (call it as soon as the key has signed). About 0.1 s on a desktop, the slowest
 *  supported phone is meant to need about 1 s. */
export async function deriveAccount(code, passphrase) {
  const { version, data } = code;
  const params = KDF[version];
  if (!params) throw new SafetyCodeError('newer');
  if (passphrase !== null && !passphraseOk(passphrase)) {
    throw new SafetyCodeError('short_passphrase');
  }
  const typed = passphrase === null ? '' : canonicalPassphrase(passphrase);
  const password = utf8.encode(`knot|${typed}`);
  const salt = concat(utf8.encode('knot/seed|'), Uint8Array.of(version), data);
  const pbkdf = await crypto.subtle.importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
  const seed = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: params.iterations }, pbkdf, 256));
  const hkdf = await crypto.subtle.importKey('raw', seed, 'HKDF', false, ['deriveBits']);
  const part = async (info) => new Uint8Array(await crypto.subtle.deriveBits({
    name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8.encode(info),
  }, hkdf, 256));
  const [keySeed, rendezvous] = [await part('knot/account'), await part('knot/rendezvous')];
  const key = await identityFromSeed(keySeed);
  seed.fill(0);
  keySeed.fill(0);
  return { key, rendezvous, erase: () => { key.erase(); rendezvous.fill(0); } };
}
