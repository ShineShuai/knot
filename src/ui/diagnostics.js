// A plain-text report for when something works in one browser and not in another (Safari!):
// what the browser supports, how each room's links look, the brokers, and the last errors
// the page hit. Copied from Settings > Diagnostics; contains no message text or keys.
import { PROTOCOL, VERSION } from '../version.js';
import { buildInfo, versionDetail } from '../build.js';
import { storageState } from '../store/persist.js';
import { traceLines } from '../store/trace.js';

const MAX_ENTRIES = 30;
const entries = [];

/** Remember an error (kept in memory only) for the report. */
export function record(where, err) {
  const text = String(err?.stack?.split('\n')[0] || err?.message || err).slice(0, 200);
  entries.push(`${new Date().toISOString().slice(11, 19)} ${where}: ${text}`);
  if (entries.length > MAX_ENTRIES) entries.shift();
}
export const recorded = () => [...entries];

/** Record uncaught errors and rejected promises of the page. */
export function watchErrors(target = globalThis) {
  target.addEventListener?.('error', (e) => record('error', e.error ?? e.message));
  target.addEventListener?.('unhandledrejection', (e) => record('rejection', e.reason));
}

const yes = (ok) => (ok ? 'yes' : 'NO');
const attempt = async (fn) => {
  try { return await fn(); } catch (err) { return `failed (${err.name})`; }
};

/** What this browser can do, as lines. `env` is the global scope (a fake in tests). */
export async function featureLines(env = globalThis, kv = null) {
  const subtle = env.crypto?.subtle;
  const key = (alg, usages) => attempt(async () => {
    await subtle.generateKey(alg, false, usages);
    return 'yes';
  });
  const canvas = async () => {
    if (typeof env.OffscreenCanvas === 'undefined') return 'no OffscreenCanvas';
    const c = new env.OffscreenCanvas(8, 8);
    c.getContext('2d').fillRect(0, 0, 8, 8);
    const types = [];
    for (const type of ['image/webp', 'image/jpeg']) {
      const blob = await c.convertToBlob({ type }).catch(() => null);
      types.push(`${type}->${blob?.type || 'fails'}`);
    }
    return types.join(' ');
  };
  const store = async () => {
    await kv.put('diag', new Uint8Array([1, 2, 3]).buffer);
    const back = await kv.get('diag');
    await kv.delete('diag');
    return back?.byteLength === 3 ? 'yes' : 'wrong data back';
  };
  const ed = subtle ? await key('Ed25519', ['sign', 'verify']) : 'NO';
  const x = subtle ? await key({ name: 'X25519' }, ['deriveBits']) : 'NO';
  const rows = [
    ['secure context', yes(env.isSecureContext)],
    ['WebRTC', yes(env.RTCPeerConnection)],
    ['WebCrypto Ed25519', ed],
    ['WebCrypto X25519', x],
    // LEGACY-CURVES
    ['Curve25519 used', ed === 'yes' && x === 'yes' ? 'WebCrypto' : 'JS fallback (slower)'],
    ['createImageBitmap', yes(typeof env.createImageBitmap === 'function')],
    ['image encoding', await attempt(canvas)],
    ['IndexedDB buffers', kv ? await attempt(store) : 'n/a'],
    ['IntersectionObserver', yes(env.IntersectionObserver)],
    ['camera and microphone', yes(env.navigator?.mediaDevices?.getUserMedia)],
    ['screen sharing', yes(env.navigator?.mediaDevices?.getDisplayMedia)],
    ['notifications', yes(env.Notification)],
    ['service worker', yes(env.navigator?.serviceWorker)],
  ];
  const kept = await storageState(env.navigator?.storage);
  rows.push(['persistent storage', kept.supported ? (kept.persisted ? 'granted' : 'not granted')
    : 'unsupported']);
  return rows.map(([name, value]) => `${name}: ${value}`);
}

const pct = (x) => (x == null ? '?' : `${Math.round(x * 100)}%`);
const ms = (x) => (x == null ? '?' : `${Math.round(x * 1000)} ms`);
const kbit = (x) => (x == null ? '?' : `${Math.round(x / 1000)}k`);
const frame = (x) => (x?.w ? `${x.w}x${x.h}@${x.fps == null ? '?' : Math.round(x.fps)}` : '?');

/** One line per call connection: what we send, what we measured, what each side asked for.
 *  (Quality problems in a call are about timing and numbers: copy these when one is reported.) */
export function callLines(room) {
  if (!room.call?.joined) return [];
  return room.call.quality().map((r) => {
    const { send, recv } = r;
    return [
      `call ${r.id.slice(0, 6)} ${r.state}`,
      r.kind ? `${r.kind} rung ${r.rung}/${r.top} (proven ${r.level})` : 'no video',
      `shown to them at ${r.demand ?? '?'} px, theirs at ${r.want ?? '?'} px`,
      r.paused && 'VIDEO PAUSED for the network',
      r.pausedByPeer && 'they paused their video for the network',
      send ? `send ${send.kbps ?? '?'}k ${frame(send)} loss ${pct(send.loss)} rtt ${ms(send.rtt)}`
        + ` limit ${send.limit ?? '?'} estimate ${kbit(send.available)}` : 'no statistics yet',
      recv && `recv ${frame(recv)} freezes ${recv.freezes ?? '?'}`,
    ].filter(Boolean).join(' | ');
  });
}

