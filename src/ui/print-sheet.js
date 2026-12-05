// The safety sheet on paper. A block that only a printer shows (css/app.css hides it on screen
// and hides everything else while printing); it is added for the print and taken away after.
import { encodeQr, qrPath } from '../qr/qr.js';
import { h, qrSvg } from './dom.js';
import { t } from './i18n.js';

/** Print the sheet: `code` (null: the proof alone), the account's `member` id, the `proof`
 *  (statements as text), and whether a `passphrase` was set (it is never printed). */
export function printSheet({ code, member, proof, passphrase = true, when = new Date() }) {
  const text = proof.join('\n');
  const day = when.toISOString().slice(0, 10);
  let qr = null;
  try {
    const matrix = encodeQr(text, 'L');
    qr = qrSvg(qrPath(matrix, 4), matrix.size, '');
  } catch { /* too long for a code: the text is on the sheet anyway */ }
  const node = h('section', { class: 'print-sheet' },
    h('h1', {}, t('protectPrintHeading')),
    h('p', {}, `${t('protectAccountLine', { id: member.slice(0, 6) })} · ${day}`),
    code && h('p', { class: 'print-label' }, t('protectCode')),
    code && h('p', { class: 'print-code' }, code),
    h('p', { class: 'print-label' }, t('protectProof')),
    h('p', { class: 'print-proof' }, text),
    qr,
    code && h('p', {}, passphrase ? t('protectPassNote') : t('protectNoPassNote')),
    h('p', {}, t('protectPrintKeep')));
  (document.body ?? document).append(node);
  const done = () => {
    node.remove();
    window.removeEventListener?.('afterprint', done);
  };
  window.addEventListener?.('afterprint', done);
  window.print();
  return node;
}
