// What the room owner does: answer join requests (listening in the lobby, a broker channel only
// the owner reads), remove members, hand the room over, and the recovery code that takes a
// room back after the owner's identity is lost. Moderators (see roster.js) answer join requests
// too; the rest is the owner's alone. A room without an owner never uses this.
import { identityFromSeed } from '../crypto/identity.js';
import { RoomChannel } from '../net/room-channel.js';
import { randomBytes, sha256, toB64u } from '../util/bytes.js';
import {
  admitBody, recoverBody, recoveryBody, rekeyBody, revokeBody, transferBody,
} from './envelope.js';
import {
  STATEMENT_ENVELOPES_MAX, lobbyKeys, lobbySecretOf, makeDeny, makeGrant, readRequest,
} from './lobby.js';
import { encodeRecoveryCode } from './recovery.js';

const MAX_JOIN_REQUESTS = 50;
const GRANT_CHAIN_BYTES = 30_000; // the member list a joiner is given (a frame must stay small)

export class OwnerDesk {
  #joinRequests = new Map(); // joiner id -> request waiting for the owner's decision
  #lobby = null; #lobbyId = null; #lobbyOwner = null; // the lobby we hold, and whose it is
  #recoverWith = null; #recovering = false; // a recovery code in use on this device

  /** `hooks`: publish(kind, body, signer), epoch() -> { n, secret }, applyEpoch(n, secret),
   *  shareEpoch(exceptId), chanSecret(): the parts of the room that stay private to it. */
  constructor(room, hooks) {
    this.room = room;
    this.hooks = hooks;
  }

  #requireOwner() { if (!this.room.isOwner) throw new Error('Only the room owner can do this'); }

