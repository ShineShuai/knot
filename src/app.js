// UI-agnostic application model: owns the identity, settings and the set of rooms.
// Events: 'rooms' (list changed), 'devices' (linked devices or aliases changed), 'settings'
// (keys: another device of ours changed them), 'unlinked' (this device left or was withdrawn:
// it must restart to be a device of its own).
import { Emitter } from './util/emitter.js';
import { PROTOCOL } from './version.js';
import { DeviceSeen, levelGate } from './chat/device-seen.js';
import { ChainCache, MAX_KEEP, REPLACE_LEVEL, verifyChain } from './crypto/chain.js';
import { JOIN_MARKER, checkJoin, commitJoin, prepareJoin } from './crypto/join.js';
import { MARKER, commitProtect, prepareProtect, proofText } from './crypto/protect.js';
import { newBoxKey } from './crypto/box.js';
import {
  betterChannel, makeBoxAnnouncement, makeGrant, readBoxAnnouncement, readGrant,
} from './crypto/channel-grant.js';
import { makeAccountSheet, prepareEnd } from './crypto/move.js';
import { prepareReplace, replacePolicy } from './crypto/replace.js';
import { makeSafetyCode } from './crypto/safety-code.js';
import { statementBytes } from './crypto/rendezvous.js';
import { equalBytes, fromB64u, toB64u } from './util/bytes.js';
import { saveSettings } from './config.js';
import { lastBackup } from './store/reminder.js';
import {
  RecoveryError, certifyDevice, makeRecoveryCode, readRecoveryCode,
} from './crypto/identity-recovery.js';
import { makeLinkGrant, makeLinkRequest, readLinkGrant, readLinkRequest } from './chat/devices.js';
import {
  CHAIN, CHANNEL, CHANNELS_MAX, DeviceSync, RENDEZVOUS, SHARED, boxKeyKey, deviceKey, grantKey,
  joinedKey, prefKey, readKey, roomKey, suggestAlias, uniqueAlias,
} from './chat/device-sync.js';
import { RendezvousDesk, RendezvousSeek } from './chat/rendezvous.js';
import { ALIAS_MAX, isAlias } from './chat/envelope.js';
import { deriveRoomKeys, newRoomSecret } from './crypto/room-keys.js';
import { decodeRecoveryCode } from './chat/recovery.js';
import { verifyHandshake } from './net/handshake.js';
import { Room } from './chat/room.js';
import { MemoryKV } from './store/kv.js';
import { MessageStore } from './chat/message-store.js';

/** The device key of a connection to one of our devices, or null. */
const keyOf = (entry) => (entry?.pub ? toB64u(entry.pub) : null);

/** "Room 1", "Room 2", ...: the first one not taken, so two rooms never get the same name. */
export function nextRoomName(labels, base) {
  const used = new Set(labels);
  for (let n = 1; ; n++) if (!used.has(`${base} ${n}`)) return `${base} ${n}`;
}

const B64U = /^[A-Za-z0-9_-]+$/;

/** Key epochs received from another device: only well-formed ones, for known-length room ids. */
function cleanEpochs(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, e] of Object.entries(raw).slice(0, 200)) {
    if (id.length === 16 && B64U.test(id) && e && Number.isSafeInteger(e.n) && e.n >= 1
      && e.n <= 1e6 && typeof e.s === 'string' && e.s.length === 22 && B64U.test(e.s)) {
      out[id] = { n: e.n, s: e.s };
    }
  }
  return out;
}

export class AppModel extends Emitter {
  rooms = new Map(); // room id -> Room
  /** device key -> { name, q, ms, seen }: devices of ours that joined with a recovery code */
  #restored = new Map();
  #removed = new Set(); // ids of rooms left in this tab (so saving does not bring them back)
  #saving = Promise.resolve();
  #paired = false; // do we have other devices to keep in step? (linked, or linked to)
  #deviceRoom = null; // where our devices meet when they share no room (see #syncChannel)
  #deviceSecret = '';
  #channelState = null; // { s, n }: a working secret from a rotation (n >= 1); none: `c:devices`
  #boxKey = null; // where sealed grants to this device go (see crypto/channel-grant.js)
  #rotating = false;
  #rotationWaiting = []; // names of the devices that a pending rotation waits for
  #move = null; // after a reset in a Move: { oldMember, newMember, proof, step }
  #ended = false; // an `end` statement closed this device's account
  #forgotten = false; // forgetLinking ran: this page is on its way out
  #times = null; // DeviceSeen: when our devices were online and synced
  #seenTimer = null;
  #seenSave = null;
  #ticks = 0;
  #desks = []; // answer the calls of new devices (a device of a protected account): the current
  //              rendezvous channel, and the ones of earlier sheets (they only say "replaced")
  #deskKey = '';
  #seek = null; // calls for a device that answers (a device that joined and has nothing yet)
  #joinState = null; // 'granted' | 'replaced' once a device answered us
  #joined = new Map(); // device key -> { name, ms, seen }: joined with the safety code
  #chainCache = new ChainCache();
  /** Rooms that could not be opened at start: [{ label, message }] (the others open as usual). */
  loadErrors = [];

  /** `WS`, `linkFactory`, `callEnv`: injectable network and media pieces (tests); the
   *  defaults are the browser's. */
  constructor({ kv, identity, settings, iceServers, WS, linkFactory, callEnv, brokerHealth }) {
    super();
    Object.assign(this, { kv, identity, settings, WS, linkFactory, callEnv, brokerHealth });
    this.iceServers = iceServers;
    // what a join request or answer carries to show a certificate of a later generation is ours
    identity.statements = () => this.#knownStatements();
    this.sync = new DeviceSync({ kv, settings, deviceId: identity.id });
    this.#times = new DeviceSeen(toB64u(identity.pub));
    this.sync.on('change', (keys, local) => {
      if (local) return;
      this.#applyOwnAlias();
      this.emit('settings', keys);
      if (keys.some((k) => k.startsWith('d:'))) this.emit('devices');
    });
  }

