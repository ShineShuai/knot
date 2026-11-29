// Rooms and the account chain: a statement (a `replace` envelope) retires the devices it does not
// keep from its stamp on, whatever order the envelopes arrive in; what a retired device wrote
// earlier stays; what waits for a statement is parked and asked for; forks and the end of an
// account are visible; and a room keeps all of it across a restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { statementOf } from '../src/chat/envelope.js';
import { makeStatement } from '../src/crypto/chain.js';
import { identityFromSeed } from '../src/crypto/identity.js';
import { deriveRoomKeys, newRoomSecret } from '../src/crypto/room-keys.js';
import { randomBytes } from '../src/util/bytes.js';
import { MemoryKV } from '../src/store/kv.js';
import { dropLines } from '../src/ui/diagnostics.js';
import { newIdentity } from './helpers.js';
import { until } from './fakes.js';
import { link, makeRoom, stopRooms } from './room-kit.js';
import {
  Account, T0, replace, shuffled, text, unlink,
} from './chain-kit.js';

test.afterEach(stopRooms);

const roomIdOf = async (secret) => (await deriveRoomKeys(secret)).id;
/** A room that is fed envelopes directly (no link): what arrives is judged as if it came in. */
const receiver = (opts = {}) => makeRoom({ name: 'Bob', ...opts });
const feed = async (room, envs, together = false) => {
  if (together) await Promise.all(envs.map((e) => room.receiveAdmin(e)));
  else for (const e of envs) await room.receiveAdmin(e);
};
const has = (room, env) => !!room.log.get(env.id);
/** The same message stamp as `inject` in other tests: `from` sends `env` over its link. */
const inject = (from, env) => [...from.peers.values()][0].link.peer.emit(
  'chat', JSON.stringify({ t: 'msg', e: env }));

/** Ada's account in two statements. Statement 1 (stamp 1000) keeps `kept` (a device of generation
 *  0: the root key certified it) and `d1`; statement 2 (3000) keeps `d2` only. The root key, `old`
 *  and `kept` wrote before; `d1` and `d2` carry certificates of the chain. */
async function tale() {
  const secret = newRoomSecret();
  const roomId = await roomIdOf(secret);
  const ada = await Account.make();
  const [d1, d2] = [await newIdentity(), await newIdentity()];
  const [old, kept] = [await ada.legacy('old'), await ada.legacy('kept')];
  const s1 = await ada.statement({ keep: [kept, d1], ms: T0 + 1000 });
  await ada.certify(d1, 'd1', { gen: 1 });
  const s2 = await ada.statement({ keep: [d2], ms: T0 + 3000 });
  await ada.certify(d2, 'd2', { gen: 2 });
  // One account: devices that write in the same millisecond would mint one id, so every
  // envelope gets a millisecond of its own (the story is told in steps of hundreds).
  let tick = 0;
  const t = (who, k, body) => text(who, k + tick++, body, roomId);
  const e = {
    r1: await replace(d1, 1200 + tick++, s1, roomId),
    r2: await replace(d2, 3100 + tick++, s2, roomId),
    rootBefore: await t(ada.root, 500, 'root, before statement 1'),
    rootAfter: await t(ada.root, 1500, 'root, after statement 1'),
    oldBefore: await t(old, 500, 'old, before'),
    oldAfter: await t(old, 1500, 'old, not kept by statement 1'),
    keptAt1500: await t(kept, 1500, 'kept, kept by statement 1'),
    keptAt3500: await t(kept, 3500, 'kept, not kept by statement 2'),
    d1At1500: await t(d1, 1500, 'd1, kept by statement 1'),
    d1At2000: await t(d1, 2000, 'd1, before statement 2'),
    d1At3500: await t(d1, 3500, 'd1, not kept by statement 2'),
    d2At3500: await t(d2, 3500, 'd2, kept by statement 2'),
    // `kept` was retired at 3000: its unlink of d2 at 3600 counts for nothing
    d2At3700: await t(d2, 3700, 'd2, after a void unlink'),
    voidUnlink: await unlink(kept, 3600 + tick++, d2, roomId),
  };
  const counts = ['rootBefore', 'oldBefore', 'keptAt1500', 'd1At1500', 'd1At2000', 'd2At3500',
    'd2At3700', 'r1', 'r2'];
  const refused = ['rootAfter', 'oldAfter', 'keptAt3500', 'd1At3500', 'voidUnlink'];
  return { secret, roomId, ada, s1, s2, d1, d2, old, kept, e, counts, refused };
}

const settled = (room, { e, counts, refused }) => () => counts.every((k) => has(room, e[k]))
  && refused.every((k) => !has(room, e[k])) && room.parkedCount === 0;

