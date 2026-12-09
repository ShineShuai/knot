# Security

Identity, room ownership and membership, key rotation and recovery, and the hardening that applies
everywhere.

[Back to the README](../README.md)

## Identity

Each device has an Ed25519 key; peer id = first 8 bytes of SHA-256(public key). Handshakes are
signed, so the identity vouches for the DTLS fingerprint. Chat messages are signed and carry their
author; any peer or relay path can deliver them and anyone can verify them.

**Recovery code.** Whoever has the code *and* the passphrase can act as the person: link any
number of devices, write and administer as them. Both are kept offline and apart; the code alone is
useless. A stolen linked device cannot make a recovery key (only the main key can sign the
recovery certificate), so linked devices stay as powerful as before. A leaked code is withdrawn
from any device. See devices.md, "Identity recovery".

## Owner and membership

A room made now has an owner (its creator) who admits everyone. Members are a chain of
owner-signed envelopes (`admit`, `revoke`, `transfer`, `rekey`, each naming the previous one in
`prev`, so clocks do not matter and a removed owner cannot backdate).

A link carries only a *lobby* secret (derived one-way from the room secret, bound to the owner's
id): it reaches the owner, it cannot read the room. The joiner sends a signed greeting plus a
one-time X25519 key; the owner answers with the room secret sealed to that key and signed. Pairing
by an owner-made code counts as approval.

Peers talk chat only with identities in the chain (others are dropped after `adminTimeoutMs`), the
chain is never trimmed, and a removed identity is refused at once. The owner can also delete
anyone's message and hand the room to a member (`transfer`; old join links then stop working,
trust stays rooted in the creator's id). Rooms made before this update have no owner and stay open
to anyone with the link.

**Room rules.** The owner can also set rules for the whole room: who may join (`approve` or
`closed`: the owner stops answering join requests), who may write (`all` or `owner`, an
announcement room), whether files may be shared (and the largest file, `maxFileMb`) and whether
calls are allowed, whether the owner may delete what others wrote (`ownerDelete`), and a name for
everyone (`name`, at most 32 characters, no control or direction marks). They are one signed
`policy` envelope `{ rev, rules }` of the owner, held like the membership chain (never trimmed, only
the newest kept, sent to everyone with the history) but **not part of the chain**: a version that
does not know the kind drops the envelope and goes on following the chain, so it keeps working,
without the rules. The highest `rev` wins (the same `rev`: the greater id); a policy counts only if
the *current* owner signed it, so after a `transfer` or `recover` the new owner signs the rules
again (automatically, on their next start) and a removed owner cannot change them. Rules a newer
version adds are kept in the envelope and ignored. A rule is enforced by every honest member on
what comes in, judged only for what was written after the rules were set (so history never loses
messages when they change), and by the sender's own app before it signs. It is a rule of the
room, not a lock: a modified app can ignore it, or back-date a message to before the rules. The
rules came with protocol level 3 (`PROTOCOL`, see messages.md), the last three with level 4:
members online on an older level are named on the Rules page and in the room's "older app" note.
A version that knows only some rules keeps those and ignores the rest (so a name is capped at 32
characters: that is the size such a version accepts for a rule it does not know). The room's name
is the person's own, else the owner's, else the one the room was first given.