  #requireStaff() {
    if (!this.room.isStaff) throw new Error('Only the room owner or a moderator can do this');
  }

  get requests() {
    return [...this.#joinRequests.values()].map(({ id, name, greeting, ts }) => (
      { id, name, greeting, ts }
    ));
  }

  /** Owner or moderator: let a requester in. They get the room secret, sealed to them alone. */
  async approveJoin(id) {
    this.#requireStaff();
    const req = this.#joinRequests.get(id);
    if (!req) throw new Error('This request is no longer open');
    await this.admit(req.id, req.name);
    await this.#grant(req);
    this.#joinRequests.delete(id);
    this.room.emit('requests');
  }

  /** Drop a request. The owner's refusal is sent to the requester; a moderator's is not (it
   *  cannot be told from a forgery, so the requester would not believe it): they keep waiting. */
  async declineJoin(id) {
    this.#requireStaff();
    const req = this.#joinRequests.get(id);
    if (!req) return;
    this.#joinRequests.delete(id);
    this.room.emit('requests');
    if (!this.room.isOwner) return;
    await this.#lobby?.sendSignal(
      req.device, await makeDeny(this.room.identity, { lobbyId: this.#lobbyId, to: req.device }),
    );
  }

  /** Owner only: remove a member. Honest peers drop their links and ignore them from now on,
   *  and the room moves to new channel keys that the removed member never gets. Old recovery
   *  codes stop working: make a new one (see newRecoveryCode). */
  async removeMember(id) {
    this.#requireOwner();
    if (id === this.room.identity.member) throw new Error('Transfer the room first, then leave it');
    if (!this.room.roster.isMember(id)) throw new Error('Not a member of this room');
    const [n, secret, commit] = await this.#newEpoch();
    const env = await this.hooks.publish(
      'revoke', revokeBody({ id, epoch: { n, commit } }, this.room.roster.head),
    );
    await this.hooks.applyEpoch(n, secret);
    this.hooks.shareEpoch(id);
    return env;
  }

  /** Owner only: change the room's channel keys now, with no one removed (a device of a member
   *  was lost, or the room just wants fresh keys). The same rotation as after a removal: the
   *  members are handed the new secret over their links and the old keys stop being used. Old
   *  recovery codes stop working. */
  async rekey() {
    this.#requireOwner();
    const [n, secret, commit] = await this.#newEpoch();
    const env = await this.hooks.publish(
      'rekey', rekeyBody({ epoch: { n, commit } }, this.room.roster.head),
    );
    await this.hooks.applyEpoch(n, secret);
    this.hooks.shareEpoch(null);
    return env;
  }

  async #newEpoch() {
    const [n, secret] = [this.hooks.epoch().n + 1, randomBytes(16)];
    return [n, secret, toB64u(await sha256(secret))];
  }

  /** Owner only: a new recovery code (and the old one stops working). Show it once, to keep
   *  offline; it is not stored here. */
  async newRecoveryCode() {
    this.#requireOwner();
    const seed = randomBytes(32);
    const key = await identityFromSeed(seed);
    const { roster } = this.room;
    await this.hooks.publish('recovery', recoveryBody({ key: toB64u(key.pub) }, roster.head));
    const epoch = this.hooks.epoch().n ? this.hooks.epoch() : null;
    return encodeRecoveryCode({
      secret: this.room.secret, founder: this.room.roster.founder, seed, epoch,
    });
  }

  /** On a new device with a recovery code: as soon as a member shows us the chain (and it
   *  holds this code's key), claim the room. Needs one member online. */
  async beginRecovery(seed) {
    this.#recoverWith = await identityFromSeed(seed);
    await this.tryRecover();
  }

  get recovering() { return !!this.#recoverWith && !this.room.isOwner; }

  async tryRecover() {
    const key = this.#recoverWith;
    if (!key || this.#recovering || this.room.isOwner || this.room.removed) return;
    // chain not seen yet, or code stale
    if (this.room.roster.recoveryKey !== toB64u(key.pub)) return;
    this.#recovering = true;
    try {
      const [n, secret] = [this.hooks.epoch().n + 1, randomBytes(16)];
      const commit = toB64u(await sha256(secret));
      const env = await this.hooks.publish('recover', recoverBody(
        { to: this.room.identity.member, epoch: { n, commit } }, this.room.roster.head,
      ), key);
      // Members still treat us as a stranger: only admin frames get through until they apply it.
      const frame = JSON.stringify({ t: 'admin', es: [env] });
      for (const p of this.room.peers.values()) if (p.state === 'p2p') p.link.sendChat(frame);
      await this.hooks.applyEpoch(n, secret);
      this.hooks.shareEpoch(null);
      this.#recoverWith = null;
      this.room.emit('recovered');
    } finally { this.#recovering = false; }
  }

  /** Owner only: hand the room to another member. Old join links stop working. */
  async transferOwnership(id) {
    this.#requireOwner();
    if (!this.room.roster.members.has(id)) throw new Error('Pick a current member');
    return this.hooks.publish('transfer', transferBody({ to: id }, this.room.roster.head));
  }

  /** Owner only: make a member a moderator (`role` 'mod') or an ordinary member again. */
  async setRole(id, role) {
    this.#requireOwner();
    const { roster } = this.room;
    if (!roster.members.has(id)) throw new Error('Pick a current member');
    if (roster.isMod(id) === (role === 'mod')) return null; // already so
    const { name } = roster.members.get(id);
    return this.hooks.publish('admit', admitBody({ id, name, role }, roster.head));
  }

  admit(id, name) {
    if (this.room.roster.isMember(id)) return null;
    return this.hooks.publish('admit', admitBody({ id, name }, this.room.roster.head));
  }

  async #grant(req) {
    const { roster, secret, label } = this.room;
    const admit = roster.chain.findLast((e) => e.kind === 'admit' && e.body.id === req.id);
    const { n, secret: epochSecret } = this.hooks.epoch();
    const epoch = n ? { n, s: toB64u(epochSecret) } : null;
    // The whole member list, not only their own admission: they may be the only one who has it
    // when the owner is offline, and a member who lacks any part of it refuses their messages.
    const chain = roster.prefix(GRANT_CHAIN_BYTES);
    // the statements of the accounts that signed it: a joiner cannot verify theirs without them
    const statements = this.room.statementEnvelopesFor([...chain, admit], STATEMENT_ENVELOPES_MAX);
    const payload = { secret, label, admit, chain, founder: roster.founder, epoch, statements };
    await this.#lobby?.sendSignal(req.device, await makeGrant(
      this.room.identity,
      { lobbyId: this.#lobbyId, to: req.device, boxPub: req.boxPub, payload },
    ));
  }

  /** The owner and the moderators listen in the owner's lobby (a moderator as the owner: the
   *  requests are addressed to the owner's id). Follows changes of owner and of role. */
  async sync() {
    const { settings } = this.room;
    const want = this.room.isStaff && !this.room.removed && settings.brokersEnabled
      && settings.brokers.length > 0 && this.room.rules.join === 'approve';
    if (!want) {
      this.#lobby?.stop();
      this.#lobby = null;
      this.#joinRequests.clear();
      return;
    }
    const ownerId = this.room.roster.owner;
    if (this.#lobby && this.#lobbyOwner === ownerId) return;
    this.#lobby?.stop(); // the owner changed: it is another lobby
    // keyed by the owner's identity, not a device: all their devices (and the moderators) answer
    const keys = await lobbyKeys(await lobbySecretOf(this.hooks.chanSecret()), ownerId);
    this.#lobbyId = keys.id;
    this.#lobbyOwner = ownerId;
    this.#lobby = new RoomChannel({
      roomId: keys.id, aes: keys.aes, selfId: ownerId, WS: this.room.WS,
      brokers: settings.brokers, topicPrefix: settings.topicPrefix, health: this.room.health,
    });
    this.#lobby.on('signal', (bytes) => this.#onJoinRequest(bytes));
    this.#lobby.start();
  }

  async #onJoinRequest(bytes) {
    const req = await readRequest(bytes, this.#lobbyId);
    if (!req || !this.room.isStaff || req.id === this.room.identity.member) return;
    if (this.room.roster.revoked.has(req.id)) return;
    if (req.cert && this.room.isWithdrawn(req.cert, req.id)) return; // an unlinked device
    if (this.room.roster.isMember(req.id)) { // knocked twice
      return void this.#grant(req).catch(() => {});
    }
    if (this.room.rules.join !== 'approve') return; // closed: nobody new asks
    const isNew = !this.#joinRequests.has(req.id);
    if (isNew && this.#joinRequests.size >= MAX_JOIN_REQUESTS) return;
    this.#joinRequests.set(req.id, req);
    if (isNew) this.room.emit('requests');
  }

  /** An admin change dropped this requester's open request (they were removed). */
  dropRequest(id) { if (this.#joinRequests.delete(id)) this.room.emit('requests'); }

  /** The channel keys rotated (old join links stop working) or the brokers changed: listen
   *  again, as the settings now say. */
  async restart() {
    this.#lobby?.stop();
    this.#lobby = null;
    this.#joinRequests.clear();
    await this.sync();
  }

  stop() { this.#lobby?.stop(); }
}
