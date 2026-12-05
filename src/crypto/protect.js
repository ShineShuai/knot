// Protect an account (design section 5.1): the original device signs statement 1 with its own
// key, which is the account id, and then gives that key up. It gets a key of its own, certified
// for generation 1 by the account key that the safety code and passphrase make. Nothing here
// touches rooms or the screen.
//
// The steps are written down first, in one record (`protect`), and then done; if the page goes
// away in between, the next start does the rest (`commitProtect`), so a device is either as it
// was or fully protected. The record holds no secret that makes the account key: that one, the
// seed and the code are never stored.
import { fromB64u, toB64u } from '../util/bytes.js';
import { keepList, makeCertG, makeStatement, parseStatement, rootHash } from './chain.js';
import { newDeviceKey } from './identity.js';
import { deriveAccount } from './safety-code.js';

export const MARKER = 'protect';

/** Make what Protect needs, store nothing. `root`: the device's own Identity. `keep`: public keys
 *  of the devices the root key certified that stay valid. `alias`: this device's name (it goes
 *  into the certificate). `ms`: the statement's stamp, above everything the root key signed.
 *  Resolves to { marker, member, statement } where `marker` is the record to write. */
export async function prepareProtect(root, { code, passphrase, keep = [], alias, ms }) {
  const account = await deriveAccount(code, passphrase);
  try {
    const statement = await makeStatement(root, {
      r: root.pub, n: 1, prev: await rootHash(root.pub), t: account.key.pub, ms,
      keep: await keepList(keep),
    });
    const fresh = await newDeviceKey();
    const cert = await makeCertG(account.key, {
      r: root.pub, d: fresh.identity.pub, name: alias, k: 1, h: statement.hash, ms,
    });
    return {
      marker: {
        v: 1, statement: statement.bytes, cert, stored: fresh.stored, rv: account.rendezvous.slice(),
      },
      member: root.id, statement: statement.bytes,
    };
  } finally { account.erase(); }
}

/** Do what the record says: the device key becomes the stored identity (the root key is gone
 *  from the store with it) and the certificate and chain are kept beside it. Safe to repeat.
 *  Resolves to true if there was a record. */
export async function commitProtect(kv) {
  const marker = await kv.get(MARKER);
  if (!marker?.stored || !marker.cert || !parseStatement(marker.statement)) return false;
  await kv.put('identity', marker.stored);
  const rv = marker.rv ? toB64u(marker.rv) : undefined; // the channel new devices meet on
  await kv.put('delegate', { cert: marker.cert, chain: [toB64u(marker.statement)], rv });
  await kv.delete(MARKER);
  return true;
}

/** The statements as text (what a sheet or a handshake carries). */
export const proofText = (statements) => statements.map((s) => toB64u(s));
export const proofBytes = (texts) => texts.map((s) => fromB64u(s));
