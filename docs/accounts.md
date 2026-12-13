# The account chain

`src/crypto/chain.js` (the formats and checks) and `src/chat/account-chains.js` (what a room
holds). Rooms read chains, `replace` envelopes and certificates of generation >= 1; nothing
creates them yet (Protect, Replace and Join come later). The design behind it is in the accounts
design document.

An account has a **root key**; the account id is its hash (`peerIdOf`). A **statement** says
"from now on the account key `t` speaks for the account". Each statement is signed by the key
before it (the root key for the first), so the statements form a chain from the root key.

## Statement (canonical binary)

`r` root key (32) · `n` (u16, from 1) · `prev` (32: the hash of statement n-1, or of `r` for
n=1) · `t` new account key (32; all zeros in an **end** statement: nobody speaks afterwards) ·
`ms` (u64, the signer's stamp) · count (u8, at most 16) · `keep` entries (16 bytes each, sorted,
unique: the first 16 bytes of SHA-256 of a device key) · `sig` (64, by the previous key over
`"knot/stmt1"` and everything before `sig`). The statement's hash is SHA-256 of all of it.
About 171 bytes plus 16 per kept device. There is no maximum length of a chain in the protocol.

## Certificates

Generation 0 is as before (`delegation.js`): signed by the root key. Generation k >= 1:
`{ r, d, n, ms, g: { k, h }, sig }`, signed by the key of statement k over `"knot/device2"`,
`r`, `d`, `k`, `h`, the name (length-prefixed) and `ms`; `h` is the hash of statement k. A
certificate is valid under a chain if `h` is the hash of that statement in the chain and the
signature is by that statement's key.

## Which devices stay valid

A certificate of generation k stays valid while **every later statement keeps the device** (its
16-byte hash is in `keep`). The first later statement that does not keep it, or an `end`
statement, retires it: `retiredBy` returns that statement and its `ms`. What a retired device
wrote with a stamp below `ms` still counts; later does not (the room applies this, as for an
unlink). Generation 0 certificates are retired the same way, and the root key's own signatures
count only below the stamp of statement 1 (`rootRetiredAt`).

## Cost

Every statement is checked once: a hash that was verified is remembered (`ChainCache`), and a
peer may make us check at most 64 new statements a minute (`VerifyBudget`); beyond that
`verifyChain` answers `pending` and the work continues later. A made-up chain burns only its
own peer's budget. Two statements on one `prev` are a fork (`isFork`); a room keeps the first it
saw and says so.

## In a room

**The `replace` envelope.** One statement, base64url, in `body.s`. It is written by a device of
the account (its author is the account's member id, which is the hash of `r`), kept forever like
an `unlink`, not shown, and offered by history sync even when it is older than the other side's
window. A room accepts it if the author is a member (an open room: always), the account has not
had `statementsPerDay` (8) statements stored in 24 hours, and the statement follows what the room
holds. A statement whose predecessor is missing is held and the others are asked.

**Certificates of generation >= 1.** A message carries `cert.g = { k, h }`. It counts if statement
`k` of the chain the room follows has hash `h`. If the room lacks that chain, the message is
held (at most 50 per account, 200 in all, 10 minutes) and the room sends `{ t: 'chain?', r, n }`
(the root key and how many statements it has) on direct links and over the brokers; a device
that has more answers with `{ t: 'chain', es: [replace envelopes] }`. A link handshake
(`{ t: 'cert', cert, chain }`) carries the statements for the sender's certificate, so the link
is known as the account's device at once; they are checked, not stored.

**Which devices are retired.** A device is retired by the first later statement that does not
keep it (generation 0 devices too), by the end of the account, and the root key by statement 1.
What it wrote with a stamp below that statement's `ms` stays, the rest is refused ("retired
key"), and what the room already holds from it with a later stamp is removed when the statement
arrives (member changes, rules and the statements themselves stay). A retired device's links are
closed, and a retired device does not publish. An `unlink` written by a device that was retired
by its stamp counts for nothing, in whatever order they arrive.

**Forks.** Two statements on one `prev`: the room follows the first it saw, keeps both and
says so (`room.forks`, the `fork` event, the diagnostics). The choice is written down
(`forks:<room>`) because arrival order is lost with a restart. Messages of a device certified
by the other branch are refused ("conflicting replacement").

**Cost.** Each peer has its own budget (`chainChecksPerMinute`, `chainChecksBurst`); when it is
used up the statement is held and tried again after two seconds.

**Not yet.** The "late, old key" label, presence and the join lobby reading certificates of
generation >= 1, and a device list that follows the chain.

## Protect (an account's first statement)

`src/crypto/safety-code.js` writes and reads the safety code (a version digit, 26 base32
characters, 2 check characters, shown in groups of four) and makes the account key from it and
the person's own passphrase (null: none): PBKDF2-SHA-256 (600,000 rounds for version 1, a table in
the code, never read from a sheet), then HKDF for the key and for the rendezvous secret. The
passphrase is read as NFKC, lowercase, trimmed, spaces made one, at least 8 code points.

