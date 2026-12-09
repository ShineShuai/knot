// Rotation of the working secret (design D10 and section 6): the new secret reaches each device
// that stays, and only those, as a sealed grant to that device's box key. Nothing here knows
// about sync items or rooms; the app writes what these functions make.
//
//   box key announcement  { k, g }  a device's X25519 public key `k`, signed by its device key `g`
//                                   (no sibling can put its own key in its place)
//   grant                 { n, box, sig }  the secret sealed to one device, number `n` of the
//                                   rotation, signed by the device that rotates
//
// Two devices may rotate at about the same time. Each rotation has a number; the higher number
// wins, and at one number the secret with the lower hash, so that devices that see both choose
// alike (`betterChannel`).
import { fromB64u, sha256, toB64u, utf8 } from '../util/bytes.js';
import { openBox, sealBox } from './box.js';
import { verifySignature } from './identity.js';

export const SECRET_BYTES = 16;
const text = (...parts) => utf8.encode(parts.join('|'));

/** The announcement of this device's box key (`boxPub`, 32 bytes). `identity`: the Identity. */
export async function makeBoxAnnouncement(identity, boxPub) {
  const k = toB64u(boxPub);
  const g = toB64u(await identity.sign(text('knot/box-key', toB64u(identity.pub), k)));
  return { k, g };
}

/** The box public key that `item` names for the device `pub` (text), or null if it is not an
 *  announcement signed by that device. */
export async function readBoxAnnouncement(pub, item) {
  try {
    const k = fromB64u(item.k);
    if (k.length !== 32) return null;
    const signed = text('knot/box-key', pub, item.k);
    return (await verifySignature(fromB64u(pub), fromB64u(item.g), signed)) ? k : null;
  } catch { return null; }
}

/** The grant of the new working secret `secret` (number `n`) from this device to the device
 *  `to` (public key as text), whose box key is `toBoxPub`. */
export async function makeGrant(identity, { to, toBoxPub, secret, n }) {
  const from = toB64u(identity.pub);
  const sealed = await sealBox(toBoxPub, secret, text('knot/w-grant', to, from, n));
  const box = toB64u(sealed);
  const sig = toB64u(await identity.sign(text('knot/w-grant-sig', to, from, n, box)));
  return { n, box, sig };
}

/** Read the grant `item` that device `from` (text) made for device `to` (text): { secret, n }
 *  or null (not signed by `from`, not for `to`, damaged, or not a secret). `boxKey`: the
 *  `newBoxKey` result of `to`. */
export async function readGrant({ to, from, item, boxKey }) {
  try {
    if (!Number.isInteger(item.n) || item.n < 1) return null;
    const signed = text('knot/w-grant-sig', to, from, item.n, item.box);
    if (!(await verifySignature(fromB64u(from), fromB64u(item.sig), signed))) return null;
    const aad = text('knot/w-grant', to, from, item.n);
    const secret = await openBox(boxKey.privateKey, fromB64u(item.box), aad);
    return secret.length === SECRET_BYTES ? { secret, n: item.n } : null;
  } catch { return null; }
}

const compareBytes = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
};

/** The channel that wins among `{ secret (bytes), n }` choices (null entries are skipped): the
 *  highest number, and at that number the lowest hash of the secret. Resolves to one of them,
 *  or null. */
export async function betterChannel(...choices) {
  let best = null;
  let bestHash = null;
  for (const choice of choices.filter(Boolean)) {
    const hash = await sha256(choice.secret);
    if (!best || choice.n > best.n || (choice.n === best.n && compareBytes(hash, bestHash) < 0)) {
      [best, bestHash] = [choice, hash];
    }
  }
  return best;
}
