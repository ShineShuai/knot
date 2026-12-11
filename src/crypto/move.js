// Move to a new account (design 5.7): the two things that need a key the device does not keep.
//
//   makeAccountSheet  a new account without a device: a root key made in memory signs statement 1
//                     and is erased, so the account exists only as a pair and its proof, and its
//                     id is known (the person writes the sheet down before anything else happens)
//   prepareEnd        the `end` statement of the old account, signed with the old pair: nobody
//                     speaks for that account afterwards
import { keepList, makeEnd, makeStatement, rootHash } from './chain.js';
import { newDeviceKey } from './identity.js';
import { openAccount } from './join.js';
import { deriveAccount } from './safety-code.js';

/** The new account for `code` (as `makeSafetyCode` gave it) and `passphrase` (null: none).
 *  Resolves to { member, statement, proof } (`proof`: the statements, bytes, just the first).
 *  Nothing is stored. */
export async function makeAccountSheet({ code, passphrase, ms = Date.now() }) {
  const { identity: root } = await newDeviceKey();
  const account = await deriveAccount(code, passphrase);
  try {
    const statement = await makeStatement(root, {
      r: root.pub, n: 1, prev: await rootHash(root.pub), t: account.key.pub, ms,
      keep: await keepList([]),
    });
    return { member: root.id, statement: statement.bytes, proof: [statement.bytes] };
  } finally {
    account.erase();
    root.erase();
  }
}

/** Close the account that `chain` (verified, see verifyChain) belongs to, with its current pair
 *  `{ code, passphrase }`. Resolves to { statement, member }. Throws JoinError if the pair is not
 *  the one of the latest generation (wrong_pair, old_sheet, ended). */
export async function prepareEnd({ chain, current, ms }) {
  const { account, member } = await openAccount({ chain, ...current });
  try {
    const end = await makeEnd(account.key, chain, { ms });
    return { statement: end.bytes, member };
  } finally { account.erase(); }
}