`src/crypto/protect.js` and `AppModel.protectAccount` protect an account on its original device:
statement 1 is signed by the device's own key (the account id) and keeps the ticked linked
devices; the device gets a key of its own with a certificate of generation 1 under the account
key; the stored identity is replaced (that erases the root key from the store) and the in-memory
root key is let go of. The steps are written down in one record (`protect`) first and finished at
the next start (`commitProtect` in `main.js`), so a page that goes away half way leaves the device
either as it was or protected. The code is shown once and kept nowhere; neither are the
passphrase, the seed or the account key. The device restarts: its rooms then publish the
statement (`Room.publishChain`, also for rooms joined later).

Protect waits until every device kept reports protocol level `REPLACE_LEVEL` (6), which this
version does (`PROTOCOL` is 6): a device kept on an older version has to be updated first.

`makeEnd` (chain.js) makes the `end` statement; nothing in the app uses it before the move flow.

## Protect, as the person sees it

The devices page of an original device has a "Protect your account" section (`ui/settings-devices.js`);
its button opens the dialog in `ui/protect-flow.js`:

1. **The dialog.** What Protect does; the passphrase typed twice (hidden, never capitalised or
   corrected by the keyboard) with an advisory meter (`passphraseHint`: easy to guess, fine, good;
   never a rule beyond the 8 characters); a box for no passphrase, which asks once more with a
   warning; the other devices to keep, all ticked (an unticked one is switched off for good by
   statement 1); and, while a device to keep is old or not yet heard from, the reason and a
   disabled button. The button is off for the whole page while this build itself is too old.
2. **The sheet.** After `protectAccount` the dialog shows the safety code (large, with a copy
   button), the account id, the proof (copy button and QR code) and a Print button. The code is
   shown once and kept nowhere; closing the sheet before the box "I have saved the safety code"
   is ticked asks first, and the device restarts when it closes, because the key it held is gone.
   Printing adds a block that only a printer shows (`ui/print-sheet.js`, `@media print` in
   `css/app.css`) and removes it afterwards; the passphrase is never printed.
3. **Afterwards.** The page of a protected account says so, lists its devices (no original
   device), says how to add a device, offers the proof to copy or print again (no code) and
   Check my sheet, and lets this device leave the account.
4. **The bar** (`ui/protect-bar.js`) asks again on an original device that has a room, unless
   "Later" was pressed in the last week, and only where this build can protect.

The protocol level Protect needs can be lowered for tests (`opts.protectLevel`); the app never
does.

## Join (the local half)

`src/crypto/join.js` and `AppModel.joinAccount`: on a device that has no account of its own (no
certificate, no rooms, no linked devices) the person types the safety code and passphrase and
gives the proof (`parseProof`: statements as base64url, one to a line). `previewJoin` is the typing
check: it derives the account key, finds it in the proof and says which account and generation it
speaks for (`{ member, generation }`), or why not (`JoinError`: `bad_proof` for a proof that is not
a chain of one account, `wrong_pair` for a key the proof does not name, `old_sheet` for the key of
an earlier generation, `ended` for a closed account). `joinAccount` then makes a device key,
certifies it with the account key for that generation, erases the account key and writes one
record (`join`) that the next start finishes (`commitJoin` in `main.js`), as Protect does.

Only the latest generation joins: a later statement replaced the earlier key and its `keep` list
names only devices that existed, so a device certified by an older generation would be retired at
once. The device also keeps the rendezvous secret that the pair makes (in the `delegate` record;
Protect keeps it too), the channel on which a new device and the devices that are online will
meet (see the next section). Until a device answers there, the device has nothing to show:
`AppModel.awaitingGrant` (the `awaiting` field of its `delegate` record) and `joinStatus`.

## Join (the network half): the rendezvous channel