**Moderators.** The owner can make members moderators, so that someone can let people in while
the owner is away and delete what others wrote. A moderator can only: let someone in (a plain
`admit`, never of someone who was removed, and never with a role), answer join requests (in the
owner's lobby: the requests are addressed to the owner's id, so the owner's and the moderators'
apps all see them), and delete other people's messages (what the room rule "owner may delete"
allows the owner). They cannot remove anyone, rotate the room's keys, hand the room over, make
moderators, change the rules or use the recovery code: a removal moves the room to new keys, and
two people doing that at once would split the room, so it stays with the owner.
The role is set by the owner's `admit` of a member with `role: 'mod'` (or `'member'` to take it
back; a removal or a transfer ends it too). An app without roles reads that as the member being
let in once more, so making a moderator changes nothing for it; a moderator's own `admit` is a
link it refuses (the author is not the owner), and since the next link is built on it, such an app
stops following the member list from then on (protocol level 5: it is named in the room's "older
app" note). Two links made at once on the same `prev` used to be a fork that split the peers; now
the owner's link wins, and between two moderators' `admit`s the smaller id; the loser is taken
back (its author lets that person in again on top of the winner). Only a moderator's `admit` is
ever taken back: an owner's link, and any removal, is final. A joiner believes a moderator's
grant if the member list inside it (checked from the room's creator) makes the signer a
moderator under the owner the link names, and the admission it carries is the signer's, for the
joiner. A moderator's refusal of a request is not sent (nothing could show it is genuine): the
request is only cleared for them, and the requester keeps waiting for the owner.

**Key rotation.** Removing a member also moves the room to new broker keys (topic, presence,
signalling, relay and join links all derive from the room secret mixed with a fresh per-removal
secret). The owner commits to that secret's hash in the removal envelope and hands the secret to
members over their authenticated P2P links; members pass it on, new joiners get it in their grant.
A member who is offline meanwhile gets it the next time it links to any member (or the owner's
pairing code); until then it cannot use the brokers. A removed member keeps the old channel and
learns nothing new from it.

The owner can also change the keys with nobody removed (`rekey`: the same rotation, an epoch
number and the commitment to the new secret in an owner-signed envelope, no one added or
removed), for instance when a device of a member was lost. A member whose device was unlinked
asks for it with a plain `rekey-request` (an ordinary signed notice that changes nothing by
itself; the owner sees it with a button, and the request is closed by the next key change); in a
room that someone else owns that is all a member can do. An older version drops the `rekey`
envelope as unknown and stops following the chain, so it cannot take the new keys until it is
updated.

**Recovery.** The owner gets a recovery code (`knot-rk1-...`: room secret, creator id, a recovery
key seed and the current rotation), shown once and never stored. Its public key is registered in
the chain. On a new device, pasting the code reopens the room; as soon as a member shows the
chain, the device signs a `recover` with that key and becomes owner, the lost identity is removed
and the keys rotate. Removing a member, a `rekey`, a transfer or a recovery makes older codes stop
working, and the app makes a fresh one. The code is as sensitive as a password: whoever holds it can take
the room over.

**Remaining gap.** A removed member who copied the room secret can still read what members say on
the brokers *before* they get the new secret, and sees who is online on the old channel until
everyone has moved.

## Old and new side by side

Rooms made before the owner update stay open rooms (no owner controls, `#r=` links); new rooms are
owned (`#j=` links). They are independent, also after a reload. An owned room is open to new
clients only: an older client has no way in, and in an open room it just does not see replies,
deletions or membership messages. The owner id is also kept under its own key (`owner:<room>`) so
an older version, or another tab, rewriting the room list cannot turn an owned room into an open
one; the room list is merged on save, so tabs do not drop each other's rooms. If an owned room was
already saved without its owner, the creating device recognises its own signature on the chain and
takes it back; other members cannot, and rejoin through the owner.

## Hardening

CSP without inline code, all text via `textContent`, rate limit per link, size/shape validation of
every envelope, replay protection for pairing codes (10 min TTL, single use), `wss://` only for
brokers. The CSP forbids inline styles, so an image card gets its size from the `width` and
`height` attributes of its image rather than from `style`. (The QR scanner's `<video>` is only
made when scanning starts. The CSP lines that Playwright's WebKit prints come from its own Web
Inspector script, `web-inspector://...`: the browser tests ignore those and nothing else.)

Names and file names are shown without direction overrides, invisible marks and control characters
(`util/text.js`); a quote shows the quoted message itself when this device holds it (the copy in
a reply is the replier's claim); files and previews are served only over links of members.
Messages refused for an unknown author wait (bounded) instead of being lost, and the member list
is asked for over the brokers too; both only ever apply envelopes that verify and extend the chain.
Stamps from the far future are refused in device-sync items, and a read mark never passes this
device's clock.

## Old browsers (LEGACY-CURVES)

WebCrypto got Ed25519 and X25519 in Safari 17 / iOS 17, Firefox 129 and Chrome 137 (every iOS
browser is WebKit, so iOS 16 has neither). Without them the app signs, verifies and seals with the
bundled TweetNaCl: same formats, so old and new devices talk to each other. The library (14 KB
gzipped, same origin like every module) is fetched at start-up only by a browser that needs it,
and kept by the service worker. Costs: slower (tens of ms per signature on an old iPad), and the
identity is a seed that lives in page memory and, encrypted with a non-extractable AES key (WebKit
keeps that key wrapped in the Keychain), in IndexedDB: a copy of the storage is useless, but code
running in the page can read it (the CSP keeps foreign code out). When the browser later gains the
curves, the key moves into WebCrypto as non-extractable. `npm run test:soft` runs the unit tests
in this mode; Settings > Diagnostics shows which is used. It is to be removed one day: the review
date and the steps are in `src/config.js` (`LEGACY_CURVES_REVIEW_BY`), and a unit test fails after
that date so it is not forgotten.
