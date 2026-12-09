// The meeting of a new device and the devices of its account (design 5.2, the network half).
// The pair makes a rendezvous secret; every device of the account keeps it, and so does the new
// device after Join. All of them listen on the broker channel it names. Nothing here knows about
// brokers or rooms: the messages are bytes, checked as pure functions (modelled on lobby.js).
//
//   new device -> everyone   hello   { pub, box, ts, sig, cert, chain }: its certificate and the
//                                    statements it holds, signed with its device key
//   one device -> new device answer  { to, pub, cert, box, sig }: sealed to the one-time key in
//                                    the hello, signed with the answering device's key; inside:
//                                    the working secret and the chain as the device knows it
//
// The pair is the authority: the new device's certificate is signed by the account key, which
// only someone holding the pair could make. A stranger who learned the channel can neither get
// the working secret (no valid certificate) nor feed the new device a false one (no certificate
// of the account, so the signature does not check out).
import {
  concat, equalBytes, fromB64u, fromUtf8, toB64u, utf8,
} from '../util/bytes.js';
import { certGShape, retiredBy, verifyCertG, verifyChain } from './chain.js';
import { openBox, sealBox } from './box.js';
import { verifyCert } from './delegation.js';
import { peerIdOf, verifySignature } from './identity.js';
import { deriveRoomKeys } from './room-keys.js';

export const HELLO_MAX_AGE_MS = 10 * 60 * 1000;
/** Statements one message carries (the handshake of a room takes the same). */
export const MAX_STATEMENTS = 100;
const STATEMENT_TEXT_MAX = 600;
const B64U = /^[A-Za-z0-9_-]+$/;
const text = (...parts) => utf8.encode(parts.join('|'));

/** Topic id and sealing key of the channel that the rendezvous secret (32 bytes) names. */
export const rendezvousKeys = (secret) => deriveRoomKeys(
  concat(utf8.encode('knot/rendezvous-channel|'), secret),
);

/** Statements as text (a message carries them so). */
export const statementTexts = (statements) => statements.map((s) => toB64u(s));

/** Statements from text as bytes, or null if there are too many or any is not base64url. */
export function statementBytes(list) {
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_STATEMENTS) return null;
  try {
    return list.map((s) => {
      const ok = typeof s === 'string' && s.length <= STATEMENT_TEXT_MAX && B64U.test(s);
      if (!ok) throw new Error('not a statement');
      return fromB64u(s);
    });
  } catch { return null; }
}

/** Do two verified chains of one account agree where both have statements (neither forks)? */
export function sameBranch(a, b) {
  if (!equalBytes(a.r, b.r)) return false;
  const common = Math.min(a.hashes.length, b.hashes.length);
  for (let i = 0; i < common; i++) if (!equalBytes(a.hashes[i], b.hashes[i])) return false;
  return true;
}

// ---- hello --------------------------------------------------------------------------------

/** The new device calls. `identity`: its Identity, with `cert` of generation >= 1 and `chain`
 *  (statements, bytes); `boxPub`: the public half of a one-time key (crypto/box.js). */
export async function makeHello(identity, { channelId, boxPub, now = Date.now() }) {
  const body = { t: 'hello', pub: toB64u(identity.pub), box: toB64u(boxPub), ts: now };
  const sig = await identity.sign(text('knot/rv-hello', channelId, body.box, body.ts));
  return utf8.encode(JSON.stringify({
    ...body, sig: toB64u(sig), cert: identity.cert, chain: statementTexts(identity.chain),
  }));
}

/** A hello as bytes -> { id, pub, boxPub, ts, cert, chain, member }, or null if it is not one:
 *  malformed, old, not signed by the key its certificate names, or a certificate or chain that
 *  does not check out. `chain` is the verified chain it carried (not necessarily the latest). */
export async function readHello(bytes, { channelId, now = Date.now(), cache = null }) {
  try {
    const m = JSON.parse(fromUtf8(bytes));
    if (m.t !== 'hello' || !Number.isFinite(m.ts) || Math.abs(now - m.ts) > HELLO_MAX_AGE_MS) {
      return null;
    }
    if (!certGShape(m.cert) || m.cert.d !== m.pub) return null;
    const [pub, boxPub, sig] = [fromB64u(m.pub), fromB64u(m.box), fromB64u(m.sig)];
    if (pub.length !== 32 || boxPub.length !== 32) return null;
    if (!(await verifySignature(pub, sig, text('knot/rv-hello', channelId, m.box, m.ts)))) {
      return null;
    }
    const statements = statementBytes(m.chain);
    if (!statements) return null;
    const checked = await verifyChain(fromB64u(m.cert.r), statements, { cache });
    if (!checked.ok) return null;
    const read = await verifyCertG(m.cert, checked.chain);
    if (!read) return null;
    return {
      id: await peerIdOf(pub), pub, boxPub, ts: m.ts, cert: m.cert, chain: checked.chain,
      member: read.member,
    };
  } catch { return null; }
}