`src/crypto/rendezvous.js` (the messages, pure functions), `src/chat/rendezvous.js` (the broker
side), `AppModel` (`#syncRendezvous`). The rendezvous secret names a broker channel (no room, no
links: like the owner lobby it carries two messages and nothing else). Every device of a protected
account listens on it (`RendezvousDesk`); a device that joined and has nothing yet calls on it
(`RendezvousSeek`, now, after 1.5 s, 4 s and then every 20 s, so an answering device may come online
hours later).

- **hello** (new device, to all): its certificate, the statements it holds, a one-time key for the
  answer, signed with its device key. `readHello` checks the signature, the certificate against the
  chain it carries, and that it is not older than 10 minutes.
- **decide** (answering device): both chains must be of one branch; the answering device must not be
  retired under the later one; a new device that the later chain retires gets `stale` (a statement
  made after the sheet it typed replaced it; a statement keeps only devices that existed before it),
  else `grant`. A flood of hellos is cut by a budget (30 a minute) before any signature is checked.
- **answer** (one device, to the new one only): sealed to the one-time key, signed by the answering
  device, whose certificate the new device checks against the chain inside the answer, which must
  extend the one it typed. It carries the working secret (`grant`) or none (`stale`: the new device
  is told, `joinStatus` is `replaced`, and it leaves and joins again with the new sheet). The
  working secret is made on the spot if the account has none yet (a lone protected device).

After a grant the new device holds the working secret (`c:devices`), opens the working channel and
gets the rooms, settings and aliases there, as any linked device does (`Room.publishChain` in that
channel too, so the others can tell its certificate of generation >= 1 belongs to the account).
Several devices may answer; the first answer counts, the others change nothing (`j:` is written
once).

**Shared items** (`chat/device-sync.js`): `h:rv` (the rendezvous secret) and `h:chain` (the
statements; a longer list replaces a shorter one, never the other way) are shared by every protected
device, so that a device linked before Protect can answer too. `d:<device key>` names the new device
(and a protected device names itself, since it has a key of its own); `j:<device key>` marks a
joined device, once.

**"A device joined your account"** (D14): the answering device and every other device show a bar
(`ui/view.js`, `joinedBar`) until "That was me"; with one device it also offers "Remove this
device".
A device does not announce what joined before it did (the stamp of `j:` against its own certificate)
nor itself. The notice is kept in `joined` and goes when the device is removed.

## Join and Check my sheet, as the person sees them

`ui/join-flow.js`; `AppModel.canJoin`, `previewJoin`, `joinAccount`, `checkSheet`, `joinStatus`.

1. **Where.** The devices page of a device that is not linked has a "Join my account" section; so
   does the empty stage ("Is your account protected by a safety code?"). Only a device with
   nothing of its own can join (`canJoin`: no certificate, no rooms, no linked devices); any other
   is told so in the section, with what to do (a browser profile without knot data, or clearing
   the data of this site, which deletes its rooms), and gets no button.
2. **The dialog.** The safety code and the passphrase (hidden, never corrected by the keyboard; a
   box for an account without one), the proof (paste or scan its QR code: `kit.codeInput`), the
   name of this device, and Check. The check (`previewJoin`) says "This joins account a1b2c3,
   generation 2. Correct?" and only then is Join enabled; anything typed afterwards withdraws the
   yes. A mistake gets its own sentence (`joinErr_<code>`): not a safety code, a typo in the code
   (its check characters), a newer code version, a passphrase under 8 characters, a pair that does
   not belong to the account (a typo or a wrong passphrase), a sheet that a newer one replaced, a
   closed account, a proof that is not a chain. Join asks once more, then `joinAccount` (the
   device restarts). The typed pair is emptied when the dialog closes.
3. **Waiting.** After the restart a device that has nothing (`awaitingGrant`) shows a waiting
   screen in the stage, and a section on its devices page, until a device of the account lets it
   in: connecting or waiting ("Open knot on a device you already use and keep it open"), offline
   (no broker is on, with a button to the network settings), replaced (a newer sheet replaced the
   one typed: take this device out of the account and join again), and a short notice when it was
   let in. `joinStatus` and the event `join` drive it.
4. **Check my sheet.** On the page of a protected account: type the code and passphrase of a
   sheet you keep; `checkSheet` checks them against the chain this device holds and says "This
   sheet matches account a1b2c3 (generation 2)" or the same sentences as above. Nothing is
   stored, and the typed pair is emptied when the dialog closes.

