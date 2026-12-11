// Join an account on a new device (design 5.2, the local half): the person types the safety code
// and passphrase and gives the proof; the device checks that they make a key the proof names
// (the typing check), makes a device key of its own, certifies it with the account key for the
// generation that key speaks for, and erases the account key. No other device is needed for
// this; the rooms and settings come afterwards from a device that is online.
//
// Like Protect, the steps are written down in one record (`join`) first and finished at the next
// start (`commitJoin`), so a page that goes away half way leaves the device either as it was or
// joined.
import { equalBytes, fromB64u, toB64u } from '../util/bytes.js';
import { makeCertG, parseStatement, retiredBy, verifyChain } from './chain.js';
import { newDeviceKey, peerIdOf } from './identity.js';
import { deriveAccount, readSafetyCode } from './safety-code.js';

export const JOIN_MARKER = 'join';

/** `code`: bad_proof (not a chain of one account) | wrong_pair (the code and passphrase make a
 *  key the proof does not name: a typo) | old_sheet (the key is of an earlier generation: a
 *  later statement replaced it, and a device joined with it would be retired at once) | ended
 *  (the account was closed). i18n `joinErr_<code>`. */
export class JoinError extends Error {
  constructor(code) {
    super(code);
    this.name = 'JoinError';
    this.code = code;
  }
}

/** The proof as typed, pasted or scanned (statements, base64url, one to a line or apart by
 *  spaces) as statements in bytes; throws JoinError if any is not base64url. */
export function parseProof(text) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  try {
    return words.map((word) => {
      if (!/^[A-Za-z0-9_-]+$/.test(word)) throw new Error('not base64url');
      return fromB64u(word);
    });
  } catch { throw new JoinError('bad_proof'); }
}

/** The code as `readSafetyCode` gives it, from what was typed or already read. */
const readCode = (code) => (typeof code === 'string' ? readSafetyCode(code) : code);

/** The proof (statements as bytes) as a verified chain, or a JoinError. */
async function readProof(proof) {
  const first = Array.isArray(proof) && proof.length ? parseStatement(proof[0]) : null;
  if (!first) throw new JoinError('bad_proof');
  const checked = await verifyChain(first.r, proof);
  if (!checked.ok) throw new JoinError('bad_proof');
  return checked.chain;
}

/** Which generation does this key speak for in `chain`, if any (statements 1 to n)? */
function generationOf(chain, accountPub) {
  const at = chain.keys.findIndex((key, i) => i > 0 && equalBytes(key, accountPub));
  return at < 0 ? null : at;
}

/** The typing check: do `code` (as `readSafetyCode` gave it) and `passphrase` (null: none) make
 *  the account key of the latest generation of `proof`? Resolves to { member, generation } for the
 *  screen to show ("This joins account a1b2c3, generation 2. Correct?"); throws JoinError. */
export async function checkJoin({ code, passphrase, proof }) {
  const chain = await readProof(proof);
  const account = await deriveAccount(await readCode(code), passphrase);
  try { return await judge(chain, account.key.pub); } finally { account.erase(); }
}

async function judge(chain, accountPub) {
  const at = generationOf(chain, accountPub);
  if (at === null) throw new JoinError('wrong_pair');
  if (chain.ended) throw new JoinError('ended');
  if (at !== chain.statements.length) throw new JoinError('old_sheet');
  return { member: await peerIdOf(chain.r), generation: at };
}

/** The account key of the latest generation, for a device that holds the chain and the typed
 *  pair (Replace signs with it): `chain` is a verified chain, `code` as text or already read,
 *  `passphrase` null for none. Resolves to { account, member, generation }, where `account` has
 *  `key` (an Identity that signs) and `erase()`; the caller erases it. Throws JoinError as
 *  `checkJoin` does. */
export async function openAccount({ chain, code, passphrase }) {
  const account = await deriveAccount(await readCode(code), passphrase);
  try {
    const found = await judge(chain, account.key.pub);
    return { account, ...found };
  } catch (err) {
    account.erase();
    throw err;
  }
}

/** Make everything Join needs, store nothing: a device key and its certificate of the generation
 *  the pair speaks for. `alias`: the device's name. Resolves to { marker, member, generation };
 *  `marker` is the record to write (it holds the rendezvous secret that the pair makes, which
 *  reveals nothing of the pair). `first`: this is the first device of an account that has none (a
 *  Move), so no device will answer it: it starts with nothing to wait for. Throws JoinError as
 *  `checkJoin` does. */
export async function prepareJoin({
  code, passphrase, proof, alias, first = false, ms = Date.now(),
}) {
  const chain = await readProof(proof);
  const account = await deriveAccount(await readCode(code), passphrase);
  try {
    const { member, generation } = await judge(chain, account.key.pub);
    const fresh = await newDeviceKey();
    const cert = await makeCertG(account.key, {
      r: chain.r, d: fresh.identity.pub, name: alias, k: generation,
      h: chain.hashes[generation - 1], ms,
    });
    return {
      marker: {
        v: 1, cert, chain: proof, stored: fresh.stored, rv: account.rendezvous.slice(),
        ...(first ? { first: true } : {}),
      },
      member, generation,
    };
  } finally { account.erase(); }
}

/** Do what the record says: the device key becomes the stored identity and the certificate, the
 *  chain and the rendezvous secret are kept beside it. Safe to repeat. Resolves to true if there
 *  was a record. */
export async function commitJoin(kv) {
  const marker = await kv.get(JOIN_MARKER);
  if (!marker?.stored || !marker.cert || !Array.isArray(marker.chain)) return false;
  await kv.put('identity', marker.stored);
  // `awaiting`: it has no working secret yet (see AppModel.awaitingGrant); the first device of an
  // account has no one to wait for
  await kv.put('delegate', {
    cert: marker.cert, chain: marker.chain.map((s) => toB64u(s)), rv: toB64u(marker.rv),
    awaiting: !marker.first,
  });
  await kv.delete(JOIN_MARKER);
  return true;
}