  /** `progress(text)`: what is being opened now (for a page that is slow to start). */
  async load({ progress = () => {} } = {}) {
    this.#restored = new Map(Object.entries((await this.kv.get('restored')) ?? {}));
    this.#joined = new Map(Object.entries((await this.kv.get('joined')) ?? {}));
    await this.sync.load();
    this.#move = (await this.kv.get('move')) ?? null;
    this.#channelState = (await this.kv.get('channel')) ?? null;
    this.#boxKey = (await this.kv.get('boxkey')) ?? null;
    if (this.identity.awaiting && this.#channelNow()) await this.#clearAwaiting();
    await this.#loadSeen();
    await this.#refreshPaired();
    if (this.#paired) await this.#nameOriginal();
    await this.#sharePrevious();
    this.#applyOwnAlias();
    const saved = (await this.kv.get('rooms')) ?? [];
    for (const [i, entry] of saved.entries()) {
      progress(`${i + 1} of ${saved.length} (${entry.label ?? ''})`);
      await this.#openSafely(entry.secret, entry.label, entry.owner ?? null);
    }
    progress('the rest');
    await this.#finishGrant(); // a link that a reload interrupted
    // what our other devices changed while this one was closed, then what only this one has
    await this.#applyRoomItems(this.sync.items, {});
    await this.#shareRooms();
    await this.#shareAccountItems();
    await this.#announceBoxKey();
    await this.#applyGrants(); // a rotation that reached us while this device was closed
    await this.#syncChannel();
    await this.#syncRendezvous();
    await this.#maybeRotate();
    await this.#refreshEnded();
    if (this.rooms.size) await this.#persist(); // writes back what an older version dropped
    this.#seenTimer ??= setInterval(() => this.#tickSeen(), 60_000);
    this.#seenTimer.unref?.();
    this.emit('rooms');
  }

  /** Create a brand-new room. We become its owner: nobody gets in without our approval. */
  async createRoom(label) {
    return this.addRoom(newRoomSecret(), label, this.identity.member);
  }

  // ---- settings and aliases shared by all our devices (see chat/device-sync.js) --------------

  /** Change settings. Shared ones reach our other devices (the newest change wins everywhere);
   *  the others (the browser's notification permission) stay on this device. */
  async updateSettings(patch) {
    const shared = Object.fromEntries(Object.entries(patch).filter(([k]) => SHARED.includes(k)));
    const changed = await this.sync.set(shared);
    const local = Object.fromEntries(Object.entries(patch).filter(([k]) => !SHARED.includes(k)));
    if (Object.keys(local).length) {
      Object.assign(this.settings, local);
      await saveSettings(this.kv, this.settings);
    }
    this.#broadcastSync(changed);
    this.#brokersChanged(Object.keys(changed));
  }

  /** The brokers or their switch changed: running rooms must follow, not wait for a reload. */
  #brokersChanged(keys) {
    if (!keys.some((k) => k === 'brokers' || k === 'brokersEnabled')) return;
    for (const room of this.#allRooms()) room.refreshBrokers().catch(() => {});
    this.#desks.forEach((desk) => desk.stop()); // the rendezvous channels too: begin again
    this.#seek?.stop();
    [this.#desks, this.#deskKey, this.#seek] = [[], '', null];
    this.#syncRendezvous().catch((err) => console.error('rendezvous', err));
  }

  /** The page came back from the background, or the network did: reconnect now, compare
   *  histories. */
  wake() { for (const room of this.#allRooms()) room.wake(); }

  /** Our public key, and the original device's: the keys of the device list. */
  get #ownPub() { return toB64u(this.identity.pub); }

  get #rootPub() { return this.identity.cert?.r ?? this.#ownPub; }

  /** Every device of this identity: { pub, alias, main, self }; alias '' = the original device's
   *  default. */
  deviceRows() {
    const aliases = this.sync.aliases;
    const [root, own] = [this.#rootPub, this.#ownPub];
    const [online, now] = [this.#onlinePubs(), Date.now()];
    // a protected account has no original device: its root key is gone from every device (a
    // device linked before Protect knows once the proof reaches it)
    const rows = this.isProtected || this.#knownStatements().length ? []
      : [{ pub: root, alias: aliases.get(root) ?? '', original: true, self: root === own }];
    for (const pub of new Set([...aliases.keys(), own, ...this.#restored.keys()])) {
      if (pub === root) continue;
      const known = this.#restored.get(pub)?.name; // a restored device may be seen before its alias
      rows.push({
        pub, alias: aliases.get(pub) ?? known ?? this.identity.cert?.n ?? '', original: false,
        self: pub === own, restored: pub === own ? !!this.identity.cert?.up : !!known,
      });
    }
    for (const row of rows) { // when it was online, and what it runs
      const seen = this.#times.get(row.pub);
      row.online = row.self || online.has(row.pub);
      row.seen = row.online ? now : (seen?.ms ?? null);
      row.reported = !row.online && !!seen && !seen.direct;
      row.synced = this.#times.syncedAt(row.pub);
      row.pv = row.self ? PROTOCOL : (seen?.pv ?? null);
    }
    return rows;
  }

  /** May this account be protected or replaced yet? Every device in `keep` (their keys; none:
   *  all) must run protocol level `REPLACE_LEVEL` (`level`, for tests), else older apps drop what
   *  the new chain says. { ok, behind: [key], unknown: [key] } (see levelGate). */
  replaceGate({ keep = null, level = REPLACE_LEVEL } = {}) {
    return levelGate(this.deviceRows().filter((row) => !keep || keep.includes(row.pub)), level);
  }

  /** Is this device a device of a protected account (its certificate is of the chain)? */
  get isProtected() { return this.identity.cert?.g !== undefined; }

  /** The proof of this account: the statements of its chain, as text (empty: not protected). */
  get accountProof() { return proofText(this.#knownStatements()); }

  /** How many times the safety code was replaced (the statements after the first). */
  get replacementsMade() { return Math.max(0, this.#knownStatements().length - 1); }

  /** Protect the account (design 5.1) on its original device: make a safety code, sign statement
   *  1 with the device's own key, give the device a key of its own and erase the root key. The
   *  device must be restarted afterwards (`reload`: the rooms publish the statement then).
   *  `passphrase`: the person's own (at least 8 characters) or null for none. `keep`: the keys
   *  of the linked devices that stay valid (default all). Every device kept must report protocol
   *  level REPLACE_LEVEL (`level`, for tests). Resolves to { code, proof, member, reload }; the
   *  code is shown once and kept nowhere. */
  async protectAccount({ passphrase, keep = null, level = REPLACE_LEVEL } = {}) {
    if (this.identity.cert) throw new Error('Only the original device can protect the account');
    const others = this.deviceRows().filter((r) => !r.self).map((r) => r.pub);
    const kept = keep ?? others;
    if (!kept.every((pub) => others.includes(pub))) throw new Error('Not a device of this account');
    const gate = this.replaceGate({ keep: [...kept, this.#ownPub], level });
    if (!gate.ok) throw Object.assign(new Error('Some devices must be updated first'), { gate });
    const alias = (this.sync.alias(this.#ownPub) || suggestAlias() || 'device').slice(0, ALIAS_MAX);
    // above every stamp the root key wrote here: from it on, the root key counts for nothing
    const ms = Math.max(Date.now(), ...[...this.rooms.values()].map((r) => r.hlc.ms)) + 1;
    const code = await makeSafetyCode();
    const made = await prepareProtect(this.identity, {
      code, passphrase, keep: kept.map((pub) => fromB64u(pub)), alias, ms,
    });
    await this.kv.put(MARKER, made.marker);
    await commitProtect(this.kv);
    if (kept.length) await this.kv.put('rotate', { to: kept }); // done by the restarted device
    this.identity.erase();
    const proof = proofText([made.statement]);
    return { code: code.text, proof, member: made.member, reload: true };
  }

  /** Join an account on this device (design 5.2). The typing check first: `previewJoin` says
   *  which account and generation the pair and the proof name, for the screen to confirm. */
  previewJoin({ code, passphrase, proof }) { return checkJoin({ code, passphrase, proof }); }

  /** May this device join an account? Only one that has nothing of its own: no certificate,
   *  no rooms and no linked devices (a device with data makes a new identity by the Move
   *  wizard, which resets it first). */
  get canJoin() { return !this.identity.cert && this.rooms.size === 0 && !this.#paired; }

  /** Check my sheet: do `code` and `passphrase` (null: none) make the account key of the latest
   *  generation of this account's chain? Resolves to { member, generation } or throws what
   *  `previewJoin` throws (a JoinError or SafetyCodeError, for `joinErr_<code>`). Nothing is
   *  stored; this device needs the chain (a device of a protected account has it). */
  checkSheet({ code, passphrase }) {
    return checkJoin({ code, passphrase, proof: this.#knownStatements() });
  }

  /** Join the account that `code` (the safety code as text), `passphrase` (null: none) and
   *  `proof` (its statements, bytes) name: this device gets a key of its own certified for that
   *  account, and restarts as one of its devices (`reload`). Only a device that `canJoin`. */
  async joinAccount({ code, passphrase, proof, alias, first = false }) {
    if (!this.canJoin) throw new Error('This device has an account of its own already');
    const name = (alias || suggestAlias() || 'device').slice(0, ALIAS_MAX);
    const made = await prepareJoin({ code, passphrase, proof, alias: name, first });
    await this.kv.put(JOIN_MARKER, made.marker);
    await commitJoin(this.kv);
    this.identity.erase();
    return { member: made.member, generation: made.generation, reload: true };
  }

  /** Replace the safety code (design 5.4) from any device of a protected account. `code` and
   *  `passphrase` (null: none): the current pair, typed once; `newPassphrase`: the passphrase of
   *  the new code (null: none); `keep`: keys of the other devices that stay valid (this device
   *  always does); the rest are retired by the new statement and told to start over. Every
   *  device kept must report protocol level REPLACE_LEVEL (`level`, for tests). Nothing is
   *  asked for beyond that: the policy of D20 is said by the screen (`replacePolicy`). Resolves
   *  to { code, proof, member, generation }; the code is shown once and kept nowhere. The
   *  statement and the new rendezvous secret are stored in one write (`h:chain`, `h:rv`), so
   *  the other devices get both, and new devices meet on the new channel from now on. */
  async replaceAccount({
    code, passphrase, newPassphrase, keep = [], level = REPLACE_LEVEL,
  }) {
    const chain = this.identity.cert && !this.awaitingGrant ? await this.#accountChain() : null;
    if (!chain) throw new Error('Only a device of a protected account can replace the code');
    const others = this.deviceRows().filter((r) => !r.self && !r.original).map((r) => r.pub);
    if (!keep.every((pub) => others.includes(pub))) {
      throw new Error('Not a device of this account');
    }
    const kept = [...new Set([...keep, this.#ownPub])];
    if (kept.length > MAX_KEEP) throw new Error(`At most ${MAX_KEEP} devices can stay valid`);
    const gate = this.replaceGate({ keep: kept, level });
    if (!gate.ok) throw Object.assign(new Error('Some devices must be updated first'), { gate });
    const policy = replacePolicy(this.replacementsMade);
    if (policy.blocked) throw Object.assign(new Error('Move to a new account'), { code: 'move' });
    if (policy.needsBackup && !(await this.backupFresh())) {
      throw Object.assign(new Error('Save a backup file first'), { code: 'backup' });
    }
    // above every stamp seen so far: what retired devices wrote before it still counts
    const ms = Math.max(
      Date.now(), chain.statements.at(-1).ms + 1, ...[...this.rooms.values()].map((r) => r.hlc.ms),
    ) + 1;
    const fresh = await makeSafetyCode();
    const made = await prepareReplace({
      chain, current: { code, passphrase }, next: { code: fresh, passphrase: newPassphrase },
      keep: kept.map((pub) => fromB64u(pub)), ms,
    });
    const statements = [...this.#knownStatements(), made.statement];
    const gone = others.filter((pub) => !kept.includes(pub));
    const channels = [made.rv, ...this.#rendezvousSecrets()].slice(0, CHANNELS_MAX);
    const patch = { [CHAIN]: proofText(statements), [RENDEZVOUS]: channels.map((s) => toB64u(s)) };
    for (const pub of gone) {
      Object.assign(patch, { [deviceKey(pub)]: null }, this.#tombstones(pub));
    }
    // one write: the proof and the channel go together
    this.#broadcastSync(await this.sync.set(patch));
    await new Promise((resolve) => setTimeout(resolve, 200)); // the retired hear it first
    for (const pub of gone) {
      this.#deviceRoom?.dropDevice(pub);
      await this.#forgetDevice(pub);
    }
    for (const room of this.rooms.values()) await room.publishChain(statements).catch(() => {});
    if (this.#deviceRoom) await this.#publishProof(this.#deviceRoom);
    await this.#syncChannel();
    await this.#syncRendezvous();
    this.emit('chain');
    await this.#queueRotation(kept.filter((pub) => pub !== this.#ownPub));
    return {
      code: fresh.text, proof: proofText(statements), member: made.member,
      generation: made.generation,
    };
  }

  // ---- Move to a new account (design 5.7) ------------------------------------------------------

  /** Was a backup file saved in the last day (what the 4th replacement on needs)? */
  async backupFresh(now = Date.now()) { return now - (await lastBackup(this.kv)) < 24 * 3600_000; }

  /** Did an `end` statement close this device's account? Then it cannot write any more. */
  get accountEnded() { return this.#ended; }

  async #refreshEnded() {
    const ended = !!(await this.#accountChain())?.ended;
    if (ended !== this.#ended) this.#ended = ended;
  }

  /** Where this device is in a Move after its reset (null: not in one): { oldMember, newMember,
   *  proof (texts, may be empty), step: 'join' | 'restore' }. */
  get moveState() { return this.#move; }

  /** Step 2 of a Move: the new account, made here from a new safety code and `newPassphrase`
   *  (null: none) and not stored: { code, proof (texts), member }. The person writes it down. */
  async makeMoveAccount({ newPassphrase }) {
    const fresh = await makeSafetyCode();
    const made = await makeAccountSheet({ code: fresh, passphrase: newPassphrase });
    return { code: fresh.text, proof: proofText(made.proof), member: made.member };
  }

  /** Steps 3 and 4: hand every room we own to the new account `to` (admit, then transfer), then
   *  close this one with an `end` statement signed by the current pair (`code`, `passphrase`).
   *  Afterwards this device cannot write. If a room cannot be handed over nothing is closed
   *  and the error says which (`moved`, `failed`): try again, or `force` to go on (a room not
   *  handed over can be taken back with its owner recovery code). Resolves to { moved }. */
  async moveAway({ code, passphrase, to, force = false }) {
    const chain = this.identity.cert && !this.awaitingGrant ? await this.#accountChain() : null;
    if (!chain || chain.ended) {
      throw new Error('Only a device of an open protected account can move');
    }
    await this.checkSheet({ code, passphrase }); // the pair first: nothing is done on a wrong one
    const [moved, failed] = [[], []];
    const name = this.settings.name || 'device';
    for (const room of this.rooms.values()) {
      if (!room.isOwner) continue;
      try {
        await room.admitMember(to, name);
        await room.transferOwnership(to);
        moved.push(room.label);
      } catch (err) {
        console.error('hand over', err);
        failed.push(room.label);
      }
    }
    if (failed.length && !force) {
      throw Object.assign(new Error('Some rooms could not be handed over'), { moved, failed });
    }
    const ms = Math.max(
      Date.now(), chain.statements.at(-1).ms + 1, ...[...this.rooms.values()].map((r) => r.hlc.ms),
    ) + 1; // above the handover just made: those envelopes must still count
    const made = await prepareEnd({ chain, current: { code, passphrase }, ms });
    const statements = [...this.#knownStatements(), made.statement];
    for (const room of this.rooms.values()) await room.publishChain(statements).catch(() => {});
    this.#broadcastSync(await this.sync.set({ [CHAIN]: proofText(statements) }));
    if (this.#deviceRoom) await this.#publishProof(this.#deviceRoom);
    await this.#syncRendezvous();
    await this.#refreshEnded();
    this.emit('chain');
    return { moved };
  }

  /** Step 5: delete everything on this device and keep only a note of where the Move stands
   *  (`move`: { oldMember, newMember?, proof? }). The page reloads after it. */
  async resetDevice(move = null) {
    this.stop();
    await this.kv.clear();
    await new Promise((resolve) => setTimeout(resolve, 300)); // a write that was on its way
    await this.kv.clear();
    if (move) await this.kv.put('move', { proof: [], newMember: null, ...move, step: 'join' });
  }

  /** The new account was joined on this device: now the backup comes back. */
  async moveToRestore() {
    if (!this.#move) return;
    this.#move = { ...this.#move, step: 'restore' };
    await this.kv.put('move', this.#move);
    this.emit('move');
  }

  /** The Move is over (or given up): forget where it stood. */
  async finishMove() {
    await this.kv.delete('move');
    this.#move = null;
    this.emit('move');
  }

  // ---- the working secret: rotation with sealed grants (design D10) ----------------------------

  /** Which working secret this device uses now: { s, n } (`n`: how many times it was changed;
   *  0 is the shared item `c:devices`), or null if it has none. */
  #channelNow() {
    if (this.#channelState?.n >= 1) return this.#channelState;
    const item = this.sync.value(CHANNEL);
    return item ? { s: item, n: 0 } : null;
  }

  async #saveChannel(state) {
    this.#channelState = state;
    await this.kv.put('channel', state);
  }

  /** The id of the working channel's room (devices on one working secret share it), and how
   *  often the secret was changed: for tests and the diagnostics. Never the secret. */
  get channelId() { return this.#deviceRoom?.id ?? null; }

  get channelNumber() { return this.#channelNow()?.n ?? null; }

  /** Tell the other devices where to send a grant: this device's box key, signed by its key. */
  async #announceBoxKey() {
    if (!this.#paired) return;
    if (!this.#boxKey) {
      this.#boxKey = await newBoxKey();
      await this.kv.put('boxkey', this.#boxKey);
    }
    const key = boxKeyKey(this.#ownPub);
    if (this.sync.value(key)?.k === toB64u(this.#boxKey.pub)) return;
    const item = await makeBoxAnnouncement(this.identity, this.#boxKey.pub);
    this.#broadcastSync(await this.sync.set({ [key]: item }, { lenient: true }));
  }

  /** A rotation (ours or another device's) may have made a grant for this device: take the
   *  best secret there is (the highest number, at one number the lower hash). Only grants
   *  signed by a device of ours that is still ours count. Resolves to whether we moved. */
  async #applyGrants() {
    if (!this.#boxKey || !this.#paired) return false;
    const to = this.#ownPub;
    const found = [];
    for (const key of this.sync.keys(`w:${to}:`)) {
      const from = key.slice(-43);
      if (typeof this.sync.value(deviceKey(from)) !== 'string') continue; // not ours, or removed
      const item = this.sync.value(key);
      const grant = item && await readGrant({ to, from, item, boxKey: this.#boxKey });
      if (grant) found.push(grant);
    }
    const now = this.#channelNow();
    const current = now && { secret: fromB64u(now.s), n: now.n };
    const best = await betterChannel(current, ...found);
    if (!best || best === current) {
      await this.#dropUsedGrants();
      return false;
    }
    await this.#saveChannel({ s: toB64u(best.secret), n: best.n });
    await this.#syncChannel();
    this.emit('channel');
    await this.#dropUsedGrants();
    return true;
  }

  /** The box key and the grants that concern a device that is gone, as the writes that drop them
   *  (`null`: an item cannot be deleted, its value can be). Only what is still there. */
  #tombstones(pub) {
    const patch = {};
    const box = boxKeyKey(pub);
    if (this.sync.value(box)) patch[box] = null;
    for (const key of this.sync.keys('w:')) {
      const [to, from] = [key.slice(2, 45), key.slice(46)];
      if ((to === pub || from === pub) && this.sync.value(key)) patch[key] = null;
    }
    return patch;
  }

  /** Grants for this device of a number below the one in use are used up: nobody else can open
   *  them, and a higher number always wins. Written as nulls, once they are behind us. */
  async #dropUsedGrants() {
    const now = this.#channelNow();
    if (!now) return;
    const patch = {};
    for (const key of this.sync.keys(`w:${this.#ownPub}:`)) {
      if (this.sync.value(key)?.n < now.n) patch[key] = null;
    }
    if (Object.keys(patch).length) this.#broadcastSync(await this.sync.set(patch));
  }

  /** Change the working secret for `to` (keys of devices that stay) once each of them has
   *  announced a box key: written down first, so a restart finds it and goes on. */
  async #queueRotation(to) {
    if (!to.length) return;
    await this.kv.put('rotate', { to });
    await this.#maybeRotate();
  }

  async #maybeRotate() {
    if (this.#rotating || !this.#paired) return;
    const job = await this.kv.get('rotate');
    if (!job) return;
    this.#rotating = true;
    try {
      const ours = new Map(this.deviceRows().filter((r) => !r.self).map((r) => [r.pub, r]));
      const to = job.to.filter((pub) => ours.has(pub)); // devices removed since are not asked
      if (!to.length) {
        await this.kv.delete('rotate');
        return;
      }
      const boxes = {};
      const waiting = [];
      for (const pub of to) {
        const item = this.sync.value(boxKeyKey(pub));
        const boxPub = item ? await readBoxAnnouncement(pub, item) : null;
        if (boxPub) boxes[pub] = boxPub;
        else waiting.push(ours.get(pub).alias || pub.slice(0, 6));
      }
      if (waiting.length) { // a device that cannot receive one would be left behind: wait
        this.#tellRotation(waiting);
        return;
      }
      await this.#rotateTo(boxes);
      await this.kv.delete('rotate');
      this.#tellRotation([]);
    } finally {
      this.#rotating = false;
    }
  }

  /** Names of the devices that a rotation that was asked for waits for (they have not announced
   *  a box key: not opened since the update). Empty when nothing waits. */
  get rotationWaiting() { return this.#rotationWaiting; }

  #tellRotation(waiting) {
    if (waiting.join('\n') === this.#rotationWaiting.join('\n')) return;
    this.#rotationWaiting = waiting;
    this.emit('rotation', { waiting });
  }

  async #rotateTo(boxes) {
    const n = (this.#channelNow()?.n ?? 0) + 1;
    const secret = newRoomSecret();
    await this.#saveChannel({ s: toB64u(secret), n }); // ours first: a restart goes on from here
    const items = {};
    for (const [pub, toBoxPub] of Object.entries(boxes)) {
      items[grantKey(pub, this.#ownPub)] = await makeGrant(this.identity, {
        to: pub, toBoxPub, secret, n,
      });
    }
    this.#broadcastSync(await this.sync.set(items)); // over the links there are now
    await new Promise((resolve) => setTimeout(resolve, 200)); // the frames are out before we move
    await this.#syncChannel();
    this.emit('channel');
    await this.#dropUsedGrants(); // the grants that were for us before are behind us now
  }

  // ---- new devices of a protected account: the rendezvous channel (design 5.2) ---------------

  /** Did this device join an account and not get the working secret yet? It has nothing to
   *  show until a device of the account answers (`joinStatus`). */
  get awaitingGrant() { return !!this.identity.awaiting && !this.#channelNow(); }

  /** Where a device that joined stands: null (not waiting), 'connecting' | 'waiting' | 'offline'
   *  (calling, or no broker to call on), 'granted' (a device answered: the working secret came
   *  and the rooms follow), 'replaced' (a later statement replaced the sheet it typed: it
   *  cannot join, `leaveLink` and try again with the new sheet). Event 'join' on a change. */
  get joinStatus() {
    if (this.#joinState) return this.#joinState;
    return this.awaitingGrant ? (this.#seek?.status ?? 'connecting') : null;
  }

  /** The statements of our account that we know (bytes): our own, or the proof our devices
   *  share when that is longer and goes on from ours. */
  #knownStatements() {
    const own = this.identity.chain ?? [];
    const shared = statementBytes(this.sync.value(CHAIN)) ?? [];
    const goesOn = shared.length > own.length && own.every((st, i) => equalBytes(st, shared[i]));
    return goesOn ? shared : own;
  }

  /** The chain of our account as it checks out (see verifyChain), or null if we know none. */
  async #accountChain() {
    const statements = this.#knownStatements();
    if (!statements.length || !this.identity.cert) return null;
    const checked = await verifyChain(
      fromB64u(this.identity.cert.r), statements, { cache: this.#chainCache },
    );
    return checked.ok ? checked.chain : null;
  }

  /** The rendezvous secret (32 bytes): the one Protect or Join kept, or the shared one. */
  #rendezvousSecret() { return this.#rendezvousSecrets()[0] ?? null; }

  /** The rendezvous secrets: the current one first, then those of earlier sheets (a Replace
   *  keeps the last few). The shared item first: a Replace on any device makes a new one. */
  #rendezvousSecrets() {
    const shared = this.sync.value(RENDEZVOUS);
    if (shared) return [shared].flat().map((text) => fromB64u(text));
    return this.identity.rendezvous ? [this.identity.rendezvous] : [];
  }

  /** A device of a protected account shares the proof and the rendezvous secret, so that every
   *  device of the account (also one linked before Protect) can answer a new device. */
  async #shareAccountItems() {
    if (!this.#paired || !this.identity.chain?.length) return;
    const patch = { [CHAIN]: this.identity.chain.map((st) => toB64u(st)) };
    const shared = statementBytes(this.sync.value(CHAIN))?.length ?? 0;
    const newer = !this.sync.value(RENDEZVOUS) || this.identity.chain.length > shared;
    if (this.identity.rendezvous && newer) { // ours is the newer, or none is shared
      patch[RENDEZVOUS] = toB64u(this.identity.rendezvous);
    }
    // a protected device has a key of its own: the others list it by its name from now on
    const own = deviceKey(this.#ownPub);
    if (!this.sync.has(own)) patch[own] = this.identity.cert.n.slice(0, ALIAS_MAX);
    this.#broadcastSync(await this.sync.set(patch, { lenient: true }));
  }

  /** Call on the rendezvous channel (a device that joined and waits) or listen on it (a device
   *  of the account): what this device is decides, and a new secret moves the channel. */
  async #syncRendezvous() {
    const secrets = this.identity.cert ? this.#rendezvousSecrets() : [];
    const secret = secrets[0] ?? null;
    const seeking = !!secret && this.awaitingGrant && !this.#joinState;
    if (!seeking && this.#seek) { this.#seek.stop(); this.#seek = null; }
    const key = this.awaitingGrant ? '' : secrets.map((s) => toB64u(s)).join('|');
    if (key !== this.#deskKey) {
      this.#desks.forEach((desk) => desk.stop());
      [this.#desks, this.#deskKey] = [[], key];
      const hooks = {
        chain: () => this.#accountChain(),
        refuses: (hello) => this.sync.value(deviceKey(toB64u(hello.pub))) === null, // removed
        secret: () => this.#workingSecret(),
        granted: (hello) => this.#granted(hello),
      };
      const desks = key ? secrets.map((one, i) => new RendezvousDesk({
        identity: this.identity, secret: one, settings: this.settings, WS: this.WS,
        health: this.brokerHealth ?? null, hooks, staleOnly: i > 0,
      })) : [];
      this.#desks = desks;
      for (const desk of desks) await desk.start();
    }
    if (seeking && !this.#seek) {
      const seek = new RendezvousSeek({
        identity: this.identity, secret, settings: this.settings, WS: this.WS,
        health: this.brokerHealth ?? null,
      });
      seek.on('status', () => this.emit('join', this.joinStatus));
      seek.on('answer', (answer) => {
        this.#takeAnswer(answer).catch((err) => console.error('rendezvous answer', err));
      });
      this.#seek = seek;
      await seek.start();
    }
  }

  /** The working secret of our devices; made now if the account has none yet (a protected
   *  device that never had another one). */
  async #workingSecret() {
    let now = this.#channelNow();
    if (!now) {
      now = { s: toB64u(newRoomSecret()), n: 0 };
      this.#broadcastSync(await this.sync.set({ [CHANNEL]: now.s }));
      await this.#syncChannel();
    }
    return { secret: fromB64u(now.s), n: now.n };
  }

  /** A new device was given the working secret by us: name it, tell our devices (they say "a
   *  device joined"), and share our rooms so that they reach it over the working channel. */
  async #granted(hello) {
    const pub = toB64u(hello.pub);
    const rows = this.deviceRows();
    const known = rows.find((r) => r.pub === pub); // it called again, or another device let it in
    const taken = rows.filter((r) => r !== known).map((r) => r.alias || 'original');
    const want = hello.cert.n.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, ALIAS_MAX);
    const alias = known?.alias || uniqueAlias(want || 'device', taken);
    this.#broadcastSync(await this.sync.set({ [deviceKey(pub)]: alias, [joinedKey(pub)]: alias }));
    await this.#shareRooms();
    await this.#noteJoined(pub, alias);
    this.emit('devices');
  }

  /** A device of the account answered the call. */
  async #takeAnswer(answer) {
    if (this.#joinState) return;
    if (answer.t === 'grant') {
      if (answer.n >= 1) { // the account's secret was changed since: it is not a shared item
        await this.#saveChannel({ s: toB64u(answer.secret), n: answer.n });
      } else {
        const item = { v: toB64u(answer.secret), ms: Date.now(), c: 0, by: 'grant' };
        await this.sync.merge({ [CHANNEL]: item });
      }
      await this.#clearAwaiting();
      await this.#syncChannel();
      await this.#shareAccountItems();
    }
    this.#joinState = answer.t === 'grant' ? 'granted' : 'replaced';
    await this.#syncRendezvous();
    this.emit('join', this.joinStatus);
    this.emit('devices');
  }

  async #clearAwaiting() {
    const record = await this.kv.get('delegate');
    if (record?.awaiting) {
      const next = { ...record };
      delete next.awaiting;
      await this.kv.put('delegate', next);
    }
    this.identity.awaiting = false;
  }

  // ---- "a device joined your account" (design D14) --------------------------------------------

  async #noteJoined(pub, name) {
    if (pub === this.#ownPub || this.#joined.has(pub)) return;
    this.#joined.set(pub, { name, ms: Date.now(), seen: false });
    await this.#saveJoined();
    this.emit('joined');
  }

  #saveJoined() { return this.kv.put('joined', Object.fromEntries(this.#joined)); }

  /** Devices that joined with the safety code and that nobody has acknowledged yet (and that
   *  are still ours): [{ pub, name, ms }]. */
  get joinedNotices() {
    const ours = this.sync.aliases;
    return [...this.#joined].filter(([pub, v]) => !v.seen && ours.has(pub))
      .map(([pub, v]) => ({ pub, name: this.sync.alias(pub) || v.name, ms: v.ms }));
  }

  /** "That was me": stop showing the notices. The devices stay in the device list. */
  async dismissJoined() {
    for (const [pub, v] of this.#joined) this.#joined.set(pub, { ...v, seen: true });
    await this.#saveJoined();
    this.emit('joined');
  }

  /** A device of ours joined (the item arrived from another of our devices): news, unless it
   *  joined before we did (then it is part of what we were given). */
  async #noteJoinedItems(accepted) {
    for (const [key, item] of Object.entries(accepted)) {
      if (!key.startsWith('j:') || item.ms <= (this.identity.cert?.ms ?? 0)) continue;
      await this.#noteJoined(key.slice(2), item.v);
    }
  }

  /** Give a device an alias of the person's choice (any of our devices may rename any). A taken
   *  alias gets a number. Resolves to the alias in effect. */
  async setDeviceAlias(pub, text) {
    const wanted = String(text ?? '').trim();
    const rows = this.deviceRows();
    const row = rows.find((r) => r.pub === pub);
    if (!row || !isAlias(wanted) || (!wanted && !row.original)) throw new Error('Not a valid alias');
    const taken = rows.filter((r) => r.pub !== pub).map((r) => r.alias || 'original');
    const alias = wanted && uniqueAlias(wanted, taken);
    this.#broadcastSync(await this.sync.set({ [deviceKey(pub)]: alias }));
    this.#applyOwnAlias();
    this.emit('devices');
    return alias;
  }

  /** The first time a device is linked, the original device gets a name too (suggested from what
   *  it is, and editable), so that no device is known by its role: "Ada @ Mac | Pixel". Also for
   *  an original device that linked devices before this existed. */
  async #nameOriginal() {
    const row = this.deviceRows().find((r) => r.original);
    if (!row || row.alias || this.isLinked) return;
    await this.setDeviceAlias(row.pub, suggestAlias() || 'device');
  }

  /** What other people see after our name: set only if it differs from the default (the
   *  certificate's name, or none for the original device). */
  #applyOwnAlias() {
    const item = this.sync.alias(this.#ownPub);
    const next = item && item !== (this.identity.cert?.n ?? '') ? item : undefined;
    if (next === this.identity.alias) return;
    this.identity.alias = next;
    for (const room of this.#allRooms()) room.announceAlias();
  }

  /** Original device that linked devices before they shared anything: share what is there. */
  async #sharePrevious() {
    if (this.isLinked) return;
    const linked = await this.linkedDevices();
    if (!linked.length) return;
    await this.sync.seed();
    for (const d of linked) {
      if (this.sync.alias(d.d) === undefined) await this.sync.set({ [deviceKey(d.d)]: d.n });
    }
  }

  /** Do we have other devices to keep in step? Alone, nothing about rooms is recorded. */
  get paired() { return this.#paired; }

  /** The room where our devices meet when they share no chat room, or null (tests, diagnostics). */
  get deviceChannel() { return this.#deviceRoom; }

  async #refreshPaired() {
    this.#paired = this.isLinked || this.deviceRows().length > 1
      || (await this.linkedDevices()).length > 0;
  }

  /** What the others need to add a room: its secret, label and owner. */
  #roomValue(room) {
    return {
      s: toB64u(room.secret), l: String(room.label || 'Room').slice(0, 40),
      o: room.roster?.founder ?? null,
    };
  }

  /** Record (and send on) that a room was added, renamed or left (`room` null: left). */
  async #shareRoom(id, room) {
    if (!this.#paired) return;
    const value = room ? this.#roomValue(room) : null;
    this.#broadcastSync(await this.sync.set({ [roomKey(id)]: value }, { lenient: true }));
  }

  /** Record every room and how far we read it (what has no record yet, or is newer). */
  async #shareRooms() {
    if (!this.#paired) return;
    const patch = {};
    for (const room of this.rooms.values()) {
      patch[roomKey(room.id)] = this.#roomValue(room);
      const { ms, c } = room.readStamp;
      if (ms || c) patch[readKey(room.id)] = { ms, c };
    }
    this.#broadcastSync(await this.sync.set(patch, { lenient: true }));
  }

  /** Apply room and read-mark items that came from another device (or were stored): open the
   *  rooms it added, drop the rooms it left, take its labels and read marks. A room this
   *  identity owns is never dropped from afar: losing it cannot be undone. */
  async #applyRoomItems(items, epochs) {
    let changed = false;
    for (const [key, item] of Object.entries(items)) {
      if (key.startsWith('k:')) {
        await this.rooms.get(key.slice(2))?.advanceRead(item.v);
        continue;
      }
      if (key.startsWith('p:')) { // our choices for a room, made on another device
        const room = this.rooms.get(key.slice(2));
        if (room) this.#applyPrefs(room);
        continue;
      }
      if (!key.startsWith('r:')) continue;
      const [id, room, value] = [key.slice(2), this.rooms.get(key.slice(2)), item.v];
      if (value === null) {
        if (room && !room.isOwner) { await this.#dropRoom(id); changed = true; }
      } else if (!room) {
        if ((await deriveRoomKeys(fromB64u(value.s))).id !== id) continue; // not that room's secret
        if (epochs[id]) await this.kv.put(`epoch:${id}`, epochs[id]);
        this.#removed.delete(id);
        if (await this.#openSafely(value.s, value.l, value.o)) changed = true;
      } else if (room.label !== value.l) {
        room.label = value.l;
        changed = true;
      }
    }
    if (changed) { await this.#persist(); this.emit('rooms'); }
  }

  /** The key epoch of each room in `items` that we hold (a new device needs it to join). */
  #epochsFor(items) {
    const out = {};
    for (const [key, item] of Object.entries(items)) {
      if (!key.startsWith('r:') || !item.v) continue;
      const epoch = this.rooms.get(key.slice(2))?.exportState().epoch;
      if (epoch) out[key.slice(2)] = epoch;
    }
    return out;
  }

  #frame(items) { return { t: 'sync', items, epochs: this.#epochsFor(items) }; }

  #broadcastSync(items) {
    if (!Object.keys(items).length) return;
    const frame = this.#frame(items);
    for (const room of this.#allRooms()) room.sendToSiblings(frame);
  }

  #withoutRooms(items) {
    return Object.fromEntries(Object.entries(items).filter(([k]) => !/^[rkp]:/.test(k)));
  }

  /** The chat rooms, and the channel where our devices meet. */
  #allRooms() {
    return this.#deviceRoom ? [...this.rooms.values(), this.#deviceRoom] : [...this.rooms.values()];
  }

  /** Exchange state with a device of ours that connects in this room. */
  #wire(room) {
    this.#refuseWithdrawn(room); // what was withdrawn before this start is refused again
    room.on('sibling', (entry) => {
      this.#sendSnapshot(room, entry);
      this.#noteRestored(entry).catch(() => {});
      this.#noteSeen(keyOf(entry), Date.now(), { direct: true });
      room.sendToSibling(entry, this.#seenFrame());
    });
    room.on('sync', (items, entry, epochs) => {
      this.#noteSynced(entry);
      this.#receiveSync(items, epochs).catch((err) => console.error('sync failed', err));
    });
    room.on('seen', (seen, entry) => this.#receiveSeen(seen, entry));
  }

  // ---- when our devices were online ---------------------------------------------------------
  // Kept here, not in the shared items: an item would rewrite the whole shared state and reach
  // every room's devices every few minutes. The times travel over direct links only.

  async #loadSeen() {
    this.#times.load(await this.kv.get('device-seen'));
  }

  #flushSeen() {
    clearTimeout(this.#seenSave);
    this.#seenSave = null;
    return this.kv.put('device-seen', this.#times.toJSON());
  }

  #saveSoon() {
    if (this.#seenSave) return;
    this.#seenSave = setTimeout(() => this.#flushSeen().catch(() => {}), 20_000);
    this.#seenSave.unref?.();
  }

  #noteSeen(pub, ms, opts) {
    if (this.#times.note(pub, ms, opts)) this.#saveSoon();
  }

  #noteSynced(entry) {
    if (this.#times.noteSynced(keyOf(entry))) this.#saveSoon();
  }

  /** The keys of our devices connected to us now, in any room or in our channel. */
  #onlinePubs() {
    const online = new Set();
    for (const room of this.#allRooms()) {
      for (const entry of room.peers.values()) {
        if (entry.sibling && entry.state === 'p2p' && entry.pub) online.add(toB64u(entry.pub));
      }
    }
    return online;
  }

  /** What we know, with this device's own entry on top. Sent over direct links, never relayed. */
  #seenFrame() {
    return { t: 'seen', seen: this.#times.frame(PROTOCOL) };
  }

  /** Times from another device of ours. Its own entry is first-hand; the rest is its word. */
  #receiveSeen(seen, entry) {
    const known = new Set(this.deviceRows().map((r) => r.pub));
    if (this.#times.receive(seen, keyOf(entry), known)) this.#saveSoon();
  }

  /** Every minute: those online now were seen now. Every half hour: tell the others. */
  #tickSeen() {
    const now = Date.now();
    for (const pub of this.#onlinePubs()) this.#noteSeen(pub, now, { direct: true });
    if (++this.#ticks % 30) return;
    for (const room of this.#allRooms()) {
      for (const entry of room.peers.values()) {
        if (entry.sibling && entry.state === 'p2p') room.sendToSibling(entry, this.#seenFrame());
      }
    }
  }

  /** Our devices find each other in a room that only they know (it is not in the room list and
   *  keeps nothing), so they stay in step even when they share no chat room, and a new device
   *  gets everything from the original device. The original device makes the secret; it travels in
   *  the shared state. */
  async #syncChannel() {
    let secret = this.#paired ? this.#channelNow()?.s : null;
    if (this.#paired && !secret && !this.isLinked) {
      secret = toB64u(newRoomSecret());
      this.#broadcastSync(await this.sync.set({ [CHANNEL]: secret }));
    }
    if (!secret) secret = '';
    if (secret === this.#deviceSecret) return;
    this.#deviceRoom?.stop();
    [this.#deviceRoom, this.#deviceSecret] = [null, secret];
    if (!secret) return;
    const room = await Room.open(this.#options(fromB64u(secret), 'devices', null, new MemoryKV()));
    if (secret !== this.#deviceSecret) return room.stop(); // changed again meanwhile
    this.#wire(room);
    room.start();
    this.#deviceRoom = room;
    await this.#publishProof(room);
  }

  /** A device of a protected account makes its chain known in the channel too, or the other
   *  devices cannot tell that its certificate belongs to the account. */
  async #publishProof(room) {
    const statements = this.#knownStatements();
    if (statements.length) await room.publishChain(statements).catch(() => {});
  }

  /** Stop everything (the page is going away; tests). */
  stop() {
    clearInterval(this.#seenTimer);
    this.#seenTimer = null;
    this.#flushSeen().catch(() => {});
    this.#desks.forEach((desk) => desk.stop());
    this.#seek?.stop();
    for (const room of this.#allRooms()) room.stop();
  }

  /** Everything we hold, to a device of ours that just connected (in small frames). */
  #sendSnapshot(room, entry) {
    const all = Object.entries(this.sync.items);
    for (let i = 0; i < all.length; i += 40) {
      room.sendToSibling(entry, this.#frame(Object.fromEntries(all.slice(i, i + 40))));
    }
  }

  /** Every device of ours that was withdrawn (its `d:` item is null) is refused in `room`. The
   *  channel room keeps nothing and a chat room may have missed the unlink, so after a restart
   *  this is the only place that remembers. */
  #refuseWithdrawn(room) {
    for (const [key, item] of Object.entries(this.sync.items)) {
      if (!key.startsWith('d:') || item.v !== null || key.slice(2) === this.#ownPub) continue;
      room.dropDevice(key.slice(2));
    }
  }

  /** Another device of ours withdrew a device: refuse it everywhere here, and forget its name. */
  async #forgetDevice(pub) {
    for (const room of this.#allRooms()) room.dropDevice(pub);
    if (this.#restored.delete(pub)) await this.#saveRestored();
    if (this.#joined.delete(pub)) { await this.#saveJoined(); this.emit('joined'); }
    await this.kv.put('linked', (await this.linkedDevices()).filter((x) => x.d !== pub));
    await this.#refreshPaired();
    this.emit('devices');
  }

  async #receiveSync(items, epochs) {
    const accepted = await this.sync.merge(items);
    if (!Object.keys(accepted).length) return;
    await this.#applyRoomItems(accepted, cleanEpochs(epochs));
    if (this.isLinked && accepted[deviceKey(this.#ownPub)]?.v === null) { // that is us
      await this.forgetLinking();
      return;
    }
    for (const [key, item] of Object.entries(accepted)) { // a device of ours was unlinked
      if (!key.startsWith('d:') || item.v !== null) continue;
      await this.#forgetDevice(key.slice(2));
      const patch = this.#tombstones(key.slice(2)); // what only that device could use
      if (Object.keys(patch).length) this.#broadcastSync(await this.sync.set(patch));
    }
    if (CHANNEL in accepted) await this.#syncChannel();
    const some = (prefix) => Object.keys(accepted).some((key) => key.startsWith(prefix));
    if (some('w:')) await this.#applyGrants();
    if (some('b:') || some('d:')) await this.#maybeRotate();
    if (CHAIN in accepted) {
      await this.#refreshEnded();
      this.emit('chain');
    }
    if (CHAIN in accepted && this.#deviceRoom) await this.#publishProof(this.#deviceRoom);
    if (CHAIN in accepted || RENDEZVOUS in accepted) await this.#syncRendezvous();
    await this.#noteJoinedItems(accepted);
    this.#broadcastSync(accepted);
    this.#brokersChanged(Object.keys(accepted));
  }

  // ---- linked devices (see chat/devices.js) ------------------------------------------------

  /** Is this device linked to another one, writing as that device's identity? */
  get isLinked() { return !!this.identity.cert; }

  /** Original device: the devices linked so far, as { d: device key, n: name, ms }. */
  async linkedDevices() { return (await this.kv.get('linked')) ?? []; }

  /** Original device: answer a code from a new device. Resolves to { code, sas, name }: show the code
   *  (it holds our rooms, sealed to that device) and the six digits to compare. */
  async linkDevice(requestText) {
    if (this.isLinked) throw new Error('Only the original device can link a device');
    const request = await readLinkRequest(requestText);
    if (!request) throw new Error('That is not a valid device code (or it has expired)');
    // Same browser profile (another tab of this app): that "device" is this one. Linking it
    // would make this device a linked device of itself, which nothing can undo.
    if (request.id === this.identity.id) throw new Error('That code was made by this device');
    const rooms = [...this.rooms.values()].map((room) => room.exportState());
    await this.#nameOriginal(); // before the new device asks for a name of its own
    // The new device's alias: what it asked for, numbered if another device has it already.
    const devicePub = toB64u(request.pub);
    const rows = this.deviceRows();
    const known = rows.find((r) => r.pub === devicePub); // the same device asking again
    const taken = rows.filter((r) => r !== known).map((r) => r.alias || 'original');
    const want = request.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, ALIAS_MAX);
    const alias = known?.alias || uniqueAlias(want || 'device', taken);
    await this.sync.seed();
    await this.sync.set({ [deviceKey(devicePub)]: alias });
    this.#paired = true;
    await this.#shareRooms();
    await this.#syncChannel();
    const grant = await makeLinkGrant(
      this.identity, { ...request, name: alias },
      // The rooms travel in `rooms`; their records and read marks follow when the devices meet,
      // which keeps the code short enough to be a QR code.
      { name: this.settings.name, rooms, sync: this.#withoutRooms(this.sync.items) },
    );
    const others = (await this.linkedDevices()).filter((x) => x.d !== grant.cert.d);
    const added = { d: grant.cert.d, n: grant.cert.n, ms: grant.cert.ms };
    await this.kv.put('linked', [...others, added]);
    this.emit('devices');
    return { code: grant.code, sas: grant.sas, name: alias };
  }

  /** Withdraw a linked device (not the original device, not this one) in every room. */
  async unlinkDevice(devicePub, { keys = false } = {}) {
    const row = this.deviceRows().find((r) => r.pub === devicePub);
    if (!row || row.original || row.self) throw new Error('That device cannot be unlinked here');
    // Tell everyone, the device itself first among them if it is around: it goes back to being
    // a device of its own. Then close its links and write the unlink where rooms keep it.
    const gone = { [deviceKey(devicePub)]: null, ...this.#tombstones(devicePub) };
    this.#broadcastSync(await this.sync.set(gone));
    await new Promise((resolve) => setTimeout(resolve, 200));
    this.#deviceRoom?.dropDevice(devicePub);
    for (const room of this.rooms.values()) await room.unlinkDevice(devicePub).catch(() => {});
    await this.#forgetDevice(devicePub);
    await this.#syncChannel();
    await this.#queueRotation(this.deviceRows().filter((r) => !r.self).map((r) => r.pub));
    // then the room keys (the working secret first, design D10 before D16)
    if (!keys) return { rekeyed: 0, asked: 0 };
    return { rekeyed: await this.rekeyOwnedRooms(), asked: await this.askRekeys() };
  }

  /** Change the keys of every room we own, with nobody removed (the same rotation as after a
   *  removal). Resolves to how many rooms. A room that cannot do it is skipped. */
  async rekeyOwnedRooms() {
    let done = 0;
    for (const room of this.rooms.values()) {
      if (!room.isOwner) continue;
      try {
        await room.rekey();
        done++;
      } catch (err) { console.error('rekey', err); }
    }
    return done;
  }

  /** In rooms that others own, ask the owner to change the keys: one plain notice, at most one
   *  a day per room (a removed device of ours can read what those rooms say next). Resolves to
   *  how many rooms were asked. */
  async askRekeys() {
    const [asked, day] = [(await this.kv.get('rekeyAsked')) ?? {}, 24 * 60 * 60 * 1000];
    let done = 0;
    for (const room of this.rooms.values()) {
      if (!room.roster || room.isOwner || room.removed) continue;
      if (Date.now() - (asked[room.id] ?? 0) < day) continue;
      try {
        await room.requestRekey();
        asked[room.id] = Date.now();
        done++;
      } catch (err) { console.error('rekey request', err); }
    }
    await this.kv.put('rekeyAsked', asked);
    return done;
  }

  /** Members online on an older app in the rooms we own: new room keys would cut them off (an
   *  older app does not know `rekey`) until they update. By name, once each. */
  get rekeyOlder() {
    const names = new Set();
    for (const room of this.rooms.values()) {
      if (room.isOwner) for (const name of room.appGaps.older) names.add(name);
    }
    return [...names];
  }

  /** How many rooms Remove can change the keys of or ask about: { owned, others }. */
  get rekeyReach() {
    const rooms = [...this.rooms.values()].filter((r) => r.roster && !r.removed);
    const owned = rooms.filter((r) => r.isOwner).length;
    return { owned, others: rooms.length - owned };
  }

  // ---- identity recovery (see crypto/identity-recovery.js) ---------------------------------

  /** The recovery code that is active, if any: { q: recovery key, ms: made, channel: carries the
   *  devices' channel }. Public facts only; the code itself is never kept. */
  async recoveryInfo() { return (await this.kv.get('recovery')) ?? null; }

  /** Original device: make a recovery code (resolves to its text). Only one is active: a new one
   *  withdraws the key of the old one. */
  async makeRecoveryCode(passphrase, { iterations } = {}) {
    if (this.isLinked) throw new Error('Only the original device can make a recovery code');
    const previous = await this.recoveryInfo();
    const channel = this.#deviceSecret || null;
    const made = await makeRecoveryCode(this.identity, passphrase, { channel, iterations });
    if (previous) await this.#withdrawKey(previous.q);
    await this.kv.put('recovery', { q: made.q, ms: made.ms, channel: !!channel });
    return made.code;
  }

  /** Withdraw a recovery key (by default the one of the code made here): devices it certified
   *  stop working, nobody can use the code. Any device may do it for a key it has seen a
   *  device join with (`restoredNotices`): if a code leaked, no original device is needed. */
  async cancelRecovery(q = null) {
    const info = await this.recoveryInfo();
    const keys = new Set(q ? [q] : info ? [info.q] : []);
    for (const key of keys) await this.#withdrawKey(key);
    if (info && keys.has(info.q)) await this.kv.delete('recovery');
    for (const [pub, v] of this.#restored) if (keys.has(v.q)) this.#restored.delete(pub);
    if (keys.size) { await this.#saveRestored(); this.emit('restored'); this.emit('devices'); }
  }

  /** Devices of ours that joined with a recovery code, newest knowledge first. */
  restoredDevices() { return [...this.#restored].map(([pub, v]) => ({ pub, ...v })); }

  /** Those nobody has acknowledged yet (the person has not said "that was me"). */
  get restoredNotices() { return this.restoredDevices().filter((d) => !d.seen); }

  /** "That was me": stop showing the notices. The devices stay marked in the device list. */
  async dismissRestored() {
    for (const [pub, v] of this.#restored) this.#restored.set(pub, { ...v, seen: true });
    await this.#saveRestored();
    this.emit('restored');
  }

  /** A device of ours connected: if its certificate came through a recovery key, say so once
   *  (the code may have leaked: the person should know every device that uses it). */
  async #noteRestored(entry) {
    const cert = entry.cert;
    if (!cert?.up || cert.d === this.#ownPub || this.#restored.has(cert.d)) return;
    const name = this.sync.alias(cert.d) || cert.n;
    this.#restored.set(cert.d, { name, q: cert.up.q, ms: Date.now(), seen: false });
    await this.#saveRestored();
    this.emit('restored');
    this.emit('devices');
  }

  #saveRestored() { return this.kv.put('restored', Object.fromEntries(this.#restored)); }

  /** Like an unlink, for a key that is no device of ours: refused everywhere from now on. */
  async #withdrawKey(q) {
    if (this.#paired) this.#broadcastSync(await this.sync.set({ [deviceKey(q)]: null }));
    this.#deviceRoom?.dropDevice(q);
    for (const room of this.rooms.values()) await room.unlinkDevice(q).catch(() => {});
  }

  /** New or wiped device: take an identity back with its recovery code. This device's own key
   *  gets a certificate from the recovery key and from then on speaks for that identity, like
   *  a linked device; the other devices send it the rooms. Reload the app after it. */
  async restoreIdentity(code, passphrase) {
    if (this.isLinked) throw new Error('This device is already linked');
    const owns = [...this.rooms.values()].some((room) => room.isOwner);
    if (owns || (await this.linkedDevices()).length) throw new RecoveryError('owns_rooms');
    const found = await readRecoveryCode(code, passphrase);
    const alias = suggestAlias() || 'device';
    const cert = await certifyDevice(found, this.identity.pub, alias);
    const sync = { [deviceKey(cert.d)]: { v: alias, ms: Date.now(), c: 0, by: 'recovery' } };
    if (found.channel) sync[CHANNEL] = { v: found.channel, ms: 1, c: 0, by: 'recovery' };
    await this.#applyGrant({ cert, name: '', rooms: [], sync });
    return { member: found.member };
  }

  /** New device: make a code for the original device. `read(text)` then reads the code it answers
   *  with: null if invalid, else { name, mainId, sas, rooms, apply() }; `apply()` stores the
   *  link and the rooms (reload the app after it). */
  async startLinking(deviceName) {
    if (this.isLinked) throw new Error('This device is already linked');
    const boxKey = await newBoxKey();
    const name = deviceName || suggestAlias() || `device-${this.identity.id.slice(0, 4)}`;
    const code = await makeLinkRequest(this.identity, { name, boxPub: boxKey.pub });
    const read = async (text) => {
      const grant = await readLinkGrant(
        text, { identity: this.identity, boxKey, boxPub: boxKey.pub },
      );
      if (!grant || grant.mainId === this.identity.id) return null; // never to ourselves
      return {
        name: grant.name, mainId: grant.mainId, sas: grant.sas, rooms: grant.rooms.length,
        apply: () => this.#applyGrant(grant),
      };
    };
    return { code, read };
  }

  /** Become a linked device. One write makes it so (the certificate, with the rest of the grant
   *  beside it); the rest is done at once and, if the page goes away first, at the next start,
   *  so a reload in the middle leaves either nothing or a complete link. */
  async #applyGrant({ cert, name, rooms, sync }) {
    await this.kv.put('delegate', { cert, grant: { name, rooms, sync } });
    await this.#finishGrant();
  }

  /** The rest of a grant: the original device's settings and rooms, taken as ours. Safe to repeat. */
  async #finishGrant() {
    const record = await this.kv.get('delegate');
    if (!record?.grant) return;
    const { name, rooms, sync } = record.grant;
    if (sync) await this.sync.adopt(sync); // the original device's settings, not ours
    if (name) {
      this.settings.name = name;
      await saveSettings(this.kv, this.settings);
    }
    let failed = 0;
    for (const r of rooms) {
      try {
        await this.completeJoin(
          { secret: fromB64u(r.secret), label: r.label, founder: r.founder, epoch: r.epoch },
        );
      } catch (err) { // keep the grant: the next start tries this room again
        failed++;
        console.error('could not take over room', r.label, err);
        this.loadErrors.push({
          label: String(r.label ?? ''), message: String(err?.message ?? err),
        });
      }
    }
    if (failed) return;
    await this.kv.put('delegate', { cert: record.cert });
    this.#applyOwnAlias();
  }

  /** The original device withdrew this device: go back to being a device of our own. */
  async forgetLinking() {
    if (this.#forgotten) return;
    this.#forgotten = true;
    this.#desks.forEach((desk) => desk.stop());
    this.#seek?.stop();
    await this.kv.delete('delegate');
    await this.kv.delete('sync');
    await this.kv.delete('channel');
    await this.kv.delete('rotate');
    this.#channelState = null;
    // A new key: the old one stays withdrawn in the rooms that saw the unlink, so with it this
    // device could never be linked to the same original device again.
    await this.kv.delete('identity');
    this.#paired = false;
    await this.#syncChannel();
    this.emit('unlinked');
  }

  /** A linked device leaves the original device: it withdraws itself, then starts over as a device
   *  of its own (a new identity; it keeps its rooms' history). */
  async leaveLink() {
    if (!this.isLinked) throw new Error('This device is not linked');
    const own = this.#ownPub;
    this.#broadcastSync(await this.sync.set({ [deviceKey(own)]: null }));
    for (const room of this.rooms.values()) await room.unlinkDevice(own).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200)); // let it out before the links close
    await this.forgetLinking();
  }

  /** Join (or return the existing) room with this secret. `owner`: its owner's id, if it has
   *  one (older rooms do not: anyone with the secret may join those). */
  async addRoom(secret, label, owner = null) {
    const room = await this.#open(secret, label, owner);
    await this.#persist();
    await this.#shareRoom(room.id, room);
    this.emit('rooms');
    return room;
  }

  /** Manual pairing, invitee side: open the inviter's room and answer their offer. */
  async joinOffer(offer) {
    await verifyHandshake(offer);
    const existed = this.rooms.has((await deriveRoomKeys(offer.roomSecret)).id);
    const room = await this.addRoom(offer.roomSecret, `${offer.name}`, offer.founder);
    try {
      return { room, reply: await room.answerOffer(offer) };
    } catch (err) {
      if (!existed) await this.removeRoom(room.id);
      throw err;
    }
  }

  async removeRoom(id) {
    if (!this.rooms.has(id)) return;
    if (this.#paired) { // tell our other devices while the links are still up, and let it out
      await this.#shareRoom(id, null);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await this.#dropRoom(id);
    this.emit('rooms');
  }

  /** Forget a room on this device (what removeRoom does, and what a device of ours leaving it
   *  does here). */
  async #dropRoom(id) {
    const room = this.rooms.get(id);
    if (!room) return;
    room.stop();
    await new MessageStore(this.kv, id).clear();
    await room.previews.clear();
    await this.kv.delete(`epoch:${id}`);
    await this.kv.delete(`owner:${id}`);
    await this.kv.delete(`wait:${id}`);
    await this.kv.delete(`forks:${id}`);
    await this.kv.delete(`read:${id}`);
    if (this.sync.value(prefKey(id)) != null) { // our choices for it go too
      this.#broadcastSync(await this.sync.set({ [prefKey(id)]: null }, { lenient: true }));
    }
    this.#removed.add(id);
    this.rooms.delete(id);
    await this.#persist();
  }

  /** The owner said yes: open the room, with the approval that came with the grant. */
  async completeJoin({ secret, label, admit, chain, founder, epoch, statements }) {
    if (epoch) await this.kv.put(`epoch:${(await deriveRoomKeys(secret)).id}`, epoch);
    const room = await this.addRoom(secret, label, founder);
    // the statements first: the admin envelopes of a device of a later generation need them
    for (const env of Array.isArray(statements) ? statements.slice(0, 40) : []) {
      await room.receiveAdmin(env).catch(() => {});
    }
    // The member list as the owner has it (every envelope is checked like one from a peer).
    for (const env of Array.isArray(chain) ? chain.slice(0, 200) : []) {
      await room.receiveAdmin(env).catch(() => {});
    }
    if (admit) await room.receiveAdmin(admit);
    return room;
  }

  /** Take a room back with the owner's recovery code, on a device that lost everything. The
   *  room only changes hands once a member is online to see it (see Room.beginRecovery). */
  async recoverRoom(text, label) {
    const code = decodeRecoveryCode(text);
    if (code.epoch) {
      const { n, secret } = code.epoch;
      const { id } = await deriveRoomKeys(code.secret);
      await this.kv.put(`epoch:${id}`, { n, s: toB64u(secret) });
    }
    const room = await this.addRoom(code.secret, label, code.founder);
    await room.beginRecovery(code.seed);
    return room;
  }

  #options(secret, label, owner = null, kv = this.kv) {
    return {
      identity: this.identity,
      secret,
      label,
      owner,
      kv,
      settings: this.settings,
      WS: this.WS,
      linkFactory: this.linkFactory,
      callEnv: this.callEnv,
      health: this.brokerHealth ?? null,
      rejoinFrom: this.#move?.oldMember ?? null,
      iceServers: () => this.iceServers(),
    };
  }

  /** Open a room (its secret as saved, base64url). If that fails the others still open: one
   *  damaged room must not keep the whole app from starting. The failure is kept in
   *  `loadErrors`. */
  async #openSafely(secretText, label, owner = null) {
    try { return await this.#open(fromB64u(secretText), label, owner); } catch (err) {
      console.error('could not open room', label, err);
      this.loadErrors.push({ label: String(label ?? ''), message: String(err?.message ?? err) });
      return null;
    }
  }

  async #open(secret, label, owner = null) {
    // The owner is also kept under a key of its own: an older version of the app, perhaps in
    // another tab, rewrites the room list without it, and the room would silently turn into
    // an open one.
    const { id } = await deriveRoomKeys(secret);
    owner ??= (await this.kv.get(`owner:${id}`)) ?? null;
    if (owner) await this.kv.put(`owner:${id}`, owner);
    const room = await Room.open(this.#options(secret, label, owner));
    if (this.rooms.has(room.id)) return this.rooms.get(room.id);
    const synced = this.sync.value(readKey(room.id));
    if (synced) await room.advanceRead(synced); // read on another device of ours already
    room.prefs = this.roomPrefs(room.id);
    this.#wire(room);
    room.on('read', (stamp) => {
      if (!this.#paired) return;
      this.sync.set({ [readKey(room.id)]: stamp }, { lenient: true })
        .then((items) => this.#broadcastSync(items))
        .catch((err) => console.error('sync failed', err));
    });
    room.start();
    this.rooms.set(room.id, room);
    // a protected account's rooms all hold its chain (and a room joined later gets it too)
    if (this.identity.chain?.length) {
      await room.publishChain(this.#knownStatements()).catch((err) => console.error('chain', err));
    }
    return room;
  }

  /** Our own choices for a room: { mute?, previews?: 'auto' | 'tap' | 'off', name? }. */
  roomPrefs(id) { return { ...this.sync.value(prefKey(id)) }; }

  /** Change them (`patch`: a key to its new value; false or null takes a choice back). They
   *  follow us to our other devices, but nobody else sees them. */
  async setRoomPrefs(id, patch) {
    const room = this.rooms.get(id);
    if (!room) return;
    const next = { ...this.roomPrefs(id), ...patch };
    for (const [key, value] of Object.entries(next)) {
      if (value == null || value === false || value === '') delete next[key];
    }
    const value = Object.keys(next).length ? next : null;
    this.#broadcastSync(await this.sync.set({ [prefKey(id)]: value }));
    this.#applyPrefs(room);
  }

  #applyPrefs(room) {
    room.prefs = this.roomPrefs(room.id);
    this.emit('prefs', room);
  }

  /** Change the first name of a room (the label: what it is called until a person or the owner
   *  gives it another). The screens no longer do this: a person's own name for a room is a
   *  choice (`setRoomPrefs`, `name`). It stays for the label that arrives from the person's
   *  other devices, which may run an older version, and as the one way to test that. */
  async renameRoom(id, label) {
    const room = this.rooms.get(id);
    const next = String(label ?? '').trim().slice(0, 40);
    if (!room || !next) return;
    room.label = next;
    await this.#persist();
    await this.#shareRoom(id, room);
    this.emit('rooms');
  }

  /** One save at a time: two rooms created together must both end up in the list. */
  #persist() {
    const run = this.#saving.then(() => this.#writeRooms());
    this.#saving = run.catch(() => {});
    return run;
  }

  /** Save the room list, keeping rooms another tab added meanwhile. */
  async #writeRooms() {
    const mine = [...this.rooms.values()].map((r) => (
      { secret: toB64u(r.secret), label: r.label, owner: r.roster?.founder ?? null }
    ));
    const others = [];
    for (const entry of (await this.kv.get('rooms')) ?? []) {
      let id;
      try { ({ id } = await deriveRoomKeys(fromB64u(entry.secret))); } catch {
        others.push(entry); // damaged: kept as it is (see loadErrors), not lost, not in the way
        continue;
      }
      if (!this.rooms.has(id) && !this.#removed.has(id)) others.push(entry);
    }
    await this.kv.put('rooms', [...mine, ...others]);
  }
}