## Replace the safety code (S2c-4)

`crypto/replace.js` (the statement; pure), `AppModel.replaceAccount`, `ui/replace-flow.js`.

- **What it does.** One typing, on one device of the account (a device linked before Protect
  works too): the current code and passphrase. The new statement `n+1` is signed with that
  account key, names the account key of a new code, and lists in `keep` the devices that stay
  valid: this device always (a device that retires itself in the statement it publishes could not
  publish it), the others only if ticked (they start unticked). Every device kept must report
  protocol level `REPLACE_LEVEL`, as for Protect. The pair that is typed must be the one of the
  latest generation: `wrong_pair`, `old_sheet` or `ended` otherwise, and nothing changes.
- **What is stored.** One write of the sync items `h:chain` (the old statements and the new one)
  and `h:rv` (the rendezvous secret of the new pair), with `d:<key> = null` for each device left
  out. The other devices of the account get all of it by the sync; no one types anything. The
  statement goes into every room (`Room.publishChain`) and into the device channel. The stamp
  is above everything seen in the rooms, so what a retired device wrote before it still counts.
- **The new channel.** `#rendezvousSecrets` prefers the shared `h:rv`, so every device moves to the
  rendezvous channel of the new pair; a new device with the new sheet meets them there. `h:rv` is
  then a list: the new secret first, then those of the last three sheets (`CHANNELS_MAX` 4). The
  devices go on listening on those channels, but only to say "replaced" (`RendezvousDesk`
  `staleOnly`: a call there is answered with `stale` and never with the working secret), so a
  person who types an old sheet on a new device is told, and does not wait for ever. A sheet older
  than three replacements is no longer listened for (the waiting screen still says to check that
  the sheet is the newest).
- **Devices left out** hear `d:<own key> = null` and start over as a device of their own (as
  after Remove); a device that never meets another one still has its certificate refused by the
  rooms, which hold the statement.
- **The policy (D20)**, in the creating client only: `replacePolicy(made)`. Warnings from the 2nd
  replacement (3 recommended), stronger from the 4th, and "beyond the maximum" (5) from the 6th;
  from the 4th a bar stays on every device (`ui/view.js`, `replacedBar`). Since Move exists
  (`MOVE_SHIPPED`) the 4th replacement and later need a backup file saved in the last day, and a
  6th is refused: the dialog points to Move.
- **The screens.** A "Replace the safety code" section on the page of a protected account, with
  the policy sentence and the gate; the dialog (the current pair, the new passphrase typed twice
  with the meter or none after a warning, the devices to keep, the notes) and the new sheet
  (`ProtectFlow.sheet`, no restart, with a paragraph to destroy the old sheet). The typed pair is
  emptied when the dialog closes.

## The working secret changes (S2c-5)

`crypto/channel-grant.js` (pure), `AppModel` (`#maybeRotate`, `#applyGrants`), the sync items `b:`
and `w:`. Design D10 and section 6.

- **Why not a broadcast.** A new secret sent as one frame is lost by a device that is closed at
  the time, and a plain item would give it to the device that was just removed. So each device
  that stays gets it as a **sealed grant**, and the item stays where the device finds it when it
  next meets any other device (over a room link as well as the working channel).
- **Box key** (`b:<device key>` = `{ k, g }`): each device keeps an X25519 key pair (`boxkey` in
  its store) and announces the public half signed by its device key, so that no other device can
  put its own key in its place. Announced at every start; an older version never does.
- **Grant** (`w:<to>:<from>` = `{ n, box, sig }`): the secret sealed to the box key of `to`, number
  `n` of the rotation, signed by the device `from` that rotated. It is taken only if `from` is
  still a device of ours (its `d:` item is a name, not null) and the signature and the seal
  check out. Items are keyed by both devices so that a device sees every rotation made for it.
- **Which secret.** `betterChannel`: the highest number, and at one number the lower hash. Two
  devices that rotate at about the same time therefore end on the same secret, as every device
  that stays gets both grants. The secret in use is `channel` in the store (`n >= 1`); the shared
  `c:devices` item stays the secret number 0 and is never the carrier of a changed one.
- **When.** A device that removes another (`unlinkDevice`), replaces the code (`replaceAccount`;
  the devices left out are not asked) or protects the account (`protectAccount`; done by the
  restarted device) writes the job `rotate` = `{ to: [device keys] }` in its store, and
  `#maybeRotate` runs it as soon as every device in `to` that is still ours has announced a box
  key; at start and when a `b:` or `d:` item arrives. If one has not, nothing changes (a device
  that cannot receive the new secret would be left behind), the devices page says which device
  to open (`rotationWaiting`), and the job stays across restarts.