/** Why a room may look empty: what it refused, and what that usually means. */
const DROP_HINTS = {
  'author not in member list': 'their admission is not in this copy of the member list yet; it is '
    + 'asked for over direct links and the brokers (are the brokers reachable?); if it stays, '
    + 'the owner, or a member who has the whole list, has to be online',
  'invalid or forged': 'signature, size or format is wrong: a clock more than 10 minutes off, or '
    + 'a different app version',
  'device was unlinked': 'a device that was unlinked still writes',
  'retired key': 'a device that a later replacement of the safety code no longer keeps (or that '
    + 'the account ended) still writes',
  'conflicting replacement': 'their replacement of the safety code conflicts with another one that '
    + 'this room saw first; it follows that one',
  'chain not known yet': 'their replacements of the safety code are not in this copy yet; they are '
    + 'asked for over direct links and the brokers',
  'too many replacements': 'an account made more replacements of the safety code in a day than '
    + 'a room stores',
  'author was removed': 'they were removed from the room',
  'not allowed': 'an edit or delete of somebody else\'s message',
};

export function dropLines(room, now = Date.now()) {
  const out = Object.entries(room.dropped ?? {}).map(([reason, { n, last }]) => {
    const ago = last ? `, last ${Math.round((now - last.at) / 1000)} s ago` : '';
    const hint = DROP_HINTS[reason] ? ` (${DROP_HINTS[reason]})` : '';
    const by = last?.by ? `, author ${last.by.slice(0, 6)} ${last.name ?? ''}`.trimEnd() : '';
    return `  refused ${n}x: ${reason}${ago}${by}${hint}`;
  });
  if (room.pendingCount) out.push(`  ${room.pendingCount} message(s) wait for the member list`);
  if (room.parkedCount) out.push(`  ${room.parkedCount} message(s) wait for a replacement chain`);
  for (const { member, n } of room.forks ?? []) {
    const who = member.slice(0, 6);
    out.push(`  conflicting replacement ${n} of account ${who}: the first seen counts`);
  }
  return out;
}

/** The member list as this copy knows it: compare `head` between two devices. A gap means a
 *  link is missing that only the owner (or a member who was given it) can supply. */
export function rosterLines(room) {
  const r = room.roster;
  if (!r) return [];
  const head = r.head ? r.head.split('-').slice(0, 2).join('-') : 'none';
  const forks = r.forks ? `, ${r.forks} refused as fork` : '';
  const size = `${r.members.size + 1} member(s), ${r.chain.length} change(s)`;
  const out = [`  member list: ${size}, head ${head}${forks}`];
  const who = (id) => `${id.slice(0, 6)} ${room.nameOf(id)}`;
  out.push(`  owner ${who(r.owner)} (${room.ownerOnline ? 'online' : 'offline'}); `
    + `you ${room.identity.member.slice(0, 6)}${room.unadmitted ? ' (NOT in the list)' : ''}`);
  out.push(`  members: ${[...r.members.keys()].map(who).join(', ') || 'none besides the owner'}`);
  if (r.gap) out.push(`  member list gap: ${r.gap} change(s) wait for a missing earlier one`);
  return out;
}

/** Which app each member online runs, and whether it speaks an older or newer protocol. */
export function appLines(room) {
  const seen = [...room.members.values()].filter((m) => m.pv);
  if (!seen.length) return [];
  const gap = (pv) => (pv < PROTOCOL ? ' (older)' : pv > PROTOCOL ? ' (newer)' : '');
  return [`  apps seen: ${seen.map((m) => `${m.app ?? '?'} p${m.pv}${gap(m.pv)}`).join(', ')}`];
}

/** Who this report is from: the account, this device and its role, how many devices there are. */
export function accountLine(model) {
  const rows = model.deviceRows();
  const self = rows.find((r) => r.self);
  return `account ${model.identity.member.slice(0, 6)} | device ${self?.alias || 'unnamed'} `
    + `${(self?.pub ?? '').slice(0, 6)} | ${self?.original ? 'original' : 'linked'} | `
    + `${rows.length} device${rows.length === 1 ? '' : 's'}`;
}

/** The whole report. */
export async function diagnosticsReport(model, env = globalThis) {
  const build = buildInfo(env.document ?? null);
  const lines = [`knot ${versionDetail(VERSION, build)}`,
    env.navigator?.userAgent ?? 'unknown browser',
    `address: ${env.location ? env.location.origin + env.location.pathname : 'unknown'}`,
    accountLine(model), '',
    ...(await featureLines(env, model.kv)), ...(await traceLines(model.kv)), ''];
  for (const room of model.rooms.values()) {
    const peers = room.peerList.map(
      (p) => [p.state + (p.via ? `/${p.via}` : ''), p.limited && `rate-limited x${p.limited}`]
        .filter(Boolean).join(' '),
    );
    const b = room.brokerStatus ?? {};
    lines.push(`room ${room.id.slice(0, 6)}: peers [${peers.join(', ')}]`
      + ` brokers ${b.connected ?? '?'}/${b.total ?? '?'}`);
    const links = room.peerList.filter((p) => p.state === 'p2p' && p.member).map(
      (p) => `${p.member.slice(0, 6)}${p.synced === false ? ' NOT synced' : ''}`,
    );
    if (links.length) lines.push(`  direct links to: ${links.join(', ')}`);
    lines.push(...rosterLines(room), ...appLines(room), ...dropLines(room),
      ...callLines(room));
  }
  for (const f of model.loadErrors ?? []) {
    lines.push(`room "${f.label}" could not be opened: ${f.message}`);
  }
  const rows = model.brokerHealth?.rows(model.settings.brokers) ?? [];
  for (const r of rows) {
    lines.push(`broker ${r.url}: ${r.ok === null ? 'not checked' : r.ok ? `${r.ms} ms`
      : `down (${r.error})`}`);
  }
  lines.push('', 'recent errors:', ...(entries.length ? entries : ['none']));
  return lines.join('\n');
}
