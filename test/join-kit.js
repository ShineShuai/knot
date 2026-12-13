// Helpers for the tests that run a protected account over a fake broker: devices that start,
// restart (what main.js does before the model), protect, join and are stopped afterwards.
import { AppModel } from '../src/app.js';
import { JoinRequest } from '../src/chat/join.js';
import { DEFAULTS } from '../src/config.js';
import { applyDelegation } from '../src/crypto/delegation.js';
import { loadIdentity } from '../src/crypto/identity.js';
import { parseProof } from '../src/crypto/join.js';
import { commitProtect } from '../src/crypto/protect.js';
import { newRoomSecret } from '../src/crypto/room-keys.js';
import { MemoryKV } from '../src/store/kv.js';
import { PROTOCOL } from '../src/version.js';
import { toB64u } from '../src/util/bytes.js';
import { FakeLink, until } from './fakes.js';

export const PASS = 'correct horse';
export const NEW_PASS = 'another passphrase';
const models = [];
/** Stop every device that was started (call from `test.afterEach`). */
export const stopAll = () => models.splice(0).forEach((m) => m.stop());
export const stop = (...ms) => ms.forEach((m) => m.stop());

export async function open(identity, kv, name, broker, extra = {}) {
  // `linkFactory` in `extra`: for a device that cannot link
  const { linkFactory = () => new FakeLink(), ...more } = extra;
  const settings = {
    ...DEFAULTS, name, brokersEnabled: true, brokers: ['wss://fake'], ...more,
    gatherTimeoutMs: 10, presenceIntervalMs: 60, connectTimeoutMs: 2000, messagesPerSecond: 1000,
  };
  const model = new AppModel({
    kv, identity, settings, iceServers: () => [], linkFactory,
    WS: broker.ws(),
  });
  await model.load();
  models.push(model);
  return model;
}

/** A device after a restart: what main.js does before the model. */
export async function restart(kv, name, broker, extra) {
  await commitProtect(kv);
  return open(await applyDelegation(await loadIdentity(kv), kv), kv, name, broker, extra);
}

/** Ada's only device protects the account (it has one room) and restarts. */
export async function protectedAda(broker) {
  const kv = new MemoryKV();
  const first = await open(await loadIdentity(kv), kv, 'Ada', broker);
  const club = await first.addRoom(newRoomSecret(), 'Club');
  const done = await first.protectAccount({ passphrase: PASS, level: PROTOCOL });
  stop(first);
  return { ...done, kv, club, ada: await restart(kv, 'Ada', broker) };
}

/** A device with nothing joins with the pair and proof; it is returned after its restart.
 *  `sheet`: { code, proof } (proof as the lines of the sheet); `pass`: its passphrase. */
export async function joined(broker, sheet, alias = 'Phone', { pass = PASS, ...extra } = {}) {
  const kv = new MemoryKV();
  const fresh = await open(await loadIdentity(kv), kv, 'Ada', broker);
  await fresh.joinAccount({
    code: sheet.code, passphrase: pass, proof: parseProof(sheet.proof.join('\n')), alias,
  });
  stop(fresh);
  return restart(kv, 'Ada', broker, extra);
}

export const pub = (model) => toB64u(model.identity.pub);

/** Ada's protected device, a Phone and a Tablet that joined; all know each other, have
 *  announced their box keys and report their protocol level. */
export async function trio(broker) {
  const sheet = await protectedAda(broker);
  const phone = await joined(broker, sheet, 'Phone');
  const tablet = await joined(broker, sheet, 'Tablet');
  await until(() => phone.joinStatus === 'granted' && tablet.joinStatus === 'granted');
  const { ada } = sheet;
  await until(() => [ada, phone, tablet].every((m) => m.deviceRows().length === 3));
  await until(() => ada.replaceGate({ level: PROTOCOL }).ok);
  return { ...sheet, phone, tablet };
}

/** The texts of a room, as the people in it see them. */
export const textsOf = (room) => room.log.list()
  .filter((e) => e.kind === 'text').map((e) => e.body);

/** `guest` (a model) asks the owner of `home` for a place through the lobby, the owner says yes;
 *  resolves to the guest's room. */
export async function joinByLink(broker, home, guest, name) {
  const { lobbySecret, ownerId } = await home.joinLinkParts();
  const ask = new JoinRequest({
    identity: guest.identity, lobbySecret, ownerId, name, greeting: 'hi',
    settings: guest.settings, WS: broker.ws(),
  });
  const approved = new Promise((resolve) => ask.on('approved', resolve));
  await ask.start();
  await until(() => home.joinRequests.some((q) => q.name === name), 8000);
  await home.approveJoin(home.joinRequests.find((q) => q.name === name).id);
  const grant = await approved;
  ask.stop();
  return guest.completeJoin(grant);
}