- **Order.** The rotating device saves the new secret first, writes the grants, waits for the
  frames to leave, and then moves its own working channel; a restart in between goes on from the
  saved secret and rotates again.
- **A device that joins later** is given the secret as it is now (the rendezvous answer carries
  `n`), and keeps it in its store, not as an item.
- **What is dropped.** Items cannot be deleted, so what is no longer needed gets the value `null`
  (`b:` and `w:` accept it; the mark `j:` stays). A device that is removed or leaves: its box key
  and the grants to it and from it, written by whoever sees it go (`#tombstones`; the remover
  writes them in the same write as the removal). A device's own grants of a number below the one
  it uses: nobody else can open them and a higher number always wins (`#dropUsedGrants`, after it
  applied or made a rotation). The highest-number grants stay until a later rotation passes them.
- **What is not covered.** A device that leaves by itself (`leaveLink`) does not cause one; a
  recovery code carries the channel of the day it was made; a device that missed the change and
  shares no room with the others finds nobody on the old channel and has to join again.

## Change the keys of the rooms (S3)

`chat/roster.js` (`rekey`), `chat/envelope.js` (`rekeyBody`, `REKEY_REQUEST`), `OwnerDesk.rekey`,
`Room.rekey`, `requestRekey` and `rekeyRequests`, `AppModel.unlinkDevice(pub, { keys })`,
`rekeyOwnedRooms`, `askRekeys`, `ui/remove-device.js`. Design D16, D17 and section 7.

- **The envelope.** `rekey { epoch: { n, commit }, prev }`, owner-signed, in the roster chain: the
  same epoch rule as after a `revoke` (the number counts up by one, from either kind), no member
  added or removed, the recovery code stale. The owner hands the new secret to the members over
  their links as after a removal. Old versions do not know the kind (see security.md).
- **The request.** `rekey-request` is not an admin kind: any member's device may send one (body
  `{}`), it changes nothing by itself, and the room shows it as a quiet line with a button for the
  owner ("Change the keys now"). It counts as open until the next `rekey` or `revoke` that
  announces an epoch; a member shows as one request however often they ask.
- **In Remove.** Unlinking a device opens a dialog (`ui/remove-device.js`) that says what the
  device keeps: the room keys it already has, so it can read new messages in a room until that
  room's keys change. A box, on by default, changes the keys of the rooms we own now and asks the
  owners of the others: one request, at most once a day per room (`rekeyAsked` in the store). The
  working secret is rotated first (S2c-5), then the room keys.

## Move to a new account (S4)

`crypto/move.js` (`makeAccountSheet`, `prepareEnd`), `AppModel` (`makeMoveAccount`, `moveAway`,
`resetDevice`, `moveState`, `moveToRestore`, `finishMove`, `accountEnded`), `ui/move-flow.js`,
`store/backup.js` (`restore`), `Room` (`admitMember`, `rejoinFrom`). Design D21 and section 5.7.

- **When.** The replacements are used up (a 6th is refused, and the 4th and later need a backup
  file saved in the last day: `replacePolicy`, `MOVE_SHIPPED`), a fresh start after a compromise,
  or any time. It needs the current code and passphrase: with them lost there is no Move.
- **The wizard** (one dialog, nothing irreversible before step 4): 1 the current pair, checked
  (`checkSheet`); 2 the passphrase of the new account; 3 the new sheet (the code is made then and
  shown once; it must be written down); 4 hand over and close; 5 a backup file, saved and read
  back; 6 reset. What the steps hold lives in the dialog and goes when it closes.
- **The new account has no device.** `makeAccountSheet` makes a root key in memory, signs statement
  1 (it keeps nobody) and erases the key; the account is a pair plus its proof, and its id is known
  at once.
- **Hand over and close** (`moveAway`). The pair is checked first. Then, for every room we own:
  `admit` the new id, then `transfer` the room to it; a room that fails stops the Move before
  anything is closed (try again, or go on and take the room back later with its owner recovery
  code). Then the `end` statement, signed with the old pair, goes to every room and to the other
  devices (`h:chain`): from its stamp on the old account's devices cannot write (the stamp is above
  the handover just made, so that counts). Devices of the old account that were not reset show a
  bar (`accountEnded`): back up, reset, join the new account.