test('a statement retires what it does not keep from its stamp on', async () => {
  const w = await tale();
  const room = await receiver({ secret: w.secret });
  await feed(room, [w.e.r1, ...Object.values(w.e).filter((x) => x !== w.e.r1 && x !== w.e.r2)]);
  await feed(room, [w.e.r2]);
  await until(settled(room, w));
  assert.equal(room.generationOf(w.ada.id), 2);
  // refused as they came: the root key and `old`; the rest was purged when statement 2 came
  assert.equal(room.dropped['retired key'].n, 2);
  assert.deepEqual(room.forks, []);
});

test('in any order of arrival, one by one or at once, the same envelopes count', async () => {
  const w = await tale();
  const all = Object.values(w.e);
  const orders = [all, [...all].reverse(), [w.e.r2, w.e.r1, ...all.slice(2)],
    ...Array.from({ length: 30 }, (_, i) => shuffled(all, i + 1))];
  for (const [i, order] of orders.entries()) {
    const room = await receiver({ secret: w.secret });
    if (i % 2) { // in groups at once: what is checked meanwhile meets what arrives meanwhile
      for (let at = 0; at < order.length; at += 4) await feed(room, order.slice(at, at + 4), true);
    } else await feed(room, order);
    await until(settled(room, w));
    assert.equal(room.generationOf(w.ada.id), 2, `order ${i}`);
    room.stop();
  }
});

/** Bob and Eve linked, as far as both are concerned; Eve will hold the chain. */
async function pair(w, extra = {}) {
  const bob = await receiver({ secret: w.secret, extra });
  const eve = await makeRoom({ secret: w.secret, name: 'Eve' });
  await link(bob, eve);
  await until(() => [bob, eve].every((r) => r.peerList.some((p) => p.state === 'p2p')));
  return { bob, eve };
}

test('what waits for a statement is parked, asked for, and counts once it arrives', async () => {
  const w = await tale();
  const { bob, eve } = await pair(w);
  await feed(eve, [w.e.r1, w.e.r2]); // Eve has the chain, Bob has not
  // d2 needs both statements: whichever way they reach Bob (the question, a history sync), the
  // end is the same
  inject(eve, w.e.d2At3500);
  await until(() => has(bob, w.e.d2At3500));
  await until(() => bob.generationOf(w.ada.id) === 2 && bob.parkedCount === 0);
  inject(eve, w.e.d1At3500); // d1 was not kept by statement 2
  await until(() => bob.dropped['retired key']);
  assert.equal(has(bob, w.e.d1At3500), false);
});

test('a lost question or answer is asked again; a held message does not wait', async () => {
  const w = await tale();
  const { bob, eve } = await pair(w, { chainAskMs: 50 });
  bob.start(); // the timers of a room run once it is started
  inject(eve, w.e.d2At3500); // Eve has nothing yet: the first question has no answer
  await until(() => bob.parkedCount === 1);
  await feed(eve, [w.e.r1, w.e.r2]);
  await until(() => has(bob, w.e.d2At3500) && bob.parkedCount === 0);
  assert.equal(bob.generationOf(w.ada.id), 2);
});

test('a question names an account and how many statements the asker has', async () => {
  const w = await tale();
  const { bob, eve } = await pair(w);
  await feed(eve, [w.e.r1, w.e.r2]);
  const toEve = [...bob.peers.values()][0].link;
  const heard = []; // what Eve sends Bob, in order (a link keeps the order of its frames)
  const emit = toEve.emit.bind(toEve);
  toEve.emit = (name, ...rest) => {
    if (name === 'chat' && JSON.parse(rest[0]).t === 'chain') heard.push(JSON.parse(rest[0]).es);
    return emit(name, ...rest);
  };
  const root = Buffer.from(w.ada.root.pub).toString('base64url');
  const ask = (frame) => toEve.sendChat(JSON.stringify({ t: 'chain?', ...frame }));
  const malformed = [{ r: 'x', n: 0 }, { r: root, n: -1 }, { r: root, n: 1.5 }, { r: root }];
  for (const bad of malformed) ask(bad);
  ask({ r: root, n: 1 }); // "I have statement 1": only statement 2 is sent
  await until(() => heard.length >= 1);
  assert.equal(heard[0].length, 1, 'nothing came back for the malformed questions');
  assert.equal(statementOf(heard[0][0].body).n, 2);
  // Bob could not place statement 2 and asked for the rest: it all ends in one chain
  await until(() => bob.generationOf(w.ada.id) === 2 && bob.parkedCount === 0);
});

test('statements that arrive at once, twice and out of order, make one chain', async () => {
  const w = await tale();
  for (let i = 0; i < 12; i++) {
    const room = await receiver({ secret: w.secret });
    const { r1, r2 } = w.e;
    await Promise.all([r2, r1, r1, r2].map((e) => room.receiveAdmin(e)));
    await until(() => room.generationOf(w.ada.id) === 2 && room.parkedCount === 0);
    assert.deepEqual(room.forks, [], 'a statement is not a fork of itself');
    room.stop();
  }
});

