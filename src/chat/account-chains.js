// The statements of the accounts in one room (docs/accounts.md): which chain each account has
// here, in the order this room saw them. A statement is checked once, when it arrives, against
// the statements this room already holds; nothing is held that did not verify.
//
// Statements form a tree per account: two statements on one `prev` are a fork. The chain this
// room follows takes, at every step, the statement it saw first, and keeps the others so that
// the room can say there was a conflict. The choice is written down (`choices`) once a fork
// exists, because the order of arrival is lost with a restart.
import {
  ChainCache, parseStatement, retiredBy, rootHash, rootRetiredAt, verifyChain,
} from '../crypto/chain.js';
import { peerIdOf } from '../crypto/identity.js';
import { statementOf } from './envelope.js';
import { fromB64u, sha256, toB64u } from '../util/bytes.js';

const MAX_HELD = 2000; // statements held by one room: they are kept forever
const DAY_MS = 24 * 60 * 60 * 1000;

export class AccountChains {
  #roots = new Map(); // root key (b64u) -> { r, account, start, nodes, kids, picked, view }
  #arrivals = new Map(); // root -> when the statements stored lately arrived
  #cache; #now; #perDay; #saved; #held = 0; #seq = 0;

  /** `perDay`: statements stored per account in 24 hours (the rest is refused: the room keeps
   *  them forever). `saved`: what `choices` gave before (anything: it is checked when used). */
  constructor({ cache = new ChainCache(), now = Date.now, perDay = 8, saved = null } = {}) {
    [this.#cache, this.#now, this.#perDay] = [cache, now, perDay];
    this.#saved = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  }

  /** The cache of statements already verified (shared with whatever else checks chains). */
  get cache() { return this.#cache; }

  /** The root key (b64u) of account `account` (its member id), if we hold statements of it. */
  rootOf(account) {
    for (const [root, entry] of this.#roots) if (entry.account === account) return root;
    return null;
  }

  /** The statements of the chain this room follows for `entry`, in order. */
  #path(entry) {
    const out = [];
    let head = entry.start;
    while (entry.kids.get(head)?.length) {
      const kids = entry.kids.get(head);
      const pick = kids.find((node) => node.key === entry.picked.get(out.length + 1)) ?? kids[0];
      out.push(pick);
      head = pick.key;
    }
    return out;
  }

  /** The statements from the root to `node`, itself included. */
  #ancestry(entry, node) {
    const out = [node];
    for (let prev = toB64u(node.st.prev); prev !== entry.start; prev = toB64u(out[0].st.prev)) {
      out.unshift(entry.nodes.get(prev));
    }
    return out;
  }

  #recent(root) {
    const from = this.#now() - DAY_MS;
    return (this.#arrivals.get(root) ?? []).filter((at) => at > from);
  }

  /** May one more statement of this account be stored now? (The room's limit, not the chain's.) */
  canStore(root) { return this.#held < MAX_HELD && this.#recent(root).length < this.#perDay; }

  /** Check statement `bytes` against what we hold, without storing it. Resolves to
   *  { status: 'invalid' } (malformed, not signed by the key before it, after an `end`),
   *  { status: 'gap', root, n } (a statement before it is missing), { status: 'pending' } (the
   *  `budget` ran out: ask again later), { status: 'known', root, n, key, chain } (held), or
   *  { status: 'new', root, n, key, chain, fork } with `chain` the verified chain up to it and
   *  `fork`: another statement already follows the same `prev`. */
  async preview(bytes, { budget = null } = {}) {
    const st = parseStatement(bytes);
    if (!st) return { status: 'invalid' };
    const [root, hash, start] = [toB64u(st.r), await sha256(bytes), toB64u(await rootHash(st.r))];
    const key = toB64u(hash);
    const entry = this.#roots.get(root);
    const held = entry?.nodes.get(key);
    if (held) {
      const nodes = this.#ancestry(entry, held);
      for (const node of nodes) this.#cache.add(node.hash);
      const bytes = nodes.map((node) => node.bytes);
      const known = await verifyChain(st.r, bytes, { cache: this.#cache });
      return { status: 'known', root, n: st.n, key, chain: known.ok ? known.chain : null };
    }
    const nodes = [];
    for (let prev = toB64u(st.prev); prev !== start;) {
      const node = entry?.nodes.get(prev);
      if (!node) return { status: 'gap', root, n: st.n };
      nodes.unshift(node);
      prev = toB64u(node.st.prev);
    }
    for (const node of nodes) this.#cache.add(node.hash);
    const result = await verifyChain(
      st.r, [...nodes.map((node) => node.bytes), bytes], { cache: this.#cache, budget },
    );
    if (result.pending) return { status: 'pending' };
    if (!result.ok) return { status: 'invalid', why: result.why };
    const fork = !!entry?.kids.get(toB64u(st.prev))?.length;
    return { status: 'new', root, n: st.n, key, chain: result.chain, fork, hash, start };
  }

  /** Check and store statement `bytes` (`load`: one that was stored before: no limits).
   *  Resolves as `preview` does, or { status: 'full' } when the limits stop it. */
  async add(bytes, { budget = null, load = false } = {}) {
    const res = await this.preview(bytes, { budget });
    if (res.status !== 'new') return res;
    if (this.#held >= MAX_HELD || (!load && !this.canStore(res.root))) return { status: 'full' };
    const st = parseStatement(bytes);
    // the account id is worked out before the account is looked up: nothing may happen between
    // the lookup and the store (two statements of a new account at once would make two entries)
    const account = await peerIdOf(st.r);
    let entry = this.#roots.get(res.root);
    if (!entry) {
      const picked = new Map(
        Object.entries(this.#saved[res.root] ?? {}).map(([n, key]) => [Number(n), key]),
      );
      entry = {
        r: st.r, account, start: res.start, nodes: new Map(), kids: new Map(), picked, view: null,
      };
      this.#roots.set(res.root, entry);
    }
    if (entry.nodes.has(res.key)) return { ...res, status: 'known' }; // stored while we waited
    const node = { st, bytes, hash: res.hash, key: res.key, seq: this.#seq++ };
    const prev = toB64u(st.prev);
    const kids = [...(entry.kids.get(prev) ?? []), node];
    entry.nodes.set(node.key, node);
    entry.kids.set(prev, kids);
    if (kids.length > 1 && !entry.picked.has(st.n)) entry.picked.set(st.n, kids[0].key);
    entry.view = null;
    this.#held++;
    if (!load) this.#arrivals.set(res.root, [...this.#recent(res.root), this.#now()]);
    return { ...res, fork: kids.length > 1 };
  }

  /** Store statements that were verified and kept before, in any order (parents first is not
   *  needed: they are taken by number). */
  async load(list) {
    const parsed = list.map((bytes) => ({ bytes, st: parseStatement(bytes) })).filter((x) => x.st);
    parsed.sort((x, y) => x.st.n - y.st.n);
    for (const { bytes } of parsed) await this.add(bytes, { load: true });
  }

  /** The verified chain this room follows for account root `root` (b64u), or null. The object
   *  is what `verifyCertG` takes. */
  async chainOf(root) {
    const entry = this.#roots.get(root);
    const path = entry ? this.#path(entry) : [];
    if (!path.length) return null;
    if (entry.view?.head === path.at(-1).key) return entry.view.chain;
    for (const node of path) this.#cache.add(node.hash);
    const bytes = path.map((node) => node.bytes);
    const result = await verifyChain(entry.r, bytes, { cache: this.#cache });
    entry.view = { head: path.at(-1).key, chain: result.ok ? result.chain : null };
    return entry.view.chain;
  }

  /** How many statements the chain of `root` has here (the generation; 0: none). */
  generation(root) {
    const entry = this.#roots.get(root);
    return entry ? this.#path(entry).length : 0;
  }

  /** Did an `end` statement close this account's chain? */
  ended(root) {
    const entry = this.#roots.get(root);
    const last = entry ? this.#path(entry).at(-1) : null;
    return !!last && last.st.t.every((byte) => byte === 0);
  }

  /** Is the statement with hash `h` (b64u) number `k` on the chain this room follows? */
  onChosen(root, k, h) {
    const entry = this.#roots.get(root);
    return !!entry && this.#path(entry)[k - 1]?.key === h;
  }

  /** Do we hold the statement with this hash, on whichever branch? */
  holds(root, h) { return !!this.#roots.get(root)?.nodes.has(h); }

  /** The statements of the followed chain, as bytes (what a link handshake carries). */
  statements(root) {
    const entry = this.#roots.get(root);
    return entry ? this.#path(entry).map((node) => node.bytes) : [];
  }

  /** The forks we hold: { root, account, n, keys (hashes, first seen first), chosen }. */
  forks() {
    const out = [];
    for (const [root, entry] of this.#roots) {
      for (const kids of entry.kids.values()) {
        if (kids.length < 2) continue;
        const n = kids[0].st.n;
        out.push({
          root, account: entry.account, n, keys: kids.map((node) => node.key),
          chosen: this.#path(entry)[n - 1].key,
        });
      }
    }
    return out;
  }

  /** From which stamp (ms) on is what a device wrote no longer valid, or null while it is? The
   *  device is `d` (b64u) with a certificate of generation `k` (0: the root key's own) whose
   *  statement hash is `h`; `d` null: the root key itself. `0`: the certificate belongs to a
   *  branch this room does not follow. */
  async retiredFrom(root, { d = null, k = 0, h = null } = {}) {
    const chain = await this.chainOf(root);
    if (!chain) return null;
    if (d === null) return rootRetiredAt(chain);
    if (k > chain.statements.length) return null; // not known yet: the caller waits for it
    if (k >= 1 && toB64u(chain.hashes[k - 1]) !== h) return 0;
    return (await retiredBy(fromB64u(d), k, chain))?.ms ?? null;
  }

  /** What to write down so that the first-seen choices survive a restart (null: nothing to say). */
  choices() {
    const out = structuredClone(this.#saved);
    for (const [root, entry] of this.#roots) {
      if (entry.picked.size) out[root] = Object.fromEntries(entry.picked);
    }
    return Object.keys(out).length ? out : null;
  }
}

/** The chains of the accounts that wrote the envelopes `envs`, from the `replace` envelopes among
 *  them (a message of a device of generation 1 or later only verifies against the chain of its
 *  account). A statement that does not check out is left out, and what depends on it with it. */
export async function chainsOfEnvelopes(envs) {
  const chains = new AccountChains({ perDay: Infinity });
  const statements = envs.map((env) => (env?.kind === 'replace' ? statementOf(env.body) : null))
    .filter(Boolean).sort((a, b) => a.n - b.n);
  for (const st of statements) await chains.add(st.bytes, { load: true }).catch(() => {});
  return chains;
}
