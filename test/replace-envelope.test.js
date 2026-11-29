// The `replace` envelope and certificates of generation >= 1 at the envelope level: shape,
// who wrote it, what an app that does not know chains does with them, and how the log keeps them.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REPLACE, createEnvelope, replaceBody, statementOf, verifyEnvelope,
} from '../src/chat/envelope.js';
import { MessageLog } from '../src/chat/log.js';
import { verifyChain } from '../src/crypto/chain.js';
import { verifyCert } from '../src/crypto/delegation.js';
import { toB64u } from '../src/util/bytes.js';
import { newIdentity } from './helpers.js';
import { Account, T0, clock, replace, text } from './chain-kit.js';

const room = 'room-1';

async function world() {
  const ada = await Account.make();
  const d1 = await newIdentity();
  const s1 = await ada.statement({ keep: [d1], ms: T0 + 1000 });
  await ada.certify(d1, 'd1', { gen: 1 });
  const chain = (await verifyChain(ada.root.pub, ada.statements)).chain;
  const chainOf = (root) => (root === toB64u(ada.root.pub) ? chain : null);
  return { ada, d1, s1, chainOf };
}

test('a replace body holds exactly one statement, and only a well-formed one', async () => {
  const { s1 } = await world();
  const body = replaceBody(s1.bytes);
  assert.deepEqual(Object.keys(body), ['s']);
  assert.equal(statementOf(body).n, 1);
  const bads = [null, 'x', {}, { s: 5 }, { s: 'AAAA' }, { s: body.s.slice(1) },
    { s: `${body.s}AAAA` }, { s: body.s, extra: 1 }, { s: `${body.s}*` }];
  for (const bad of bads) {
    assert.equal(statementOf(bad), null, JSON.stringify(bad).slice(0, 40));
  }
});

test('a device of generation 1 is read only under a chain that holds its statement', async () => {
  const { ada, d1, s1, chainOf } = await world();
  const msg = await text(d1, 2000, 'hello', room);
  assert.equal(msg.cert.g.k, 1);
  assert.equal(msg.id.endsWith(ada.id), true, 'the id names the account, not the device');
  assert.equal(await verifyEnvelope(msg, room), false, 'no chain: speaks for nobody');
  assert.equal(await verifyEnvelope(msg, room, { chainOf }), true);
  assert.equal(await verifyEnvelope(msg, room, { chainOf: () => null }), false);
  const [h, k] = [msg.cert.g.h, msg.cert.g.k];
  const named = (g) => ({ ...msg, cert: { ...msg.cert, g } });
  const other = h.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
  const check = (g) => verifyEnvelope(named(g), room, { chainOf });
  assert.equal(await check({ k, h: other }), false, 'another statement');
  assert.equal(await check({ k: 2, h }), false, 'a statement not there');
  const { g, ...plain } = msg.cert;
  void g;
  assert.equal(await verifyEnvelope({ ...msg, cert: plain }, room, { chainOf }), false,
    'without g it is read as generation 0');
  const rep = await replace(d1, 1500, s1, room);
  assert.equal(rep.kind, REPLACE);
  assert.equal(await verifyEnvelope(rep, room, { chainOf }), true);
});

test('an app that knows only generation 0 refuses a certificate of the chain', async () => {
  const { d1 } = await world();
  assert.equal(await verifyCert(d1.cert), null);
});

test('the log keeps replace envelopes forever and does not show them', async () => {
  const { d1, s1 } = await world();
  const log = new MessageLog(3);
  const rep = await replace(d1, 100, s1, room);
  log.add(rep);
  for (let i = 0; i < 6; i++) {
    log.add(await createEnvelope(d1, clock(200 + i), room, 'text', `m${i}`, 'Ada'));
  }
  log.trim();
  assert.equal(log.has(rep.id), true);
  assert.equal(log.timeline().some((e) => e.kind === REPLACE), false);
  assert.equal(log.size, 3, 'the cap holds, and the statement is not what leaves');
  assert.equal(log.list().filter((e) => e.kind === 'text').length, 2);
});

test('history sync offers replace envelopes older than the other side\'s window', async () => {
  const { d1, s1 } = await world();
  const log = new MessageLog(100);
  const rep = await replace(d1, 100, s1, room);
  log.add(rep);
  const recent = [];
  for (let i = 0; i < 3; i++) {
    const env = await createEnvelope(d1, clock(5000 + i), room, 'text', `m${i}`, 'Ada');
    log.add(env);
    recent.push(env.id);
  }
  const missing = log.missingFor(recent.slice(-2), true).map((e) => e.id);
  assert.deepEqual(missing, [rep.id], 'older text stays out of the window, the statement does not');
});
