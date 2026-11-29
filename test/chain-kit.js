// Accounts with a chain of statements, and the devices and envelopes that go with them, for the
// tests of the chain and of its use in rooms. Stamps are `T0 + k` (a clock stopped k ms after T0).
import { createEnvelope, replaceBody, unlinkBody } from '../src/chat/envelope.js';
import {
  keepHash, makeCertG, makeStatement, rootHash,
} from '../src/crypto/chain.js';
import { makeCert } from '../src/crypto/delegation.js';
import { identityFromSeed } from '../src/crypto/identity.js';
import { randomBytes, toB64u } from '../src/util/bytes.js';
import { HLC } from '../src/util/hlc.js';
import { newIdentity } from './helpers.js';

export const T0 = Date.now() - 600_000;
export const clock = (k) => new HLC(() => T0 + k, 0);

const compare = (a, b) => {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

export class Account {
  /** keys[i] speaks for the account from statement i on (keys[0] is the root key). */
  keys = []; statements = []; hashes = [];

  static async make() {
    const account = new Account();
    account.keys.push(await newIdentity());
    return account;
  }

  get root() { return this.keys[0]; }
  get id() { return this.root.id; }

  /** Statement number `after + 1`, signed by the key of statement `after`, keeping `keep` (devices:
   *  Identities). Resolves to { n, bytes, hash, key, ms }; `push` (default) makes it the next link
   *  of this account's chain, else it is a rival of it (a fork). */
  async statement(opts = {}) {
    const { keep = [], ms, end = false, after = this.statements.length, push = true } = opts;
    const key = end ? null : await identityFromSeed(randomBytes(32));
    const prev = after === 0 ? await rootHash(this.root.pub) : this.hashes[after - 1];
    const hashes = await Promise.all(keep.map((d) => keepHash(d.pub)));
    const at = ms ?? T0 + 1000 * (after + 1);
    const made = await makeStatement(this.keys[after], {
      r: this.root.pub, n: after + 1, prev, t: key?.pub, ms: at,
      keep: hashes.sort(compare),
    });
    const out = { n: after + 1, bytes: made.bytes, hash: made.hash, key, ms: at };
    if (push) {
      this.keys[after + 1] = key;
      this.statements[after] = made.bytes;
      this.hashes[after] = made.hash;
    }
    return out;
  }

  /** Make `device` (an Identity) a device of this account, with a certificate of generation `gen`
   *  (signed by the key of statement `gen`), or of the rival statement `via` (a fork). */
  async certify(device, name, { gen = this.statements.length, via = null } = {}) {
    const [signer, h] = via ? [via.key, via.hash] : [this.keys[gen], this.hashes[gen - 1]];
    const cert = await makeCertG(signer, {
      r: this.root.pub, d: device.pub, name, k: via ? via.n : gen, h, ms: T0,
    });
    return Object.assign(device, { member: this.id, cert });
  }

  /** A new device with such a certificate. */
  async device(name, opts) { return this.certify(await newIdentity(), name, opts); }

  /** A device of generation 0: the root key certified it (as before accounts had a chain). */
  async legacy(name, device = null) {
    const own = device ?? await newIdentity();
    const cert = await makeCert(this.root, own.pub, name, T0);
    return Object.assign(own, { member: this.id, cert });
  }
}

/** Envelopes of the story, written k ms after T0. */
export const text = (who, k, body, roomId) => createEnvelope(
  who, clock(k), roomId, 'text', body, 'Ada');
export const replace = (who, k, statement, roomId) => createEnvelope(
  who, clock(k), roomId, 'replace', replaceBody(statement.bytes), 'Ada');
export const unlink = (who, k, target, roomId) => createEnvelope(
  who, clock(k), roomId, 'unlink', unlinkBody(toB64u(target.pub)), 'Ada');

/** A shuffle that is the same on every run (so a failing order can be run again). */
export function shuffled(list, seed) {
  const out = [...list];
  let x = seed;
  for (let i = out.length - 1; i > 0; i--) {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    const j = x % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