test('a linking device brings its statements; once retired, its link is closed', async () => {
  const w = await tale();
  const bob = await receiver({ secret: w.secret });
  const dev = await makeRoom({ secret: w.secret, identity: w.d1, name: 'Ada' });
  await feed(dev, [w.e.r1]);
  await link(bob, dev);
  await until(() => bob.peerList.some((p) => p.member === w.ada.id));
  await until(() => bob.generationOf(w.ada.id) === 1); // and the statements it lacks are asked for
  await feed(bob, [w.e.r1, w.e.r2]); // statement 2 does not keep d1
  await until(() => bob.peers.size === 0);
});

test('a device whose statements nobody has is not taken for the account', async () => {
  const w = await tale();
  const bob = await receiver({ secret: w.secret });
  const dev = await makeRoom({ secret: w.secret, identity: w.d1, name: 'Ada' });
  await link(bob, dev); // the device holds its certificate but not one statement
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(bob.peerList.some((p) => p.member === w.ada.id), false);
  assert.equal(bob.generationOf(w.ada.id), 0);
});

test('a fork: the first seen is followed, both are kept, a restart remembers', async () => {
  const secret = newRoomSecret();
  const roomId = await roomIdOf(secret);
  const ada = await Account.make();
  const [dA, dB, identity] = [await newIdentity(), await newIdentity(), await newIdentity()];
  const kv = new MemoryKV();
  const sA = await ada.statement({ keep: [dA], ms: T0 + 1000 });
  const sB = await ada.statement({ after: 0, push: false, keep: [dB], ms: T0 + 900 });
  await ada.certify(dA, 'A', { gen: 1 });
  await ada.certify(dB, 'B', { via: sB });
  const e = {
    rA: await replace(dA, 2000, sA, roomId), rB: await replace(dB, 1000, sB, roomId), // B is older
    mA: await text(dA, 2500, 'from the branch followed', roomId),
    mB: await text(dB, 2501, 'from the other branch', roomId),
  };
  let room = await receiver({ secret, kv, identity });
  const forks = [];
  room.on('fork', (f) => forks.push(f));
  await feed(room, [e.rA, e.rB, e.mA, e.mB]);
  await until(() => has(room, e.mA));
  assert.equal(has(room, e.rA) && has(room, e.rB), true, 'both statements are kept');
  assert.deepEqual(room.forks, [{ member: ada.id, n: 1 }]);
  assert.deepEqual(forks, [{ member: ada.id, n: 1 }]);
  assert.equal(has(room, e.mB), false);
  assert.equal(room.dropped['conflicting replacement'].n, 1);
  assert.match(dropLines(room).join('\n'), /conflicting replacement 1 of account/);
  room.stop();
  // B loads first (older stamp): what was written down decides
  room = await receiver({ secret, kv, identity });
  assert.deepEqual(room.forks, [{ member: ada.id, n: 1 }]);
  assert.equal(await room.receiveAdmin(e.mB), false);
  const later = await text(dB, 2600, 'again from the other branch', roomId);
  await feed(room, [later, await text(dA, 2601, 'again from the branch followed', roomId)]);
  await until(() => room.log.list().some((x) => x.body === 'again from the branch followed'));
  assert.equal(has(room, later), false);
  assert.equal(room.dropped['conflicting replacement'].n, 2, 'the one fed again, and the new one');
});

test('after an end statement no device of the account writes, and nothing follows it', async () => {
  const secret = newRoomSecret();
  const roomId = await roomIdOf(secret);
  const ada = await Account.make();
  const d1 = await newIdentity();
  const s1 = await ada.statement({ keep: [d1], ms: T0 + 1000 });
  await ada.certify(d1, 'd1', { gen: 1 });
  const end = await ada.statement({ end: true, ms: T0 + 3000 });
  const rival = await identityFromSeed(randomBytes(32));
  const onTop = await makeStatement(rival, {
    r: ada.root.pub, n: 3, prev: end.hash, t: rival.pub, ms: T0 + 3500, keep: [],
  });
  const e = {
    r1: await replace(d1, 1100, s1, roomId), end: await replace(d1, 3100, end, roomId),
    before: await text(d1, 2500, 'before the end', roomId),
    after: await text(d1, 3500, 'after the end', roomId),
    onTop: await replace(d1, 3600, { bytes: onTop.bytes }, roomId),
  };
  const room = await receiver({ secret });
  await feed(room, [e.r1, e.before, e.after, e.end]);
  await until(() => room.accountEnded(ada.id) && !has(room, e.after));
  assert.equal(has(room, e.before), true);
  await feed(room, [e.onTop]);
  assert.equal(has(room, e.onTop), false);
  assert.equal(room.generationOf(ada.id), 2);
  assert.equal(room.dropped['invalid or forged'].n >= 1, true);
});

