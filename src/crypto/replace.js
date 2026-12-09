// Replace the safety code (design section 5.4): the person types the current pair once, on one
// device; the new statement `n+1` is signed with the current account key, names the account key
// of a new safety code and lists in `keep` the devices that stay valid. Devices left out are
// retired by it; the others need nothing. Nothing here touches rooms or the screen, and nothing
// is stored: the caller keeps the statement and the new rendezvous secret in the sync items
// `h:chain` and `h:rv`, in one write.
import { MAX_KEEP, keepList, makeStatement } from './chain.js';
import { openAccount } from './join.js';
import { deriveAccount } from './safety-code.js';

/** The policy of design D20, in the creating client only (the protocol has no cap): this many
 *  replacements are recommended, this many are the most. The refusal and the fresh backup that
 *  go with the maximum switch on when Move (D21) ships; until then they are only said. */
export const REPLACE_RECOMMENDED = 3;
export const REPLACE_MAX = 5;
export const MOVE_SHIPPED = false;

/** What the policy says about the next replacement, given how many were made (statements after
 *  the first). { next, warn: from the 2nd, strong: from the 4th, over: beyond the maximum,
 *  blocked: refused, needsBackup: a fresh backup is due; both only once Move exists }. */
export function replacePolicy(made) {
  const next = made + 1;
  const over = next > REPLACE_MAX;
  return {
    next, warn: next >= 2, strong: next >= 4, over,
    blocked: MOVE_SHIPPED && over, needsBackup: MOVE_SHIPPED && next >= 4,
  };
}

/** Make the next statement. `chain`: the verified chain of the account (see verifyChain);
 *  `current`: { code, passphrase } the person typed (the pair of the latest generation);
 *  `next`: { code, passphrase } of the new safety code (`code` as `makeSafetyCode` gave it);
 *  `keep`: public keys of the devices that stay valid; `ms`: the statement's stamp. Resolves to
 *  { statement, hash, rv, member, generation }; `rv` is the rendezvous secret of the new pair
 *  (where new devices meet from now on). Throws JoinError if the current pair is not the one of
 *  the latest generation (wrong_pair, old_sheet, ended). */
export async function prepareReplace({ chain, current, next, keep, ms }) {
  if (keep.length > MAX_KEEP) throw new Error(`At most ${MAX_KEEP} devices can stay valid`);
  const { account: old, member } = await openAccount({ chain, ...current });
  let fresh = null;
  try {
    fresh = await deriveAccount(next.code, next.passphrase);
    const n = chain.statements.length + 1;
    const made = await makeStatement(old.key, {
      r: chain.r, n, prev: chain.head, t: fresh.key.pub, ms, keep: await keepList(keep),
    });
    return {
      statement: made.bytes, hash: made.hash, rv: fresh.rendezvous.slice(), member, generation: n,
    };
  } finally {
    old.erase();
    fresh?.erase();
  }
}