- **Backup after the handover**, not before it: the file then holds the `admit`, `transfer` and
  `end` envelopes and the old chain, so the restored history verifies and the room is ours again
  on the new account. Nothing is lost by waiting: the data is only deleted at the reset.
  `restore` verifies a message of a device of generation 1 or later against the chain built from
  the `replace` envelopes in the same file (before this, those messages were all skipped).
- **Reset.** `resetDevice` stops the app, empties the store (`kv.clear`, twice, with a pause for a
  write on its way) and keeps one note, `move`: the old and new account ids and the new proof. It
  survives the reset and nothing secret is in it.
- **After the reset** a bar leads on: join the new account (the Join dialog, with the proof there
  and as the first device: `joinAccount({ first })`, nobody lets it in because the account has no
  other device), then restore the backup, then Done. Rooms others own: the room knocks by itself
  with "rejoining, was <old id>" (`Room.rejoinFrom`) and the owner or a moderator decides, as
  for any new identity.
- **Other devices** of the old account see the closed account and join the new one the same way
  (reset first, since Join is for a device with nothing).

## What protocol level 6 means for people on older versions

`PROTOCOL` (`src/version.js`) is announced in presence and in the sync frames, and nothing else
depends on it besides the screens that wait for it (Protect, Replace, Move on the devices a person
keeps). It is not stored, no format changes with it, and no link is refused for it. What an update
to level 6 does for people still on level 5:

- **The notes.** While both are online in a room, the level 5 person sees "{name}: newer app than
  yours" and the level 6 person "{name}: older app than yours" (`Room.appGaps`). That note is the
  only explanation an older app gets for what follows.
- **The Protect bar** shows on the original devices that have rooms, until "Later" (a week). Protect
  itself waits for every device kept to be level 6.
- **What an older app does not see**, once someone uses it: the messages of a protected account
  (their certificates have a generation), the `replace` envelopes, and the owner's `rekey`: after a
  `rekey` it cannot follow the room's keys and is cut off from that room until it updates. A room
  where nobody protects and nobody changes keys goes on exactly as before.
- **Before a rekey** the owner is told which members online are on an older app (the Unlink dialog,
  and a question on the owner's tap on a request). Members that are offline cannot be known.

## A removed device stays removed

`DeviceSync.merge` (`beats`): a `d:<device key> = null` is final. A name written after the removal,
by the removed device with a later stamp or by one that had not heard, does not undo it, and a
removal wins over a rename whatever the stamps; a local write of a name over a removal is
ignored too. Reason: a device that is removed does not come back with the same key (leaving
makes a new one), so nothing is lost, and the device list, the grants (`#applyGrants` takes only
senders whose `d:` is a name) and the rotation can rely on it. This is what stops a removed device
that is still connected from writing itself back. It does not stop a current device from removing
another one: any device of the account may, as before.

## Join links with a certificate of a later generation

`chat/lobby.js` (`memberOfCert`), `OwnerDesk` (the grant), `Room.statementEnvelopesFor`,
`Room.#chainedMember` (presence), `AppModel.completeJoin`, `chat/account-chains.js`
(`chainsOfEnvelopes`).

A device of a protected account has a certificate of a generation, which only checks against the
account's statements. Everything that passes a certificate on the brokers carries them now:

- **The request** (`makeRequest`), **the answer** (`makeGrant`, `makeDeny`): `chain`, the statements
  the device knows (`identity.statements()`, the model's latest), next to `cert`. The reader checks
  the certificate against them (`memberOfCert`) and refuses one that they retire. Before this a
  protected account could neither ask to join a room by link nor let anyone in: the request was
  never seen and the answer never read.
- **The grant's payload** carries `statements`: the `replace` envelopes of the accounts that signed
  the admin envelopes in it (at most 40). The joiner learns them first (`completeJoin`), and a grant
  vouched for by a moderator is checked with them (`vouched`; it also awaits the check of the
  `admit`, which it did not before).
- **Presence** (`room-channel.js` passes the certificate on, `Room.#onPresence`): a device with a
  certificate of a later generation is known as its account's member when the room holds that
  account's chain, so the owner of a room that a protected account owns counts as online without a
  link, and a member who started over can knock (`#knockAgain`).
- **A Move's rejoin** in rooms that others own uses the same request: it asks as the new account
  (`rejoining, was <old id>`) with its chain.