test('a room stores only a few statements of one account a day', async () => {
  const secret = newRoomSecret();
  const roomId = await roomIdOf(secret);
  const ada = await Account.make();
  const d = await newIdentity();
  const statements = [];
  for (let i = 0; i < 3; i++) {
    statements.push(await ada.statement({ keep: [d], ms: T0 + 1000 * (i + 1) }));
  }
  await ada.certify(d, 'd', { gen: 1 });
  const room = await receiver({ secret, extra: { statementsPerDay: 2 } });
  for (const [i, st] of statements.entries()) {
    await room.receiveAdmin(await replace(d, 1100 + 1000 * i, st, roomId));
  }
  assert.equal(room.generationOf(ada.id), 2);
  assert.equal(room.dropped['too many replacements'].n, 1);
});

test('statements that come faster than a peer may have them checked wait', async () => {
  const secret = newRoomSecret();
  const roomId = await roomIdOf(secret);
  const ada = await Account.make();
  const d = await newIdentity();
  const sts = [];
  for (let i = 0; i < 5; i++) sts.push(await ada.statement({ keep: [d], ms: T0 + 1000 * (i + 1) }));
  await ada.certify(d, 'd', { gen: 1 });
  const extra = { chainChecksPerMinute: 600, chainChecksBurst: 2 };
  const room = await receiver({ secret, extra });
  const envs = [];
  for (const [i, st] of sts.entries()) envs.push(await replace(d, 1100 + 1000 * i, st, roomId));
  await feed(room, envs);
  await until(() => room.generationOf(ada.id) === 5 && room.parkedCount === 0);
  assert.equal(envs.every((env) => has(room, env)), true);
});

test('publishing a statement; a device it retires stops writing', async () => {
  const secret = newRoomSecret();
  const ada = await Account.make();
  const d1 = await newIdentity();
  const s1 = await ada.statement({ keep: [d1], ms: T0 + 1000 });
  await ada.certify(d1, 'd1', { gen: 1 });
  const s2 = await ada.statement({ keep: [d1], ms: T0 + 2000 });
  const s3 = await ada.statement({ keep: [], ms: T0 + 3000 });
  const room = await makeRoom({ secret, identity: d1, name: 'Ada' });
  const retired = [];
  room.on('retired', () => retired.push(true));
  await room.publishReplace(s1.bytes);
  await room.publishReplace(s2.bytes);
  assert.equal(room.generationOf(ada.id), 2);
  assert.equal(room.log.list().filter((x) => x.kind === 'replace').length, 2);
  await assert.rejects(room.publishReplace(s1.bytes), /does not follow/);
  await assert.rejects(room.publishReplace(new Uint8Array(40)), /not a statement/);
  const eve = await Account.make();
  const foreign = (await eve.statement({ ms: T0 })).bytes;
  await assert.rejects(room.publishReplace(foreign), /not a statement of this account/);
  await room.sendText('still here');
  assert.deepEqual(retired, []);
  await room.publishReplace(s3.bytes);
  assert.deepEqual(retired, [true]);
  await assert.rejects(room.sendText('after being replaced'), /retired/);
});

test('what a restart keeps: the statements, and so which devices are retired', async () => {
  const w = await tale();
  const [kv, identity] = [new MemoryKV(), await newIdentity()];
  let room = await receiver({ secret: w.secret, kv, identity });
  await feed(room, [w.e.r1, w.e.r2, w.e.d1At2000]);
  await until(() => has(room, w.e.d1At2000));
  room.stop();
  room = await receiver({ secret: w.secret, kv, identity });
  assert.equal(room.generationOf(w.ada.id), 2);
  await feed(room, [w.e.d1At3500, w.e.rootAfter, w.e.d2At3500]);
  await until(() => has(room, w.e.d2At3500));
  assert.equal(has(room, w.e.d1At3500) || has(room, w.e.rootAfter), false);
  assert.equal(room.parkedCount, 0);
});

test('in an owned room a member\'s statements count, a stranger\'s wait for the list', async () => {
  const w = await tale();
  const room = await receiver({ secret: w.secret, owner: w.ada.id });
  const eve = await Account.make();
  const [de, se] = [await newIdentity(), await eve.statement({ keep: [], ms: T0 + 1000 })];
  await eve.certify(de, 'e', { gen: 1 });
  await feed(room, [w.e.r1, await replace(de, 1100, se, w.roomId)]);
  assert.equal(room.generationOf(w.ada.id), 1);
  assert.equal(room.generationOf(eve.id), 0);
  assert.equal(room.waitingSenders.some((s) => s.id === eve.id), true);
});