// ---- the answering device decides ---------------------------------------------------------

/** What a device of the account does with a verified hello. `own`: { cert, pub, chain } of the
 *  answering device, `chain` being the verified chain it knows. Resolves to
 *  { kind: 'grant' | 'stale', chain } (`chain`: the later of the two) or null: do not answer.
 *   - the two chains must be of one branch (a fork is for the rooms to sort out, not for us);
 *   - the answering device itself must not be retired under the later chain;
 *   - a new device that the later chain retires gets 'stale' (a later statement replaced the
 *     sheet it typed; a device it keeps cannot exist, since a statement keeps only devices that
 *     existed before it): it learns that, and gets no secret. */
export async function decide(hello, own) {
  const [theirs, mine] = [hello.chain, own.chain];
  if (!sameBranch(theirs, mine)) return null;
  const latest = mine.hashes.length >= theirs.hashes.length ? mine : theirs;
  if (await retiredBy(own.pub, own.cert?.g?.k ?? 0, latest)) return null;
  const gone = await retiredBy(hello.pub, hello.cert.g.k, latest);
  return { kind: gone ? 'stale' : 'grant', chain: latest };
}

// ---- answer -------------------------------------------------------------------------------

/** The answer to `hello` (as readHello gave it). `secret`: the working secret (16 bytes), or
 *  null for 'stale'. `chain`: the chain to tell (verified, as `decide` gave it). `identity`: the
 *  answering device, with its `cert`. */
export async function makeAnswer(identity, { channelId, hello, secret, n = 0, chain }) {
  const plain = utf8.encode(JSON.stringify({
    secret: secret ? toB64u(secret) : null, n,
    chain: statementTexts(chain.statements.map((s) => s.bytes)),
  }));
  const sealed = await sealBox(hello.boxPub, plain, text('knot/rv-answer', channelId, hello.id));
  const box = toB64u(sealed);
  const sig = await identity.sign(text('knot/rv-answer-sig', channelId, hello.id, box));
  return utf8.encode(JSON.stringify({
    t: 'answer', to: hello.id, pub: toB64u(identity.pub), cert: identity.cert, box,
    sig: toB64u(sig),
  }));
}

/** The new device reads an answer. `own`: { cert, pub, chain } (its certificate, key and the
 *  verified chain it holds); `boxKey`: the one-time key of its hello. Resolves to
 *  { t: 'grant', secret, n, statements } or { t: 'stale', statements } (`statements`: bytes of the
 *  chain the answering device knows, which extends ours), or null if it is not an answer for us
 *  from a device of our account: wrong receiver, bad signature, a certificate that is not the
 *  account's or is retired, a chain that does not extend ours. */
export async function readAnswer(bytes, { channelId, selfId, boxKey, own, cache = null }) {
  try {
    const m = JSON.parse(fromUtf8(bytes));
    if (m.t !== 'answer' || m.to !== selfId || typeof m.box !== 'string' || !m.cert) return null;
    const [pub, sig] = [fromB64u(m.pub), fromB64u(m.sig)];
    if (pub.length !== 32 || m.cert.d !== m.pub) return null;
    if (!(await verifySignature(pub, sig, text('knot/rv-answer-sig', channelId, selfId, m.box)))) {
      return null;
    }
    const aad = text('knot/rv-answer', channelId, selfId);
    const plain = JSON.parse(fromUtf8(await openBox(boxKey.privateKey, fromB64u(m.box), aad)));
    const statements = statementBytes(plain.chain);
    if (!statements) return null;
    const checked = await verifyChain(own.chain.r, statements, { cache });
    if (!checked.ok) return null;
    const latest = checked.chain;
    const longEnough = latest.hashes.length >= own.chain.hashes.length;
    if (!longEnough || !sameBranch(latest, own.chain)) return null;
    if (!(await speaksForAccount(m.cert, pub, latest, own.chain.r))) return null;
    if (await retiredBy(own.pub, own.cert.g.k, latest)) return { t: 'stale', statements };
    const secret = typeof plain.secret === 'string' ? fromB64u(plain.secret) : null;
    const n = Number.isSafeInteger(plain.n) && plain.n >= 0 ? plain.n : 0;
    return secret?.length === 16 ? { t: 'grant', secret, n, statements } : null;
  } catch { return null; }
}

/** Is `cert` (of generation 0 or later) a device certificate of the account `root` under
 *  `chain`, for key `pub`, and not retired by it? */
async function speaksForAccount(cert, pub, chain, root) {
  const account = await peerIdOf(root);
  if (cert.g === undefined) {
    if ((await verifyCert(cert)) !== account || cert.r !== toB64u(root)) return false;
    return !(await retiredBy(pub, 0, chain));
  }
  const read = await verifyCertG(cert, chain);
  return !!read && read.member === account && !read.retired;
}
