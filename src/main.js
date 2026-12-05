// Entry point: open storage, load identity + settings, mount the UI.
import { iceServersFrom, loadSettings } from './config.js';
import { applyDelegation } from './crypto/delegation.js';
import { loadIdentity } from './crypto/identity.js';
import { commitJoin } from './crypto/join.js';
import { commitProtect } from './crypto/protect.js';
import { IdbKV } from './store/kv.js';
import { rankStun } from './net/ice-probe.js';
import { BrokerHealth } from './net/broker-health.js';
import { holdInstance } from './store/instance-lock.js';
import { FolderBackup } from './store/folder.js';
import { keepStorage } from './store/persist.js';
import { noteLoss } from './store/trace.js';
import { watchErrors } from './ui/diagnostics.js';
import { AppModel } from './app.js';
import { UpdateWatcher } from './update.js';
import { watchWake } from './wake.js';
import { h } from './ui/dom.js';
import { setLanguage, t } from './ui/i18n.js';
import { mountUi } from './ui/view.js';

const stage = (name) => window.knotStage?.(name); // see boot-guard.js

async function boot() {
  stage('storage');
  watchErrors();
  const root = document.getElementById('app');
  const kv = new IdbKV();
  const settings = await loadSettings(kv);
  stage('other tabs');
  setLanguage(settings.language);
  // Before the identity is read: a first run in two tabs would make two identities.
  if (!(await holdInstance())) {
    window.knotBooted?.();
    root.replaceChildren(h('main', { class: 'instance-open' }, h('h1', {}, t('instanceTitle')),
      h('p', {}, t('instanceText')),
      h('button', { class: 'primary', onclick: () => location.reload() }, t('instanceRetry'))));
    return;
  }
  stage('identity');
  await commitProtect(kv); // finishes a Protect or a Join that the page left half done
  await commitJoin(kv);
  const identity = await applyDelegation(await loadIdentity(kv), kv);

  const folder = new FolderBackup({ kv }); // a folder picked on an earlier visit, if any
  await folder.load().catch(() => {});
  kv.onWrite = (key) => folder.markDirty(key);
  const brokerHealth = new BrokerHealth();
  let rankedStun = null; // filled in the background; new links then use the fastest servers
  const model = new AppModel(
    {
      kv, identity, settings, iceServers: () => iceServersFrom(settings, rankedStun),
      brokerHealth,
    },
  );
  stage('rooms');
  await model.load({ progress: (what) => stage(`rooms: ${what}`) });
  stage('screen');
  const updates = new UpdateWatcher({
    running: document.querySelector('meta[name="build"]')?.content,
  });
  const ui = mountUi(root, model, { updates, folder });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') folder.flush();
  });
  window.addEventListener('pagehide', () => folder.flush());
  window.knotBooted?.();
  kv.onClosed = () => noteLoss(kv).catch(() => {}); // wiped under us? say so in diagnostics
  updates.start();
  watchWake(() => model.wake());

  // Deep links: #r=<room secret> joins a room, #c=<pairing code> opens the join dialog.
  const hash = location.hash.slice(1);
  if (hash) {
    history.replaceState(null, '', location.pathname + location.search);
    ui.openJoin(hash.startsWith('c=') ? hash.slice(2) : `#${hash}`);
  }

  brokerHealth.start(() => (settings.brokersEnabled ? settings.brokers : []));
  // Ask the browser to keep our data; it decides by its own rules, and some want a click.
  window.addEventListener('pointerdown', () => keepStorage(), { once: true });
  rankStun(settings.stunServers).then((r) => { if (r.length) rankedStun = r.map((x) => x.url); });
  if ('serviceWorker' in navigator && isSecureContext) navigator.serviceWorker.register(
    'sw.js',
  ).catch(() => {});
}

boot().catch((err) => {
  console.error(err);
  if (window.knotFail) window.knotFail(err);
  else document.getElementById('app').textContent = `Could not start: ${err.message}`;
});
