// The rendezvous channel on the brokers (see crypto/rendezvous.js for the messages). A broker
// channel only, like the lobby: no room, no links, no sync items travel on it.
//
//   RendezvousSeek  a device that joined an account and has nothing yet: it calls every few
//                   seconds until a device of the account answers
//   RendezvousDesk  a device of the account: it listens and answers, so a new device gets the
//                   working secret from whichever of them is online
import { Emitter } from '../util/emitter.js';
import { ChainCache, VerifyBudget, verifyChain } from '../crypto/chain.js';
import { newBoxKey } from '../crypto/box.js';
import {
  decide, makeAnswer, makeHello, readAnswer, readHello, rendezvousKeys,
} from '../crypto/rendezvous.js';
import { fromB64u } from '../util/bytes.js';
import { RoomChannel } from '../net/room-channel.js';

const CALL_MS = [1500, 4000, 20000]; // then every 20 s: a device of the account may be offline
const HELLO_AGAIN_MS = 2000; // the same device calling again within this is answered once
const ANSWER_BURST = 10;
const ANSWER_PER_MINUTE = 30;

const channelOf = ({ keys, identity, settings, WS, health }) => new RoomChannel({
  roomId: keys.id, aes: keys.aes, selfId: identity.id, WS, health,
  brokers: settings.brokers, topicPrefix: settings.topicPrefix,
});

/** Events: 'status'('connecting' | 'waiting' | 'offline' | 'granted' | 'replaced'),
 *  'answer'({ t: 'grant', secret, statements } | { t: 'stale', statements }). */
export class RendezvousSeek extends Emitter {
  status = 'connecting';
  #channel = null; #timer = null; #boxKey = null; #keys = null; #own = null; #stopped = false;
  #cache = new ChainCache();

  /** `identity`: this device, with `cert` and `chain` of generation >= 1; `secret`: the
   *  rendezvous secret (32 bytes); `WS`: WebSocket constructor (tests pass a fake). */
  constructor({ identity, secret, settings, WS, health = null }) {
    super();
    Object.assign(this, { identity, secret, settings, WS, health });
  }

  async start() {
    const { settings, identity } = this;
    if (!settings.brokersEnabled || !settings.brokers.length) return this.#set('offline');
    const root = fromB64u(identity.cert.r);
    const chain = await verifyChain(root, identity.chain, { cache: this.#cache });
    if (!chain.ok) return this.#set('offline');
    this.#own = { cert: identity.cert, pub: identity.pub, chain: chain.chain };
    this.#keys = await rendezvousKeys(this.secret);
    this.#boxKey = await newBoxKey();
    if (this.#stopped) return undefined;
    this.#channel = channelOf({ ...this, keys: this.#keys });
    this.#channel.on('signal', (bytes) => this.#onSignal(bytes));
    this.#channel.on('status', (s) => { if (s.connected) this.#call(); });
    this.#channel.start();
    this.#again(0);
    return undefined;
  }

  stop() {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#channel?.stop();
  }

  #set(status) { this.status = status; this.emit('status', status); }

  #again(n) {
    this.#timer = setTimeout(() => {
      this.#call();
      this.#again(Math.min(n + 1, CALL_MS.length - 1));
    }, CALL_MS[n]);
    this.#timer.unref?.();
  }

  async #call() {
    if (this.status !== 'connecting' && this.status !== 'waiting') return;
    const hello = await makeHello(this.identity, {
      channelId: this.#keys.id, boxPub: this.#boxKey.pub,
    });
    const sent = await this.#channel.sendRelay(hello);
    if (sent && this.status === 'connecting') this.#set('waiting');
  }

  async #onSignal(bytes) {
    if (this.status === 'granted' || this.status === 'replaced') return;
    const answer = await readAnswer(bytes, {
      channelId: this.#keys.id, selfId: this.identity.id, boxKey: this.#boxKey, own: this.#own,
      cache: this.#cache,
    });
    if (!answer || this.status === 'granted' || this.status === 'replaced') return;
    this.stop();
    this.#set(answer.t === 'grant' ? 'granted' : 'replaced');
    this.emit('answer', answer);
  }
}

/** A device of the account answers the calls on its rendezvous channel. `hooks`:
 *  `chain()` -> the verified chain this device knows, or null; `secret()` -> the working secret
 *  { secret (16 bytes), n (how often it was changed) }, made if the account has none yet;
 *  `refuses(hello)`: true for a device that was
 *  removed (it gets no answer); `granted(hello)`: a device was given the secret. */
export class RendezvousDesk {
  #channel = null; #keys = null; #cache = new ChainCache(); #budget; #recent = new Map();
  #stopped = false;

  /** `staleOnly`: the channel of a sheet that was replaced: a device that calls there is told so
   *  and never given the working secret (its sheet cannot add devices any more). */
  constructor({
    identity, secret, settings, WS, health = null, hooks, now = Date.now, staleOnly = false,
  }) {
    Object.assign(this, { identity, secret, settings, WS, health, hooks, now, staleOnly });
    this.#budget = new VerifyBudget(ANSWER_PER_MINUTE, ANSWER_BURST, now);
  }

  async start() {
    const { settings } = this;
    if (!settings.brokersEnabled || !settings.brokers.length) return;
    this.#keys = await rendezvousKeys(this.secret);
    if (this.#stopped) return;
    this.#channel = channelOf({ ...this, keys: this.#keys });
    this.#channel.on('relay', (bytes) => {
      this.#answer(bytes).catch((err) => console.error('rendezvous', err));
    });
    this.#channel.start();
  }

  stop() {
    this.#stopped = true;
    this.#channel?.stop();
  }

  async #answer(bytes) {
    if (!this.#budget.spend()) return; // a flood costs its sender nothing, so it is cut here
    const hello = await readHello(bytes, { channelId: this.#keys.id, cache: this.#cache });
    if (!hello || hello.id === this.identity.id) return;
    const [now, last] = [this.now(), this.#recent.get(hello.id)];
    if (last !== undefined && now - last < HELLO_AGAIN_MS) return;
    this.#recent.set(hello.id, now);
    if (this.#recent.size > 100) this.#recent.delete(this.#recent.keys().next().value);
    const chain = await this.hooks.chain();
    if (!chain) return;
    const { cert, pub } = this.identity;
    const verdict = await decide(hello, { cert, pub, chain });
    if (!verdict || this.hooks.refuses(hello)) return;
    if (this.staleOnly && verdict.kind !== 'stale') return;
    const given = verdict.kind === 'grant' ? await this.hooks.secret() : null;
    const answer = await makeAnswer(this.identity, {
      channelId: this.#keys.id, hello, secret: given?.secret ?? null, n: given?.n ?? 0,
      chain: verdict.chain,
    });
    await this.#channel.sendSignal(hello.id, answer);
    if (given) await this.hooks.granted(hello);
  }
}
