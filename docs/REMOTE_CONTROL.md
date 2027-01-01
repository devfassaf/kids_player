# Remote control — design, as built (through v1.3.3, released 29.12.2026)

> **Status.** The remote-control **foundation is implemented** in v1.2.0: the family key,
> the encrypted mailbox, the transport, the engine, every foreground command and desired
> state in §7–§8, the parent's tab — and **a recorded message from the parent** (§7.1): a
> video or a voice note the parent makes on their own phone, shown on the child's screen.
> **The overt peek is BUILT in v1.3.0 and has NOT run on a device** (§7.2, §14.2): a clip of
> up to two minutes and a live view, only while a parent has armed the device behind the
> parent code, only in the foreground, and only under a banner. It is the one capture the app
> contains: the camera and microphone permissions serve that module
> alone, and a test fails if any other module names a capture API (§4.6). CAMERA also gates the
> parent's camera-app button (§7.1). The one location read is the `locate` command: one point per
> command, behind the parent's own switch (§14.3). Phase 2 (the wake, the device-admin screen-off and the
> location) is built in v1.3.0 (§14.3); Phase 3 (video calls) is built in v1.3.0 (§14.4); the group call,
> the look and the call's ring while the app is closed are built in v1.3.2, released on 29.12.2026 (§14.4a,
> §14.5). v1.3.3, released on 29.12.2026 (tag `v1.3.3` = `59094eb`), fixes a call's end: the banner clears,
> and the shared audio is suspended once it is quiet (§14.4). Nothing of v1.3.0, v1.3.2 or v1.3.3 has run on a
> device yet: the device checklist is in TESTING.md, and what is still open is in §16.
>
> Companions: [REMOTE_SETUP.md](REMOTE_SETUP.md) (the one-time database setup),
> [ARCHITECTURE.md](../ARCHITECTURE.md) (module map), [TESTING.md](TESTING.md) (what is
> proven where, and the device checklist).

## 1. Goal

A parent sees every tablet of the family and **controls the tablet and the kids_player
app on it from the same app installed on their own phone** — pause, play a specific
video, lock for a rest, hold the child inside one folder, set the volume once, send a
message, ring a lost tablet. Commands arrive **within seconds**, not minutes.

Control is **per device, not per profile**: two tablets may show the same child, and a
"pause" is meant for the one in the living room.

## 2. Constraints (decided with the user — none of them is negotiable)

1. **Free for ever, no credit card at any provider.** Firebase on the **Spark** plan
   (no card, no Cloud Functions) and the family's own Google Drive (already used).
2. **No secret in the APK.** The repository is public and the APK is downloadable by
   anyone, so nothing that ships in it may be what keeps a stranger out.
3. **Capture is overt or it does not exist.** No camera, microphone or location is ever
   read without a visible, non-defeatable indication on the device being read. A hidden
   remote capture is a stalkerware primitive; it is not built, in any phase, for anyone.
4. **Drive stays the single source of truth for library data.** Firebase carries
   signals only: no library, no video, no picture.
5. **A lock can always be released with the parent code on the locked device itself.**
6. **Only a device of the family may make anything happen** — and a stranger who breaks
   in must not be able to watch, listen to, or locate a child. §4 is the answer.

## 3. How it works

```
 Parent's phone (same app, same Google account)          Child's tablet
 ───────────────────────────────────────────────         ─────────────────────────────
   family key  ◄──── synced settings, in the family's own Google Drive ────►  family key
        │                                                        │
        │  seal(command)                                         │  open → judge → act
        ▼                                                        ▼
 ┌──────────── Firebase Realtime Database (Spark) — an UNTRUSTED MAILBOX ────────────┐
 │  /f/<address>/…   every value is  { n, c }  = AES-256-GCM ciphertext               │
 │  no login, no library data, no media; the address and the key both come from       │
 │  the family key, and the database never sees either the key or a plaintext         │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

- **Identity is possession of the family key.** The key is a random 256-bit value minted
  on a device and stored as a synced *account* setting, so it travels in the family's
  Drive document — the one thing only the family's Google account can read. Signing in
  to the same Google account is therefore still what makes a device part of the family;
  no pairing code is typed anywhere.
- **The database is a mailbox, not an authority.** It has no accounts. Its rules admit
  any well-formed write under any 64-hex address (§5). What a message *means* is decided
  only by the device that opens it with the key.
- **Foreground only, unless the permanent service runs (Phase 1; v1.3.0, §8.2).** A tablet listens
  while the app is on screen; the connection is closed when the app goes to the background and reopened
  when it returns. A controlled tablet also runs a native foreground service, `RemoteControlService`,
  that keeps its connection open with the screen off, so a command arrives without anyone opening the app.

### 3.1 Why not "Sign in with Google → Firebase Auth"

That was the first approved design, and it was replaced during implementation — same
semantics for the parent (same Google account ⇒ same family, nothing to pair), better
security, fewer moving parts:

| | Firebase Auth (replaced) | Family key in Drive (built) |
|---|---|---|
| Google scopes | needs `openid`/`email` for an ID token — the app's test-pinned invariant is **`drive.file` only** | none added |
| Who can read a command | Google/Firebase (plaintext at rest), anyone the rules admit | **only key holders** — end-to-end encrypted |
| A rules mistake | exposes every family | exposes ciphertext and lets strangers write noise |
| Setup by the user | auth provider, SHA-1s, web client id, `google-services.json` | create a database, paste one rules file |
| Testable off-device | no (needs real Google sign-in) | **yes** — two engines against an emulator, in node |

The cost: there is no server-side notion of "who". Access control is cryptographic, so
the honest list of what an outsider can still do is longer than "nothing" (§4.4).

## 4. Security model

### 4.1 The family key

- **Minted** on the device where a parent first switches the feature on: 32 bytes from
  the platform CSPRNG, written base64url (43 characters) into the synced account setting
  `remoteKey`. It is never logged, never shown, never sent to the database.
- **Switching on requires Drive backup**, and a *forced* pull first: if another device
  already minted a key, this one **adopts** it instead of minting a second
  (`remotelogic.enablePlan` → `need-backup | adopt | mint | retry`; a pull that could not
  be read is `retry`, never "no key exists").
- **"Reset pairing" rotates the key**: this device first stores the new key, then empties the old mailbox (v1.3.1, review item 12: a reset that cannot store its key leaves the old mailbox untouched). Every other device moves to the new address when it next reads
  the settings; a device that never does (lost, sold, signed out) is simply left behind
  with a key that addresses an empty mailbox.
- **Switching off** writes the empty key. Every device drops its connection and removes
  its own nodes when it sees that.
- The engine reads the key through an injected hook and **persists only its own state**
  (`remote:state`, `remote:audit`) — never the key.
- **The key belongs to ONE Google account** (v1.3.0, isolation R7/R8). The synced setting
  `remoteOwner` holds `keyOwnerBinding` = `SHA-256('kp-owner|' + permissionId + '|' + SHA-256('kp-key|' + key))` (v1.3.1: the binding names the key too, so a binding left for another key does not prove this one; the v1.3.0 form, the account alone, counts as unclaimed, not as proven), where `permissionId` is the Drive
  permission id of the signed-in account (`drive.accountPermissionId`: `about.get`, cached per
  access token, so a new sign-in is read again). A device uses the key only
  when `remotelogic.ownerVerdict` says `mine` (`remotehost.readKey`). A key that is `foreign`
  (bound to another account) or `unclaimed` (a legacy key that nobody has proven yet) is
  **inert** on that device and cannot be switched off (`disableRemote` answers `account`). Enabling refuses a `foreign` key the same way (`enableRemote` answers `account`) and adopts an `unclaimed` one (§4.1, below). A
  legacy key is claimed by the first push that reads the account's own document and finds the
  key there (`claimUnclaimedKey`, once per process). An account that cannot be read answers
  `retry`, never a guess. The key is written **before** its binding: a crash between the two
  leaves an unclaimed key, which stays inert until it is proven.
  **Residual risk (stated):** a key that an older build wrote into another account's document
  can still be claimed there by proof. Rotating the family key once after the update (`rotateRemoteKey`) would close
  that, because the old key would stop addressing anything.
  **Enabling over a foreign key (decided 28.12.2026; in the code since v1.3.2).** Disabling refuses a `foreign` or `unclaimed` key (`account`); enabling refuses a `foreign` key the same way, before anything is minted, so the stored key, its binding and the other family's mailbox stay as they were. Before v1.3.2 `enablePlan` answered `mint` once the backup had been read, and the device wrote a new key and its binding over the stored one, and stopped using the old family's mailbox.

### 4.2 Derivation, envelope, binding

WebCrypto only, no fallback cipher: a WebView without it reports `nocrypto` and the
feature stays off.

```
HKDF-SHA256(key, salt "kids-player/remote/v1", info "fid") → 256 bits → 64 hex = the mailbox ADDRESS
HKDF-SHA256(key, salt "kids-player/remote/v1", info "enc") → a NON-EXTRACTABLE AES-256-GCM key
```

The address is not the key and cannot be turned back into it; the cipher key cannot be
exported by script once derived.

Every stored value is an **envelope** `{ n, c }`: a fresh 96-bit nonce and the
ciphertext with its 128-bit tag, both base64url. The **additional authenticated data is
the identity of the node** the envelope is for:

```
aadFor(kind, ...ids) = "kp1/<kind>/<id>/<id>"     e.g.  kp1/cmd/<deviceId>/<commandId>
```

so an envelope **opens only at the node it was sealed for**. A genuine command copied to
another tablet's inbox, to another command id, or under another desired-state name is
noise there. `open()` answers `undefined` for anything that is not the family's — it
never throws, and the engine treats `undefined` as "not a message".

**Size buckets.** AES-GCM hides the bytes, never their *number* — and "pause" and "find
the tablet" used to seal to different lengths, as did every receipt code, so whoever can
watch the mailbox could read which button was pressed off the size. A short plaintext is
therefore padded with trailing spaces to the next multiple of 256 bytes (`JSON.parse`
ignores them, so `open` is unchanged; from 2048 bytes up nothing is padded). Every
receipt, every standing request and every command with an ordinary value lands in
**one** bucket (test-pinned). What still shows is coarse: a long written message takes a
second or third block, and a status report is larger again.

### 4.3 Freshness and replay

A valid ciphertext is not yet a command. The gates below are pure
(`remotelogic.commandVerdict` / `wantVerdict`) and all on the **server's clock**:

- **Server time.** Each device measures its offset to the database's clock by writing
  `{".sv":"timestamp"}` to its own `clk` node (the rules admit only "now" there, so
  nobody can plant a time). The estimate assumes the middle of the round trip. A probe
  that took longer than 10 s (a page suspended mid-flight) is thrown away, and so is one
  during which the device's wall clock was set — it straddles two clocks and describes
  neither.
- **A device with no measured clock neither judges, nor answers, nor announces itself.**
  "Measured" means *by this session*: the offset an earlier session saved, or a probe a
  dead session left on the wire, is never this session's measurement. Until a probe
  lands, a pass over the inbox simply **ends** (the measurement that succeeds runs it
  again), no receipt is stamped, and no status or registry card is written — a parent
  must not read "connected" over a tablet that is judging nothing. The tab says "waiting
  for the server's clock" meanwhile. An unmeasured clock is asked for again after 3 s,
  then 6, 12, 24, and every 30 s from there; any exchange that succeeds restarts the fast
  pace; a good measurement is refreshed every 10 minutes. A database whose rules deny the
  probe therefore **fails closed**: the feature does nothing, and says so.
- **Two clocks on the device.** Intervals — leases, polls, retries, "ten minutes since
  the clock was checked" — are measured on a monotonic clock nobody can set, never on the
  wall clock (wound back an hour, every one of them used to go negative: no poll, no
  lease, no clock check, for an hour). And every reading of the server's time first
  holds the wall clock against the monotonic one: a wall clock set **back** is corrected
  by exactly the jump, at once — also when it was set while the app was in the
  background; one set **forward** is indistinguishable from a device that slept, so the
  offset is left alone. Either way this session's clock is "not measured" again until a
  new probe lands, and nothing is judged in between.
- **A command has a short life** (`ttl`, 30 s–5 min by type; a sender may shorten it,
  never extend it). Older ⇒ `expired`. Stamped more than 90 s ahead ⇒ `clock`.
- **At most once.** The id of every command a tablet judged is written to its own
  storage **before** the command runs. **Decided on 28.12.2026, in the code since v1.3.2:** when the id of a command cannot be written, the command does not run, and the answer is "not done" (`error`, owed to the phone like any receipt). Before v1.3.2 a failed write was not reported: `save()` in `remote.js` swallowed the error and the command ran anyway, so after a restart the id could be missing from the list and a command still inside its own life (`ttl`, in the catalog in `remotelogic.js`) could run again. `save()` now answers whether the write landed. An engine built without a store has nothing to refuse.
- **The replay floor.** The handled-ids list is bounded (10 minutes / 300 ids). What
  falls out of it lifts a floor — "nothing stamped at or before this is ever accepted" —
  keyed to command stamps, never to the device clock. Forgetting an id and refusing its
  stamp are the same event, so winding a tablet's clock back revives nothing.
- **A replay is never answered twice.** A command whose id is remembered and whose
  receipt was already written is deleted in silence; one older than the floor is deleted
  in silence too — not remembered, not answered, not logged. An answer would let whoever
  holds the mailbox's address overwrite the receipt the phone already has, and keep the
  tablet writing.
- **Desired state is last-writer-wins by the stamp inside the ciphertext**, and the last
  stamp acted on is persisted per name: an older or equal stamp is `stale` for ever
  (replay and rollback are the same refusal). A stamp ahead of the clock is not applied
  and not consumed — it waits, and ONE rule decides both "open this one?" and "is
  another look at the inbox due?". Anything at a request's node that is not an envelope
  is never opened.
- **A device's card and status only move forward in its own stamps.** A watcher keeps
  the newest stamp it has EVER seen for a device — apart from what it shows, so the mark
  outlives the envelope it came from. (It used to be the stamp of whatever was HELD, and
  junk written over the node, a delete, the parent's tab closed and opened again and the
  app going to the background each emptied that: the old envelope put back after any of
  them was news again.) An older genuine envelope at the node is never news — it used to
  show "done ✓✓" again over a lock that had been released on the tablet; with nothing
  newer to show, the device is simply not listed until its own next word. A device
  never stamps at or below the last stamp it wrote.

### 4.4 What an outsider can and cannot do

"Outsider" = someone without the family key. The first row is everyone; the second is
someone who somehow learned a family's 64-hex address (it is not secret-grade: it appears
in request paths, which the database operator and the network path's TLS endpoints see).

| Who | Can | Cannot |
|---|---|---|
| Anyone on the internet | write well-formed noise under an address they invent (it costs the shared free quota — §13) | find a family: addresses are 256-bit and the database cannot be listed |
| Someone who knows a family's address | read ciphertext; delete or overwrite nodes; put an old genuine envelope back at its own node; flood an inbox or the registry | **read anything**; forge a command, a status or a receipt; move a command to another device; make an old command act again; make a tablet answer noise; make a device's card or status go back in time |
| The database operator (Google) / the project owner | all of the row above, plus see paths, sizes and timing. A path names the family's address, the random device ids, command/receipt ids and the **name** of a standing request — so "a `lock` request exists for device X" is visible, its details (until when, which folder) are not; a command's *type* is inside the ciphertext | the same "cannot" — they hold no key |
| A device that left the family (old phone) | everything a family device can, **until the key is rotated** | anything after "reset pairing" |
| Whoever controls the family's Google account / Drive | be the family | — (turn on 2-step verification) |

So the worst an address-holder achieves is **availability** — nothing below makes a
tablet *do* anything it was not asked to by the family, and each case is SAID on the
parent's screen rather than hidden:

- **Commands lost** read "no answer". **A device's card deleted**: the device is
  missing from the list until its next session writes the card again.
- **A standing request rolled back before it was applied.** An older genuine request
  for the same name can be put back over a newer one the tablet has not opened yet; the
  tablet then applies the older one (it is the newest stamp it has seen). Once a request
  was applied it cannot be rolled back — older and equal stamps are refused for ever.
  The tablet's status carries the stamp it last acted on, so the phone notices: a
  request that was sent to a connected device and is still not confirmed after 15 s
  reads **"sent, but the device did not confirm — send again"**, not "sent".
- **A flooded inbox.** Noise costs the tablet one decryption attempt per entry (it is
  opened once and remembered), is deleted in batches of 50, and is never acknowledged.
  An inbox too large to READ at all (a stream whose first event passes 2 MB, a poll over
  512 KB) is a flood: its `cmd/` branch — the only one that can grow without bound under
  the rules — is emptied blind, at most once a minute (a real command caught in it reads
  "no answer"; standing requests and the watch lease are not touched), and while it stays
  unreadable it is looked at more and more rarely, up to once in 5 minutes — every look
  at a flood is paid from the monthly allowance, and a parent tapping "refresh" buys one
  look, not the fast pace back.
- **A flooded registry.** More than 2000 well-named cards, or a public half too large to
  read: the phone cannot know which devices are real and has nothing it may delete
  blind, so it says **"the family's mailbox was flooded — reset pairing"** instead of
  showing a list that looks whole. Reset pairing moves the family to a new address
  (§4.1); there is no automatic recovery.
- **Quota.** Every item above is also a way to spend the shared free allowance (§13).

Under the deployed rules a stranger can write only under well-formed names (§5) — but a
*primitive* can still be written at a level that only holds children (the rules carry
no `.validate` there, see §5); every reader treats a level that is not a map as empty.

### 4.5 Inside the family

Every family device holds the key, so every family device *can* send. The gate inside
the family is the one the app already has: **the remote tab is behind the parent code**
(it is a tab of the parent screen). A device marked "this is a parent's device" opens no
inbox for commands, so no command can be sent *to* it: its inbox stays open for one thing
only, a video call (§14.4) that can ring it, and `processInbox` obeys nothing else there.
Since v1.3.1 this is stated as it is: a call can reach a parent's phone; a command cannot.
The call's wake label `p: "parent"` (§14.5) is one of two places where a family device's word about its role is
trusted. The wake secret is an account setting, synced like the family key, so every device that holds the
family's Drive backup holds it too, and such a device can label its call as a parent's. A labelled call rings a
tablet even under a lock. The app labels only a call from a device marked as a parent's, so a family device that
runs the app unchanged never sends the label. A modified app, or anyone who can make the relay request by hand, can.
Recorded, not fixed: the user accepted this bound on 28.12.2026 (§14.5). The command's own `from` is the same kind of bound (§14.5, Bounds, stated not fixed), and the user accepted that one on 28.12.2026 too.

### 4.6 Capture: one module, overt and armed — and the other door to a camera is a parent's own hand

`remotelogic.COMMANDS` has exactly one capture verb that opens a lens without a tap on the
tablet: `peek` (§7.2). Since v1.3.0 `call` also rings (§14.4: a lens opens after a tap on
each side, a join included (§14.4a)), `locate` (§14.3: one location point, read natively) and `screen` (§14.3: the device
admin's lock). That is pinned four ways: the catalog test, the engine test (a `peek` value other
than `{action: 'start' | 'stop', session}` is refused as `bad`), a source guard that fails the
suite if **any** camera, microphone, screen-capture, geolocation or peer-connection API appears
under `www/js` **outside `peek.js`** (the one module the guard admits; the video call's peer
connection is built there too, by `createCallMedia`), and the manifest pin: CAMERA, RECORD_AUDIO
and MODIFY_AUDIO_SETTINGS are declared for `peek.js`, CAMERA also gates the parent's camera-app
button (§7.1), ACCESS_FINE_LOCATION and ACCESS_COARSE_LOCATION serve the native location read,
and USE_FULL_SCREEN_INTENT serves the wake; the **thirteen** permissions are named one by one. So
the app's own code opens a lens or a microphone from one file only, and only behind an on-device
switch.

**Location is not a page capability at all.** No browser geolocation API exists anywhere under
`www/js`, `peek.js` included (the guard bans the geolocation names there too). The one approved
read is judged by `locationlogic.judgeLocate` and reads its fix through the native bridge
(`platform.locationRead` → `KidsNative.locationRead`), with foreground grants only. Screen-off
is native too: `KidsNative.screenOff` → `DevicePolicyManager.lockNow`, under a device admin
that holds the one policy `force-lock`.

**A recorded message (§7.1) is not capture by the app**, and the guard says exactly how
far that goes. The page holds **one** `capture` attribute —
`<input id="rc-media-cam" type="file" accept="video/*" capture="user" …>` — and the guard
pins that tag whole, that it is the only one, the complete list of the page's file
pickers, that no script can make a capture input or a file input of its own, and that
the input is clicked in one place: the picker handed to the parent's tab, behind the
parent code. What that input does is ask Android for **the phone's own camera app**. The
camera app records — with its own shutter and its own indicator, in the hands of whoever
is holding the phone — and the app is handed a finished file, exactly as if a file had
been picked. No command can reach it: a phone cannot make a tablet open a camera. The
verb a tablet obeys, `media`, only **plays** a file.

The overt peek (§7.2, v1.3.0) reshaped the guard *deliberately*, to admit exactly one
capture module, `www/js/peek.js`; it is never loosened to a list of exceptions.

### 4.7 Residual risks, stated plainly

- **The Google account is the family.** Phishing it defeats everything. 2-step
  verification is the defence; the app cannot be stronger than the account it rides on.
- **A device that leaves keeps the key** until someone presses "reset pairing".
- **Availability is not guaranteed** against someone who learned the address (§4.4), nor
  against the shared free quota running out (§13).
- **A tablet obeys its own clock for a lock already applied** (a remote lock becomes a
  local record — §8), online or not: moving the device's clock forward ends it early,
  moving it back delays a lock that was still counting down or stretches one that is on.
  Accepted: the parent code opens it anyway, and the clock setting is the system's.
- **A standing request can be rolled back until the tablet applied it** by someone who
  holds the address and a previous genuine request (§4.4). The phone says so; it cannot
  prevent it.
- **A process that dies under a handler leaves that command unanswered** (at most once:
  the id was on disk before it ran). And a handler that did not answer in 10 s is
  reported as "did not answer in time — it may have been done", because it may still
  finish.
- **A phone whose wall clock was set forward** may write one lease stamped ahead in the
  moments before it re-measures the clock (at most one refresh, 30 s).
- **A recorded message is a file in the family's Drive, not a sealed envelope.** Only its
  *name* travels through the mailbox (sealed, like every command). The recording itself
  is protected the way the family's backup is — by the Google account — and can be opened
  by anyone who can open that Drive, in the Drive app too. It stays there for at least a
  day and until the next recording is sent (§7.1).
- **The app/folder lock and "play" act on the child who is active on the tablet.** A
  lock onto the app or a folder is the active profile's; the video picker searches the
  PHONE's copy of that child's library, and the tablet plays only what its own copy of
  that library holds.
- **"Lock the whole tablet" is best effort in Phase 1.** It asks Android to pin the
  screen; a reboot or a device that refuses pinning frees the tablet. Real device-level
  locking needs device-admin and is Phase 2.
- **The real database's behaviour is asserted by an emulator**, which enforces the
  shipped rules file (a test proves the two describe the same tree). The in-app
  self-check (§10) is what proves it on a real project.
- **The overt peek puts a file and a picture outside the tablet, by design.** The clip is sealed
  with the family key, but that key lives in the family's backup in the same Drive, so whoever can
  open that Drive can open the clip too: the same trust as the backup and the recorded messages. The
  live view runs only on the local network (no relay), so it cannot be reached from outside the
  home. Whoever knows the parent code can arm the peek on that tablet, and that approval then holds
  across restarts until someone with the parent code takes it away (§7.2, §14.2). It is bound to the family key it was given under: switching remote control off, or replacing that key, takes it away at the first moment the tablet sees the new state.

## 5. Data layout

```
/f/<fid>/                      fid = the 64-hex address
  pub/dev/<device>             registry entry: name, model, role, app version, tv     (envelope)
  pub/stat/<device>            what the device is doing — only while a parent watches  (envelope)
  pub/ack/<device>/<command>   the receipt for one command                             (envelope)
  to/<device>/cmd/<command>    a momentary command                                     (envelope)
  to/<device>/want/<name>      a desired state: lock | contain | dim | fx     (envelope)
  to/<device>/watch            "a parent screen is watching", a 75-second lease        (envelope)
  to/<device>/clk              the server's own timestamp (the clock probe)            (number)
  sig/<session>/<k>            the overt peek's offer and answer (§7.2), and the calls' signalling (§14.4)         (envelope, larger)
```

- Ids: `^[a-z][0-9a-z]{7,39}$` — a device id is `d` + 19 random characters, minted once
  per install; a command id is `c` + 9 base-36 digits of server time + 11 random, so an
  inbox sorts by time (housekeeping only — freshness is the stamp *inside*).
- An envelope's ciphertext is at most **6000** base64 characters (24000 under `sig/`);
  the client refuses a larger payload itself rather than be told by a 401.
- **Rules** ([firebase/database.rules.json](../firebase/database.rules.json)): nothing is
  readable or writable outside `/f/<64 hex>`; inside, only the shapes above; `clk` only
  within ±5 s of the server's `now`; `/f` itself has no rule, so families cannot be
  listed. There is **no `auth`** in the file, by design — a rule that started to require
  it would lock every device out, and a test fails if one appears.
- **Names are part of the shape.** A device node must be named like a device id
  (exactly 20 characters, `d` + `[0-9a-z]`), a command or receipt node like a command id
  (exactly 21, `c` + `[0-9a-z]`), a standing request only `lock | contain | dim | fx`; an envelope is exactly `{ n, c }` with a 16-character nonce and a bounded
  ciphertext. So a stranger's noise can only sit under names a device would have used,
  and its size is bounded per node. The key-shape conditions live on the **leaf**
  `.validate` rules: a `.validate` on a level that only holds children would be
  evaluated for every write beneath it, and what it sees when its last child is deleted
  is not something that can be proven off a real database — so those levels carry none
  (test-pinned), and a delete is always allowed under a valid address.
- The emulator ([tools/fake-rtdb.mjs](../tools/fake-rtdb.mjs)) enforces the same tree,
  and `test/rtdb.test.mjs` derives one schema from the rules file and one from the
  emulator and requires them to be equal. After changing the rules, **deploy them
  again** ([REMOTE_SETUP.md](REMOTE_SETUP.md)) — the in-app self-check has a row that
  fails on a database still running the older, looser file.

## 6. Devices, roles, presence

- **Every device is controlled by default.** A parent marks their own phone "this is a
  parent's device — do not control it" in the tab; that device then opens no inbox and
  is listed as a parent.
- **Registry**: on coming to the foreground a device writes its registry entry (and a
  status, once) — after this session measured the clock, never before (§4.3). A tablet
  usually wakes before its Wi-Fi does, so the announcement is retried until it lands.
  Devices are not expired automatically; "remove from the list" deletes a device's
  nodes, and a device that is still in use registers again the next time its app comes
  to the front. On coming forward a device also sweeps its own receipts nobody collected
  (older than 10 minutes, at most 50 a pass).
- **A device that leaves the family cleans up after itself** — when the key changes or
  the feature is switched off it removes its own nodes, *after* any write of its own
  still on the wire has landed, so nothing it wrote a moment earlier is left behind.
  What the engine saves on the device names no path, no answer text and no other device:
  ids, stamps, codes and a 16-hex tag of the address — never key material.
- **A tablet nobody is watching writes nothing — except its 25-second beat under the permanent service (§8.2).**
  While the remote tab is open on a
  phone, the phone refreshes a 75-second **lease** on every controlled device every 30
  seconds. A leased tablet publishes its status when it changes (at most every 2 s) and
  at least every 20 s; "connected now" = a foreground status younger than 50 s. When the
  tab closes the lease lapses and the tablet goes quiet. Going to the background
  publishes one last status so the phone sees "left" rather than a silence. Opening and
  closing the tab are settled in the order they were asked (`watch()` / `unwatch()`: the
  LAST call wins — a tab closed while the engine was still starting is not watched, and
  holds no stream and no lease for a screen nobody is looking at), and a lease written
  before the session measured its clock is written again the moment it has.
- **Status** carries what a parent needs to decide: the screen, the child (profile), the
  folder, the video and its position, volume (as a percent of the device's own steps,
  rounded up), dimming, battery, the lock
  and containment that are on and when they end, and how each desired state ended.

## 7. Commands — momentary, worthless late

| Command | Value | Life | Same-press window | On the tablet |
|---|---|---|---|---|
| `ping` | — | 30 s | 0 | answered by the engine itself |
| `pause` / `resume` | — | 30 s | 2 s | the player. A parent's pause is a person's pause, **always** — also when the video is already silent under a message card — so a call that ends, the boot nudge or the card's dismissal will not undo it. "Carry on" under a card waits for the card to go (`remotelogic.transportPlan`) |
| `next` | — | 30 s | 2 s | the grid's own order, wrapped gifts skipped, no wrap-around |
| `stop` | — | 30 s | 3 s | what a video that ends does: back to where the child came from |
| `home` | — | 30 s | 3 s | the app's one way home, so a folder or websites lock still holds; a fullscreen video's surface is left first |
| `exit` | — | 30 s | 10 s | unpin, say goodbye, close the app (locks are records on the device and are still on at the next launch) |
| `refresh` | — | 5 min | 10 s | pull the family's backup now; the full sync too when no video is playing |
| `play` | `{ key }` | 30 s | 3 s | open that video — only out of the **active child's own library** as the tablet holds it; refused for a deleted or parked record, a wrapped gift, or anything outside the lock the tablet is held in |
| `volume` | `{ pct }` | 30 s | 0 | set the media volume once, as a percent of the device's own steps; nothing holds it afterwards, and the child changes it again with the device's buttons. Refused as "not supported" on a device whose volume is not its own — a TV box behind a television |
| `ring` | `{ sec 3–60 }` | 60 s | 8 s | a siren at full volume with a card saying why. It ends by itself (the tab sends 10 s) or when "מצאנו" is tapped; the previous level is restored after it ends, or the level a parent sent *while* it sounded, which is then the one put back. A siren that never got to end is settled too: a remote `exit` ends it first (level put back, then the goodbye), and for an app closed or killed while it sounded the level owed is on disk (`remote:ring`) before the volume goes up — the next launch puts it back, only ever **downward** (pure `ringLeftover`), never on a level somebody has since turned down. While it rings nothing starts a video or changes the screen (`busy`) |
| `say` | `{ text ≤300, speak }` | 2 min | 5 s | a card with the text, optionally read aloud; the video waits under it. A message that is NOT read aloud ends the voice of the one before it |
| `media` | `{ file, auto }` | 2 min | 0 | a card with a recording the parent made — a video or a voice note — fetched from the family's Drive by its file id and played when the child presses ▶, or at once with `auto`. Refused when this device is not connected to the family's Drive, when Drive holds no such recording, or when it cannot be fetched or played here (§7.1) |
| `peek` | `{ action: 'start' \| 'stop', session }` | 2 min | 0 | the overt peek (§7.2): on a tablet that is **armed** behind the parent code, a clip of up to two minutes under a banner and a chime, and a live view on the same network; `stop` ends it. Refused as `not-armed`, `not-foreground`, `peeking`, `covered`, `no-permission` or `native`; the phone does not offer it to a tablet below 1.3.0 (`peekSupported`) |
| `profile` | `{ id }` | 30 s | 5 s | switch child — refused under a containment lock, judged against the screen again just before it happens, and answered `error` if the switch did not take |
| `rename` | `{ name ≤40 }` | 5 min | 0 | the device's display name (engine) |

- **Values are normalized twice** — by the sender, and again by the receiver, which
  never takes a sender's word for its own value.
- **The screen decides too** (`remotelogic.commandGate`): nothing moves the screen or
  starts a video while a parent is holding the tablet (parent screen, code prompt, a
  setup dialog) → `parent-screen`; nothing changes content under an open dialog, a
  loading screen or the siren's card → `busy`, or under any other lock (a rest included) → `locked`, except a call sent by a parent's device (the rule of 27.12.2026). A *message*
  card is deliberately not "busy": it waits for a child who may not be there, and must
  not lock the phone out of the tablet.
- **A card must be seen.** A card is drawn in the app, and the website viewer is a
  native view laid over the whole app — so a card first closes a website the child has
  open (and leaves a fullscreen video), and when the last card is gone the website reopens
  on the page the child was on (read from the viewer before it closes; the page the viewer was
  opened on only when the viewer does not answer), if the screen under it is still the one it was
  opened from; a tablet locked to one
  site reopens that site, locked (`remotelogic.siteReturnPlan`). A viewer a **parent**
  opened from the parent screen is never closed — nothing moves under a parent's hands;
  the card waits under it.
- **The video waits under a card — every card, every time.** Each card that comes up
  pauses a video that is playing (`remotelogic.cardHoldPlan`) — also one that had
  started again under a card already up — and only the *last* card leaving lets it
  carry on (`overlayResume`: the very video the cards paused, still in the player, not
  paused by a person meanwhile, never onto a rest screen). While a card is up the count
  to the next video stands still and the play nudge stands down, so nothing *opens*
  under a card either. A video that **ended** under a card is no longer waiting: the
  card's leaving must not press play on a player that is over. And **under the siren
  nothing plays** — the level is at 100 for the siren alone — so a video that starts by
  any door while the siren's card is up is paused again at once and carries on when the
  siren is over (`remoteVideoStarted`, the backstop behind the doors nobody thought of).
- **Two-stage feedback.** "Sent" = the database accepted the write. "Done" = the
  tablet's encrypted receipt, with a code: `ok`, or the reason nothing happened
  (`expired`, `clock`, `dup`, `no-video`, `gift`, `outside-lock`, `parent-screen`, …;
  for a recorded message `no-drive`, `no-file`, `drive`, `no-play` — §7.1).
  Every refusal reads as "not done — <reason>" on the phone. No receipt within the
  command's life ⇒ "no answer".
- **A command that ran is always answered.** Its receipt is OWED until it is in the
  mailbox: the answer is kept on the device, and the command stays in the inbox, until
  the receipt is written — so a network that fails under the answer, or an app that
  goes to the background while the handler runs, still ends in a receipt (paid by the
  next pass, or the next session; at once when the network returns). A receipt that
  could not be written for ten minutes is let go, and its command with it. Before a command runs, its receipt is written as `slow` ("it may have been done"), so a process that dies under the handler still answers, with that word, when it is back (v1.3.1, review item 13).
- **A handler's word is not trusted to be an answer.** "Done" (and "applied", for a
  standing request) is said only for exactly `ok === true`; a failure is reported under
  one of the catalog's own codes and never under `ok` (`remotelogic.failureCode`). A
  handler that did not answer within 10 s is reported as **"the device did not answer in
  time — it may have been done"**, never as "not done"; if it does answer later, a
  standing request's word is corrected. A family command this build does not know (a
  newer app on the phone) is answered `unsupported`, once.
- **Idempotent, with a window the parent sets.** A repeat of the same command and value
  inside the window acts once and is answered `dup`. The window (0–600 s per type) is a
  synced setting and **travels inside the command**, so the phone that sent it decides,
  not whatever the tablet last synced. A recorded message's window starts at 0, and a
  number typed in its row of the list changes nothing: every send uploads a new file,
  so no two sends carry the same value and no window could ever join them.
- **Never queued.** A command that could not be written within 6 s is reported "not
  sent"; the parent decides whether to press again. A "ring" must not fire an hour later.

### 7.1 A recorded message from the parent

**What the parent does.** In the device's card: "🎥 צילום סרטון" (the phone's own camera
app) or "📂 בחירת קובץ" (any video or sound file on the phone — a voice note recorded in
any app), an optional "play at once", and "שליחת ההקלטה".

**What happens.**

1. The tab refuses *before anything is uploaded* when there is no file, when the file is
   not a video or a sound recording, is empty or is over **64 MB**, or when the tablet is
   not connected right now — a recording does not travel to Drive for a tablet that is not
   there to show it (`medialogic.mediaSendRefusal`).
2. The phone uploads the file to the family's Drive with the sign-in it already has
   (`drive.file`, unchanged) — `drivemedia.upload`: one request up to 5 MB, an upload
   session above it, falling back to one request whenever no session could be opened —
   its address cannot be read, or Drive answered anything but an expired sign-in or a
   full Drive (those two are reported at once: the one-request route would only hear
   them again after the whole file had been sent). The file is named
   `kids-player-message-<kind>-<date>-<time>.<ext>` and tagged
   `appProperties.kpMsg = "1"` — **never** with the backup's tags, so it can neither be
   taken for the backup nor push the backup out of the search that finds it. It goes
   up under the type that was *judged* (the file's own when that is a media type, else
   the one its extension names), never under free text from a picker. The answer is
   `{ ok, id, at }` — the file's id and the creation time **Drive** stamped on it; an
   answer that came without the stamp (the last answer of an upload session) is asked
   for it, or nothing would ever be swept after a large upload. The sign-in token is
   waited for at most 8 s, and the transfer two minutes plus the time its size needs
   at 64 KB/s (`medialogic.mediaTransferTimeoutMs` — about 19 minutes for a full
   64 MB): a transfer that stalls is cut, one that is merely slow is not.
3. Recordings older than a day are removed (see *Retention*), and a sealed `media`
   command goes to the tablet. It carries the file's **id** and the `auto` flag — nothing
   else, and never an address.
4. The tablet asks Drive what that id is (`drivemedia.info` — **one** deadline of 3.5 s
   for the sign-in token *and* the question together, so a slow authorization is never
   reported as a slow tablet) and goes on only if Drive says it is one of this app's
   recordings: it carries the tag and neither of the backup's, is a video or a sound
   type, is not in the trash and is within the size limit (`medialogic.readMediaInfo`).
   With `drive.file` the tablet can read back only files this app created in the
   family's own account, so a command can make a tablet play **only a recording this
   app put in the family's own Drive**. It then fetches the bytes
   (`drivemedia.download`: only a `200` is the file — a refusal has a body too — and a
   body that is not the size Drive stated is thrown away) and shows the card. The
   tablet's sign-in is asked for **non-interactively**: a recorded message never
   raises a Google consent screen on a child's tablet.

**When the upload fails** the line under the buttons says why, and the recording stays
chosen: this phone is not connected to Drive, the sign-in expired, there is no
connection, the family's Drive is full, or a plain "try again". "Full" is told apart
from Drive's *rate limit* — both answer `403`, and the rate limit's own message speaks
of a quota — by the reason Drive names (`storageQuotaExceeded`), so a parent is never
told there is no room in a Drive that has plenty. A recording chosen *while* another
was on its way stays the chosen one, whatever became of the first: after a send,
`medialogic.mediaKeptAfterSend` decides it and the line describes the one that is
chosen; after a failed *upload* the line still says why the first one failed, and the
next press sends the one chosen last.

**Retention.** The file in Drive is a transport copy; the original stays on the parent's
phone. It is kept **at least a day**, then deleted for good (not moved to the trash,
which would go on counting against the family's storage for a month) by the *next*
upload from any of the family's phones — oldest first, at most 25 per pass, with age
measured from the creation time **Drive** stamped on the new upload, never from a
device's clock. So the last recording sent stays in Drive until another one is sent.
`medialogic.retentionPlan` can name only a file that carries the recording tag **and**
the recording name prefix **and** none of the backup's tags **and** is not the backup's
id as this device last saw it. When reading that id **fails**, nothing is deleted at
all; a device that has simply never seen a backup id is held by the other three
conditions — and the backup fails every one of them. A pass stops at the first removal
that got no answer or met a dead sign-in: the rest would hear the same.
**Only the phone's tab uploads or deletes — the tablet's half only reads.**

**What the phone is told.** "Done" means the card is up. Once Drive has said what the
file is (within 3.5 s), the tablet waits up to 4 s for the recording itself
(`MEDIA_ANSWER_WAIT_MS`). One that arrived inside that wait is answered truthfully —
shown, or why not; one still on its way gets its card anyway ("the message is on its
way") and the card says what became of it. Waiting for a whole download would be
reported as a slow *tablet* (the engine's 10 s ceiling), which it is not — a test
holds the three numbers together.

| Answer | Meaning |
|---|---|
| `no-drive` | this device is not signed in to the family's Drive |
| `no-file` | Drive holds no such recording — deleted, another account, or not one of this app's recordings |
| `drive` | Drive could not be reached, or the fetch failed |
| `no-play` | this device cannot play that file |

**The card.** Like a written message: its own card, overt, closed by anyone holding the
tablet; the video under it waits and carries on afterwards. It shows ▶ once the
recording is there to be played ("▶ לצפייה" / "▶ להאזנה"), "🔁 שוב" when it ended, and
says so when it could not be fetched or played. A clip whose **picture** this device
cannot decode (a phone's high-efficiency codec on an older tablet) still plays its
sound, and is shown as what it is here — a voice message — never as a black frame
(`medialogic.mediaShownKind`). A player that says nothing about bytes it already holds
is offered after 15 s anyway, and its own events speak from there. The player has no
native controls: the card's two buttons are the only ones. On a TV the remote's OK
lands on ▶ the moment it appears and otherwise on "close" — a focused button nobody
can see is a remote that does nothing (`medialogic.mediaCardFocus`).

**Three cards, one order.** A recorded message, a written message and the siren can be
up together. Their order in `index.html` *is* their stacking order — recorded, written,
siren, whichever came up first — and the top card is the one that stands last in that
order among those showing: the remote's arrows live in it (`ui/dpad.js`), BACK closes
it, the focus moves to it when the card above it closes, and a card that comes up
*under* another does not take the focus (a remote's OK would otherwise answer a
message nobody has read). The style sheet says the same once more for the siren — its
card is drawn one level above the other two — and never lifts a card by its id; a
guard holds both.

**One sound.** A recorded message never sounds together with anything else:

- it plays only while its card is the top one **and can be seen** — not under the siren
  (the level is at 100, for the siren alone), not under a written message, and not
  while the app is in the system's floating window (the window shows the player alone;
  the card is under it, with a "close" nobody could press). A card that comes up
  over it pauses it; the floating window never finds it playing (the window needs a
  video that plays, and a video that starts pauses the recording — next line);
  afterwards it waits for a press and does not start by itself;
- the video under the card waits while the card is up (§7). If a video starts again
  under it (a parent's "play", a headset key), the recording pauses; pressing ▶ on the
  card pauses that video until the last card is closed;
- it pauses when the app leaves the screen, and when the floating window goes away.

**A recording nobody is waiting for stops coming.** Closed by the child, replaced by a
newer one or refused, its card is gone — and so is its download (`releaseRemoteMedia`
fires the recording's own `AbortSignal`, which `drivemedia.download` hands to the
request): the rest of up to 64 MB is not fetched for nobody.

**Known bounds** — accepted, and written down so that nobody "fixes" one by accident:

- **The signalling mailbox has no count cap** (v1.3.1, review item 6). The rules' `sig` branch does not limit how many sessions a holder of the family key can write. The local clean-up (a hang-up removed after two slow poll cycles, and the start-up sweep of `remote:sigjournal`) bounds only this device's own leftovers. A cap is a rules change, deployed by hand (REMOTE_SETUP.md); it is not in 1.3.1 and needs its own emulator test first.
- **The newer recording wins.** A recording that reaches the card while another is on
  it replaces it; one that is refused before it gets there (not found, not playable)
  leaves the card as it was — a recording still loading on it included. A *handler*
  still on its way is dropped the moment a newer `media` command starts — even if
  that newer one is then refused: it had outlived its time by then, so the phone has
  already read "did not answer in time".
- A recording the child closed while it was still downloading finishes downloading and
  is dropped — the fetch is not aborted, but no player is built for a card that is
  gone. A card that could not play keeps its bytes until it is closed.
- A recording whose command could not be delivered (the tablet went offline during the
  upload) is uploaded again by the next press; the orphan is swept a day later.
- **Cards are not closed by other screens.** A rest lock, the parent-code pad and a
  profile switch leave a card where it is, and a recorded message is shown — and with
  "play at once", played — over a rest lock: "time to rest" is exactly what a parent
  sends then. Under a website a *parent* opened from the parent screen the card is up
  but cannot be seen (nothing moves under a parent's hands, §7), and a recording sent
  with "play at once" is heard there. In the floating window no card is seen and a
  recording never plays.
- A parent's "play" or "next" from the phone — or a headset key — can start a video
  under a message card (it is deliberately not "busy", §7); a recorded message then
  pauses. Never under the siren. A headset's ⏯ during a recorded message acts on the
  main video, not on the recording.
- A parent's "carry on" while the count to the next video stands still under a card
  does nothing; a video that lost the launch-time play race under a card stays paused
  until somebody presses play; ▶ on the card does nothing for the moment in which the
  siren's level is being put back.
- The siren's backstop pauses a video *after* it started: on a YouTube video a fraction
  of a second can sound at full volume first. A message sent with "read aloud" while
  the siren sounds is read at the siren's level.
- After the last card is closed the focus of a keyboard or a TV remote is on nothing in
  particular, as after any dialog.
- A player that fails in the instant between "it plays" and its card coming up is
  missed: the phone has been told "done", the card offers ▶, and the press does nothing.
- On the parent's phone the camera app is the system's: which lens it opens, and whether
  this app is still alive when it returns (Android may reclaim it while the camera is in
  front — the clip is then in the gallery, and "📂 בחירת קובץ" picks it), are not the
  app's to decide. A camera or a picker that was left without an answer simply never
  answers, until the next press replaces it.

### 7.2 The overt peek (v1.3.0) — a clip, and a live view on the home network

The one capture the app contains, and the only one the user approved (2026-12-25: overt only).
Built in v1.3.0; not yet run on a device (TESTING.md, "Overt peek (v1.3.0)").

- **Who starts it.** Only the parent's tab, behind the parent code, sends `peek {action: 'start',
  session}`; a stop is `peek {action: 'stop'}`. `session` is `s` followed by 19 lowercase letters or
  digits (`SIG_SESSION_RE` in `remotelogic.js`; the rules admit the same shape under `sig`). The engine
  refuses any other value as `bad`, so the tablet never acts on a malformed one.
- **Arming (device-local).** A switch in the tablet's own remote tab, behind the parent code. The
  approval is kept in that device's own preferences (`remote.peek.armed`, `'1:' + tag` of the family key it was given under, or `'0'`), read once
  at boot, so it **survives every restart of the app** until someone with the parent code takes it
  away (§14.2). Switching remote control off, or replacing the family key, takes it away too, at the first moment the tablet sees the new state (boot, or the settings write that brings it), also when the app was closed. It is never synced or sent over the wire. Arming asks Android for the camera and the
  microphone; both must be granted, or it stays off, and an approval the device's store refuses is
  not kept. Taking it away ends a running peek
  first (`disarmed`).
- **Refusals, in order** (`judgePeek`, `peeklogic.js`): `native` (no capture on this device),
  `not-armed`, `not-foreground`, `peeking` (one at a time), `covered` (a website or a full-screen
  video is over the banner), `no-permission`, then `ok`. A refusal reaches the phone as its sentence
  (`ACK_CODES`); nothing is recorded and no camera is opened.
- **While it records.** A banner across the top of the screen (`PEEK_BANNER_ID`: styled in `peek.js` itself;
  pointer events pass through it); a chime at the start and every
  30 s (`PEEK_CHIME_EVERY_MS`); and a cap of two minutes (`PEEK_MAX_MS`), after which the clip ends by
  itself. The parent may stop it sooner.
- **How a peek ends.** Each end is an activity-log line on the tablet, `ended:<reason>`: `parent` (the
  stop), `timeout` (the cap), `background` (the app left the foreground: pause, or PiP), `covered`
  (`onCovered`, called before every website opens and on full-screen entry), `disarmed`, or `error`.
- **The clip.** Recorded by `MediaRecorder` in the WebView at 640×480 and 15 fps (video 400 kbit/s,
  audio 64 kbit/s, sliced every second). The finished clip is sealed with the family key
  (`clipSeal` → `sealBytes`, the file name as the associated data) and uploaded by the TABLET into one
  folder of its own, "הצצות KidsPlayer", under its own tag (`kpPeek`) and name prefix
  (`kids-player-peek-`, extension `.kpclip`), as opaque bytes (`application/octet-stream`). Only a
  sealed clip may use that type (`multipartEnds`, `OPAQUE_MIME`). At the stated bitrates a two-minute
  clip is about 7 MB, so it goes through an upload session, as recordings above 5 MB do.
- **Playback.** The phone lists the folder's clips by tag, downloads one, checks its size, opens it
  with the family key and plays it. The playback type is read from the bytes (`peekClipType`: MP4 by
  its `ftyp` box, WebM otherwise).
- **Retention.** 30 days by Drive's own creation stamp (`PEEK_KEEP_MS`). The app sweeps the clips at
  launch, 1.5 s after the remote control starts, on whichever device opens it; one sweep removes at
  most 25. `peekRetentionPlan` names a file only if it carries the clip tag AND the clip name prefix,
  is older than the cutoff, and is not in the protected set; a sweep that cannot read the backup's id
  removes nothing. The cutoff is read on the database's clock, and only once a device has measured it: a device whose clock nobody measured removes nothing (v1.3.1, review item 4). No server runs a clock, so a clip can outlive 30 days when no device is opened in
  that time (§14.2).
- **Live view.** WebRTC between the two devices with `iceServers: []`: host candidates only, so the
  picture needs the same local network, and nothing relays it. The phone creates a receive-only
  connection and writes its offer, sealed, to `sig/<session>/phoneoffer`; the tablet answers into
  `sig/<session>/tabanswer` after ICE gathering (at most 3 s). AAD = the node's identity (§4.2), so a
  ciphertext copied to another node opens nowhere. The phone waits up to 15 s for the picture;
  otherwise it shows "no link", and the clip still comes. The phone's stop removes the offer; the
  tablet's end removes the answer.
- **Limits by design.** Mobile data cannot carry the live view (there is no relay). Without the new
  database rules (REMOTE_SETUP.md) the live view cannot connect; the clip still records and uploads.
- **What the database operator can see** of a peek: what any message shows (§4.4 and the privacy page): a random session
  id, that an offer and an answer exist, when they were written, and how large they are.

## 8. Desired state ("wants") — anything that lasts

| Want | Value | On the tablet |
|---|---|---|
| `lock` | `on`, `afterMs` (0–12 h), `durationMs` (0 = until released), `tablet` | "N more minutes, then rest": a countdown chip, then the app's own rest screen. `tablet: true` also asks Android to pin the screen (best effort) |
| `contain` | `mode: app \| folder \| site \| off`, `folderId` (folder), `siteId` (site: `sc:` + 8 hex, one of the tablet's own approved sites), `durationMs`, `grain` (site only: `page` = the page the child is on when the lock arrives, named by the tablet; absent = the whole site) | the app's own padlock: held in the app, in one folder, on one approved website, or on the page the child is on (v1.2.1, §8.1; `grain` v1.3.0). A `mode` this build does not know is refused, never read as a release; `off` is the one release (v1.3.2) |
| `dim` | `pct` 0–100 (0 = off) | the app window's brightness, never below 5% — below that a tablet looks switched off, and a child who cannot see the screen cannot be shown why |
| `fx` | `off`: `true` or `false` (`true` = the call effects are off on this device) | the device's own call effects (§14.4b): off HIDES the effects tray, drops every effect at once (mid-call too; the call goes on), sends no reaction and gives no quality line; on brings them back. Stored on the tablet only (`remote.call.fx.off`, never in the Drive document) and reported in its status as `fx: 'on' \| 'off'`, which is the one state the phone shows. A tablet below 1.3.2 is not offered the switch (`FX_FROM`). Released by the tablet's own release-all, behind the parent code |

- **`volmax` is retired (unreleased, 31.12.2026).** The media volume is set once, with `volume` (§7), and nothing holds it afterwards: the child changes it again with the device's buttons. A `volmax` still sent by an older phone is an unknown standing request: no tablet remembers it or even judges it. The rules and the emulator keep admitting its shape on purpose, so nothing needs redeploying.

- **Applied once per stamp**, and only if still valid at that moment: a "lock for 30
  minutes" that reaches a tablet 40 minutes later is answered `expired` and never
  applied. Durations travel as durations, resolved against the server clock — neither
  device's own clock stretches a lock.
- **After that the tablet's own mechanism holds it.** The lock becomes a record on the
  device (`remote:lock`), the containment becomes the padlock's own stamps, and the dimming
  becomes a device setting re-applied at every launch. The remote lock is
  the *device's*: it holds on the profile picker too, and across a force-close.
- **Decided on 28.12.2026, in the code since v1.3.2.** When the lock record cannot be written, the lock is not applied, neither in memory nor on disk, and the phone is answered "not done", the same rule as for commands. `setRemoteLock` (`app.js`) writes the record first and changes nothing when the write is refused; `test/remote-wiring.test.mjs` pins it.
- **The hard promise.** Everything a phone set is released on the tablet with the
  parent code: the rest screen's own "open for parents", the padlock, and — for the
  dimming, which has no screen — a "release everything set from afar on
  this device" control in the parent screen there.
- **A released state stays released.** The want was consumed when it was applied, so
  coming back from the background does not re-impose it. The phone hears how it ended —
  `released` (the code, on the tablet), `ended` (its time ran out), `changed` (a parent
  replaced it there) — instead of reading "done" for ever. (A request whose handler was
  cut off by the device changing role is applied again; applying twice is harmless.)
- **Queued only while it is still meaningful.** If the phone has no network, a want is
  kept (one per device and name) and sent with its *original* stamp when the network
  returns — unless it has expired by then.
- **One write at a time per request node, and a look before a late write.** A queued
  request flushed late used to race a newer one for the same node, and the last to
  *land* won — "release" pressed, "sent" shown, tablet still locked. Every write of a
  standing request now takes its turn in a per-node lane; a queued request first reads
  what is at the node and never goes over a newer one (another parent's phone may have
  asked meanwhile) — it is reported "replaced by a newer request"; and a write the
  database *refuses* is dropped and reported, never retried for ever.
- **The parent code on the rest screen opens the lock that is ON.** That door also
  opens the profile's own screen-time break, which no phone asked for — and a lock a
  parent set for *later* ("ten more minutes, then rest") is not on that screen, so
  opening the break in front of it no longer cancels it silently. "Release everything
  set from afar" is the door for a lock that is still counting.
- **The tablet rested.** The profile's own break counts from the child's first video on
  the wall clock, and it went on counting through a lock set from a phone: a child
  locked for an hour came out of it straight into "the tablet is resting", and a parent
  who pressed "release" watched the tablet stay locked — by the other break — while the
  phone said "released". When a remote lock that had **begun** goes away (its time ran
  out, the phone released or replaced it, the parent code opened it, "release
  everything"), the device stamps that moment in the same step that drops the lock, and
  every break countdown armed before it starts over at the next video
  (`remotelogic.armedAfterRest`). A lock cancelled while still counting down is not a
  rest; a rest stamped ahead of the clock is not believed (the breaks would silently
  stop until the clock caught up).
- **Nothing is drawn over a lock, and no screen is taken with a video's fullscreen
  still up.** The rest screen leaves fullscreen itself (a lock from a phone lands in the
  middle of a video far more often than the profile's own break does); so do "home",
  "switch profile" and the folder-lock landing. Launching the app or switching child
  during a lock puts the lock back on top at once instead of five seconds later, and
  the locked folder or website is opened when the lock ends. A break that ends under a
  *websites* lock returns to the websites screen — and reopens a locked site — never to
  the videos.

### 8.1 The website lock (v1.2.1)

A parent locks the child to ONE approved website for a set time. It is the same `contain` want as
the app and folder locks, with `mode: 'site'`. Four decisions, taken with the user while this was designed:

- **By id, from the profile's own list, never a typed address.** The phone shows a picker of the
  profile's approved sites (its own copy of the shortcut rows) and sends the row's id: `sc:` plus
  8 hex digits of the address. A typed address would be a second way onto the child's websites
  that skips the approval the list already records. The tablet resolves the id against its OWN
  rows for the active profile and is the authority: a row it does not hold, a row that is not
  `https`, or a site with no allowed rule is refused `no-site` before anything is written.
- **The whole site unless the page is asked for (v1.3.0).** The phone sends a grain only for a PAGE
  lock (`grain: 'page'`). Without one the grain is `host`, the whole site, exactly as in 1.2.1. The
  page is named by the TABLET, the only device that can see it: see *Page lock* below.
- **It replaces an app or folder lock on the same profile.** One containment slot per profile, as
  before. When the new lock is a folder or site lock, or replaces a site lock, an open viewer is closed first.
- **Released in the same release (1.2.1), not earlier.** The tablet's own padlock releases it with
  the parent code, like every other restriction set from afar (the hard promise above).

**Version gate.** The phone reads the tablet's app version from its device record. Below
`SITE_LOCK_FROM` (1.2.1), or when the version is unknown, the button and the picker are disabled
and a note says why. It never sends a lock that an older tablet would ignore.

**Page lock (v1.3.0).** The phone's site section has a second button, "נעילה לדף שהילד נמצא בו". It
sends the same want with `grain: 'page'`. The tablet names the page, because the phone cannot see it:
the native viewer reports the URL it tracks (`KidsWeb.currentUrl`, the URL its history hooks keep), or
an empty answer when no viewer is open. The page must lie on the chosen approved site (that site's own
rules must match it). If it does, the lock is written the way the local page lock of v1.0.76 writes it:
the page's URL under `containSiteKey` and grain `prefix` under `containGrainKey`. The child is then held
inside that page's prefix, and no address goes back to the phone. Otherwise the want is refused
`no-page` before anything is written, and the lock that was there stays. The page is read BEFORE the
viewer is closed, because closing it clears the tracked URL. A page lock needs a tablet on
`PAGE_LOCK_FROM` (1.3.0) or later: an older tablet would read the request as a lock on the whole site,
so the phone disables the button below that version and says why.

**Correction, found while building it.** The local page lock of v1.0.76 (the padlock in the viewer)
took its page from `lockCandidateSiteUrl`, which is set only when a viewer OPENS. A child who had
navigated on was locked to the page the viewer was opened on, while the parent was offered the page on
the screen. The padlock now reads the current page the same way the remote lock does, before it closes
the viewer.

The site a remote card closes (§7, the cards) had the same fault: it came back on the page the viewer
was opened on. `remoteCloseSiteForCard` reads the page before it closes the viewer now, with the same
fallback, so the site returns where the child was (1.3.0 tree, released 27.12.2026).

**On the tablet, under the lock.** The child lands on the websites screen with the locked site
open. A tile tap on any other site opens the locked site instead. An approval of a blocked page
returns the child to the locked site. A break that ends under the lock lands the child there, not
in the gallery. A video card's website return goes to the locked site too (`siteReturnPlan`).

**Bounds, stated rather than hidden:**
- A site added or removed on either device reaches the other with the next Drive sync, because the
  rows travel in the Drive document. Until it arrives, a press for a site the tablet does not hold is
  refused `no-site`, and nothing starts.
- A device without the native website viewer (a TV box, a browser) refuses `native`.
- A site whose allowed rules were all removed is refused with the same `no-site` answer. Its
  sentence says the site is not on the profile's approved list, which is the nearest true statement;
  the phone cannot tell the two cases apart.
- An approval during a site lock keeps the child on the locked site, by design: an approval must
  never be a way out of a lock.
- Within the locked site, the viewer's host rules decide what opens, as for any locked site.
- A containment want whose `mode` is none of app, folder, site or off is refused (v1.3.2). Before v1.3.2 it read as `off`, which ended a containment lock (`remotelogic.js`, `containPlan`). The dimming reads a bad value as none, because the one unsafe reading of a bad dim is a dark screen (`dimLevel`). **Decided on 28.12.2026, in the code since v1.3.2:** the refusal happens at the read. The tablet ignores such a want as it ignores any malformed standing request (`readWant` returns nothing, so nothing is applied and nothing is answered), the lock it would have ended stays, and the phone's panel can send only the four modes. `containPlan` refuses the mode as well, as a second layer.
- **A store that refuses a standing request (v1.3.2).** A lock or a release is written first: if the store refuses the write, nothing changes, the phone is told "not done" (`error`), and a refused release leaves the lock standing. A dimming level is applied on this device for the session and the phone is still told "not done", because a restart would give the stored value. The rest stamp (`remote:rested`, written when a lock that held the tablet ends) is best-effort: if the store refuses it, the lock is kept and a restart forgets the rest. A containment lock writes several keys, which is not one transaction, so a refusal midway can leave some of them written. That is a bound, stated here and not fixed.
- The containment commands name no profile, for app, folder and site locks alike. A lock applies to the
  tablet's ACTIVE profile when it arrives. If the child switched profile between the phone's picker and
  the press, the site is looked up in the new profile: it is refused `no-site` unless that profile
  approved the same site. A profile field in the want is the fix; it is not made in 1.2.1, because it
  changes the want's shape on both devices.

**Pre-release review (1.2.1).** One independent reviewer read the diff without writing it and reported
six findings. Each was checked against the source before any change. Fixed, each guarded by a test that
is proven red on a planted regression:
1. A lock that ran out while the child was inside the locked viewer left that native view open, and the
   padlock then offered a new lock. Whatever ends a site lock now closes its viewer first (`clearContainment`).
2. A crowded device registry (more than `MAX_DEVICES`) was reported as a whole list, so the cards it did
   not reach were deleted. `state().listed` is false while the registry is crowded.
3. A lock released because its site vanished was reported to the phone as released with the parent's
   code. It is `ended` now.
4. A site lock whose viewer would not open was announced as "on the site". The toast now says the site
   opens when the child returns to it, and the lock still stands.
5. A site address or page grain left by an earlier site lock was kept under an app or folder lock. Each
   mode now clears the other modes' keys.

The sixth finding is the profile bound above, recorded and not changed. The tablet-side fixes are not
browser-verified; TESTING.md item 12 covers the first one on a device.

### 8.2 The screen rule and the permanent service (v1.3.0)

Before v1.3.0 a tablet was deaf with its screen off: its connection closed when the app left the
screen, so a command from a phone waited until someone picked the tablet up. A child's tablet is
mostly off-screen, and the requirement is seconds, not minutes. Two decisions answer it. Both are in
the code, and both are pinned by tests.

- **The permanent service.** A controlled device whose engine is `ready` (`remotehost.serviceWanted`)
  starts `RemoteControlService`, a native foreground service of type `specialUse` with a
  low-importance, silent notification ("שליטה מרחוק פעילה"). The press that switches remote control on asks for the notification permission in the same press (v1.3.1, review item 9; `POST_NOTIFICATIONS` is declared since v1.0.64, so no new permission): without it the service still runs, but neither its notification nor the wake's is shown, and the notifications row of the remote tab says "התראות כבויות" and offers the button again. While it runs, the connection stays open
  with the screen off (`keepsConnection()`: the screen is on, or the device is wanted and the native side confirmed its service started, `serviceOn === true`). The service is started only from the
  foreground, because Android 12+ refuses background starts: `servicePlan` asks for a start only while
  the screen is on, asks again when the screen comes back (an idempotent re-start), and stops the
  service whenever the device is no longer wanted. The service is `START_NOT_STICKY` and has no boot
  receiver, so a reboot needs one opening of the app. `MainActivity.onDestroy` stops it, because the
  WebView engine dies with the activity. Its own 25-second native beat (`BEAT_MS`, delivered as
  `remoteBeat`) calls `engine.beat()`, which writes the device status even when nothing changed. Exit
  (`remoteQuit`) stops the service before the connection closes. `syncService` is the only place that
  starts or stops it.
- **The screen rule (R11).** A command or a want that needs the app is not judged, remembered or
  answered while the screen is off. The three silent verbs `volume`, `screen` and `dim`
  (`SILENT_VERBS`) run at once and wake nothing, and so does a call's `cancel` (v1.3.2, N3: it only
  ends a ring and wakes nobody); everything else waits. A waiting command stays in the
  mailbox, and the app is woken once for it (`wakeScreen` → `remoteWake` → a high-priority notification
  whose content and full-screen intent open the app; `WAKE_MEMORY` remembers 64 keys). The pass that
  follows `setScreen(true)` runs it at once, and a deferred re-check every 5 seconds (`DEFER_RECHECK_MS`)
  covers what that pass cannot see. A waiting command still expires on its own life: a pass that finds it
  expired answers it like any other. `screenPlan` waits only for an explicit `screenOn === false`, so an
  unknown screen state never blocks anything.

**Known bounds.** A ping waits for the screen like any non-silent command, so an off-screen ping is
answered when the tablet is next on screen; until then the phone shows it as sent and not yet answered.
The wake notification can stay in the shade. On Android 14+ its full-screen intent needs a special
access that the person holding the tablet grants. The service's notification is the visible price of
"always listening", and it is the one thing the family sees.

- **A refusal the native side does not report (review F4).** `KidsNativePlugin.startRemoteService`
  answers `started` when the start call returns. `RemoteControlService.onStartCommand` can still refuse
  at its foreground promotion (a missing grant, an OEM policy): it then ends itself, and nothing reports
  back. The device keeps `serviceOn === true`, so it holds its connection with the screen off until the
  screen comes on, and that asks for the service again (`force`). Until then no service runs, and the
  connection ends with the process. A refusal the JS side sees (`started: false`) is handled: `serviceOn`
  becomes `null`, and no connection is kept behind a dark screen.
- **The wake repeats under load (review F5).** The wake is posted with `setOnlyAlertOnce(true)`, so a
  re-post while it is up does not sound again. `WAKE_MEMORY` (64) forgets the woken keys when it fills,
  so a flood of more than 64 waiting commands posts the wake again.
- **One wake text for every reason (review F7, open).** "ההורה מחכה לחיבור" is shown for a waiting lock
  as well as for a waiting message, where it may read oddly. The wording is a product decision that has
  not been taken.
- **The beat is a write nobody watches (review F2: kept; the owner confirms it before the public
  release).** The 25-second beat writes the status about 3,456 times a day per tablet with the screen off
  and no watcher. It is the one exception to "a device nobody watches writes nothing" (§6), kept because
  the requirement is seconds: a fresh status is what makes the parent's card believable. The writes count
  against the family's shared free database plan (§13).

**Verified in node:** `test/remote-screen.test.mjs` (the pure rules), `test/remote.test.mjs` (the rule
across two engines, including "the screen coming back runs it with no tick"),
`test/remote-wiring.test.mjs` (the one switch, the platform wrappers and the app's wiring),
`test/remote-native.test.mjs` (the manifest, the service's declarations and the byte-identical copies), and
`test/remotehost-wake.test.mjs` (a rebuild for another address keeps a running service, and a refused start
holds no connection behind a dark screen: two engines and a stubbed native service).
**Not verified on a device:** Doze, swipe-away, the notification's look, reboot, the wake's delivery and
full-screen launch, and the first full-screen prompt. TESTING.md, "Permanent service and the screen rule
(v1.3.0)", lists them.

## 9. Transport

`rtdb.js` — REST and server-sent events over the WebView's own `fetch`. No SDK, no
bundler, no dependency.

- Requests carry nothing but a path and a body: no cookies, no referrer, no cache, no
  header of ours (the stream adds `Accept: text/event-stream`).
- Writes go out as real `PUT`/`PATCH`/`DELETE`; if the network refuses those verbs the
  client falls back to `POST` with a method override and stays there.
- A request with no answer in 6 s is a timeout, never a hang — and a write that timed
  out on the plain verb is, once in a while, tried on the override route too (a filter
  that *swallows* the preflight never answers at all, and without this the fallback was
  never reached on exactly the networks it exists for). A `200` that is not JSON (a
  captive portal) is an error, never "an empty node". A response body is read up to a
  ceiling (2 MiB; 512 KiB for a polled mailbox) and no further.
- The stream has a staleness watchdog (90 s; a stream that opened, never heard a
  keep-alive and went quiet doubles it — 180, 360, up to 600 s — instead of flapping)
  and reconnects with backoff (1 → 30 s). **A stream that closes is read at once** (v1.3.1, review item 13): the close of any stream — the watchdog's, a cut one, a renewal that never answered — reads the node once, so a command written in that silence does not wait for the renewal's backoff. That read says nothing about the link, which the stream's own attempts still judge. **A stream earns a fast reconnect by
  holding**: only one that stayed open 30 s resets the failure count, so a path that
  opens a stream and cuts it straight away is counted as failing and reaches the
  fallback built for it. After three failed connections a device **polls every 5 s**
  instead and tries the stream again after 5 minutes. Polling is plain REST and does not
  hold one of the project's simultaneous connections (§13).
- **Poll cadence (v1.3.0; the polling fallback only).** A tablet that nobody is using polls its
  inbox every **10 s** (`IDLE_POLL_MS`) instead of 5 s. "Nobody is using it" means: no touch or
  key for `IDLE_AFTER_MS` (2 minutes; `remoteTouch` is called from the one input handler, and a
  return to the foreground counts too); no video playing, no call, no card or dialog, no clip
  being recorded (`remoteInUse`); and no parent watching it (a live watch lease). The idle wait
  is bounded: `IDLE_POLL_MS + TICK_MS + 2 * SEND_TIMEOUT_MS` must stay below the shortest command
  life, the ping's 30 s (v1.3.1: a send may take two timeouts, the write's second route), and `test/remote-cadence.test.mjs` pins it. So a momentary command
  reaches an idle tablet in time, and a command that arrives after its life is refused as
  expired, never run late. A flood's backoff is never lowered by the cadence, and a parent's
  phone keeps 5 s. Streams are unchanged: a stream pushes, so there is no interval to slow.
  **Not measured:** the battery saving on a device, and the database's keep-alive interval.
- "No internet" is said when a stream could not be *opened*; a database that answered
  with more than a mailbox holds is a flood (§4.4), not a dead network.
- The client refuses to write at the database root, whatever the rules say.
- A database address must be `https` (plain `http` only for the loopback dev emulator),
  with no credentials, query, fragment or `.json`.

## 10. The parent's tab ("שליטה מרחוק")

The seventh tab of the parent screen, on every device, behind the parent code.

- **Off / needs backup / needs a database**: says which, and what to do
  ([REMOTE_SETUP.md](REMOTE_SETUP.md)).
- **This device**: its name, the "this is a parent's device" switch, and whatever a
  remote parent left on *here* with the release control (§8).
- **The family's devices**: a card each — connected or last seen, child, screen, video,
  volume, battery, locks — with the commands and desired states of §7–§8 (the recorded
  message of §7.1 among them: record or pick, "play at once", send), the result of each
  press, and "remove from the list".
  **The list is collapsed (v1.4.3, user decisions 31.12.2026)**: a device is ONE ROW (its dot,
  its name, the one-line status, the word "מחובר" / "לא מחובר" / "הורה"), and a press on a row
  opens that device's controls UNDER the list; one device is open at most, and a second press
  closes it. Closing only hides the controls, so a recording that was chosen and a text that was
  typed stay (the row then says "📎 הקלטה ממתינה"). The rows are ordered connected first, then not
  connected, then the parents' devices, **and that order is settled once a visit, on its first
  whole list**: after that a row never moves, and only its dot and its word follow the
  connection (`remotelogic.deviceRowOrder`). A status arrives every few seconds, and a row that
  jumps under a finger sends the press to another child's device. A device that joins later goes
  below the rows already shown. Nothing is open when the tab comes on screen, except when the
  family has exactly one device to control (`deviceAutoOpen`), and a device that holds a
  recording not yet sent stays open across visits. The next visit settles its own order.
- **Advanced**: the same-press windows; the family's own database address (§13); the
  **self-check** (§10.1: the database, this device, the links, and the two sound checks, each
  its own button); the activity log (the last 100 things sent and received, on
  this device only); reset pairing; switch off.

The tab is live only while it is the tab on screen — that is what starts and stops the
leases of §6.

Its top line always says where things stand, in this order: no database in this build →
no WebCrypto → switched off → the database refuses (check the rules) → no internet →
connecting → **the mailbox was flooded — reset pairing** → **waiting for the server's
clock** → connected (or "connected, updating every few seconds" while polling). Every
line a parent reads is produced by the pure layer (`remotelogic.linkText`, `wantText`,
`refusalText`), never composed in the DOM code.

### 10.1 The self-check (v1.3.2)

Four groups, in this order. The press runs the first three and never a sound or a wake; the sound group is never run by it. One of the three is not free of effect (below): the links check spends one YouTube quota unit.

1. **Database** — the engine's own rows (§12): the cipher, the clock, an encrypted round trip, and the probes that
   the rules *deny* what they must (writes, reads, shape, names, the standing request `fx`, the clock). Each probe writes and removes its own node. The standing-request probe writes under a random device id of its own, never under this device's inbox, so a standing request that a parent's phone writes into this inbox while the probe runs is not removed with it. When the database address cannot be read, the group is one ❌ line that says so. When the clock cannot be measured, nothing below it can be judged: the rules group is one ➖ line that says "לא נבדקו: מדידת השעון נכשלה", and the failing clock row stays.
2. **Device** — read-only. Notifications, camera and microphone, device admin, location (optional), the wake token, the battery, the app
   version. The status read (`getDeviceStatus`) only reads the volume, the brightness and the battery: it changes nothing, the media volume included.
3. **Links** — Google Drive (a silent read, never a sign-in prompt), the YouTube key (one YouTube quota unit per press: a video
   id that does not exist; a 403 is recorded in the app's key state exactly as a real call records it), and the wake relay's
   configuration. The press spends that unit, so this group is not free of cost.
4. **Sound** — a test ring (`SELF_RING_MS`, 4 s, the app's own tune at the tablet's own media level) and a self-wake (a plain
   wake of this device through the relay, to its own token). Each is its own button, behind a warning, and runs only
   when pressed.

Three checks changed in the v1.3.2 review. The battery row reads the native status through `batteryReading` (E1):
the raw object carries no level the judge can read, so the row never reported one. The rules rows include the
standing request's own door (`rules-fx`, E2): a database still running the v1.3.1 rules refuses it, and the row says
the rules must be pasted again (`diagnoseLine`'s denied answer). The test ring answers `busy` when a call ring is
already sounding (A5), so a self-check never silences a real ring.

The judgement is pure (`selfchecklogic.js`, which imports only `remotelogic.js`): one judge per probe, a doubt is never
✅, and a probe that throws is ❌ with a fixed reason and no text of its own. The platform reads answer with their own `ok` (`platform.js`: `mediaPermissions`, `adminStatus`, `locationPermission`, `fcmTokenRead`, `notificationsRead`): an answer this build cannot give (no bridge, or no literal `ok`) is ⚠️ "לא נבדק כאן", and a call that failed is ❌ "לא נבדק: שגיאה", because a failed native call is not a build that cannot check. A probe that does not answer within `CHECK_TIMEOUT_MS` (15 s) is ⚠️ "לא ענה בזמן, נסו שוב": a slow network is not a broken device. The checks of one press run together (`runChecks`), so the press waits for its slowest check, never for the sum of them. The probes are built in `selfcheck.js`,
the only module that reaches the platform, Drive, YouTube, the relay and the sound, and `app.js` hands them to the tab.
The self-wake is stamped with `remotehost.remoteWakeNow()`, the same clock a real wake uses. On a device that holds no relay
address or secret the self-wake sends nothing and its row is ➖ "לא נבדקה — ממסר ההשכמה לא מוגדר במכשיר הזה" (the probe's
own code `unset`, a skip): the relay's row already warns that it is not set up, and ❌ is kept for a relay that was asked
and did not answer (`unavailable`). A self-wake confirms only
that the relay and Google accepted the request: whether the notification arrived is for the parent to look at, since the
app has no receipt from the notification (a known bound: a native receipt would need Java changes, not made here).

The report (`reportText`) is a title, the time, and the rows in order, each under its group's title. Every line is a fixed
Hebrew phrase keyed by its check and level; no probe's own text is copied, so a token, a key or an address cannot reach
it. The report is copied or shared on the device only, and nothing sends it anywhere. A database row's line uses fixed codes too: a detail that is not one of them, or a plain HTTP status, is left out of the line (`diagnoseLine`). When a share cannot reach a share sheet, the tab says so: a report that was only copied is named as copied, and a failed share is a warning on the screen.

Guarded by `test/selfcheck-wiring.test.mjs`: the press runs the device and link groups only (never a sound or a wake);
each sound button carries the warning and runs one named check; `selfcheck.js` imports nothing of the app or the tab and
names no capture API; the self-wake uses the phone's own clock; the report is built from the rows on screen.

## 11. Modules

| Module | Role | Imports |
|---|---|---|
| `remotelogic.js` | every pure decision: ids, paths, payload readers, verdicts, plans, the SSE parser, the texts | nothing |
| `remotecrypto.js` | key, derivation, `seal` / `open` | nothing |
| `rtdb.js` | REST + SSE client | `remotelogic` (three constants + the parser) |
| `remote.js` | the engine — both roles; everything it touches is injected | `remotelogic`, `remotecrypto` |
| `remotehost.js` | builds the one engine, reads the settings, owns enable / rotate / disable | remote, rtdb, remotecrypto, remotelogic, settings, platform, keys (and `update.js`, dynamically, for the app version) |
| `medialogic.js` | the pure half of a recorded message (§7.1): what may be sent, what a tablet may play, what each answer of Drive means, the card's phases, the retention plan | nothing |
| `drivemedia.js` | the Drive door for recordings — upload, info, download, sweep — over the WebView's own `fetch`; it is **handed** its token and never signs in | `medialogic` |
| `peeklogic.js` | the pure half of the overt peek (§7.2): the session's shape, the refusal order, the clip's name and ownership, the retention plan, the Drive queries, the playback type | nothing |
| `peek.js` | the overt peek (§7.2): the arming switch, the banner and the chime, the one module that names a capture API, the clip's seal and upload, the live view | `peeklogic`; everything else is injected |
| `peekwait.js` | the phone's wait for a peek's clip (§14.2): the mark read every 5 s on the monotonic clock, the fifteen-minute expiry, the stored waits | `peeklogic`; every I/O injected |
| `ui/peekbubble.js` | the outcome note (§14.2): `createPeekBubble(deps)`, one sticky element, the newest three outcomes, kept on this phone until a tap (`remote.peek.notes`) | `remotelogic`, `peeklogic`; the store is injected |
| `ui/remotepanel.js` | the tab | remotehost, remotelogic, medialogic, search, db, modal, toast |
| `app.js` | the handlers: what "pause" does on this screen; the cards and the recorded message's player; the status; the wiring (the one `driveMedia` door is built here) | all of the above |

Native (`KidsNativePlugin`, both copies): device status, the media volume (one set; no policy, so the volume keys reach the system and nothing holds them), window brightness, text-to-speech. The manifest gains
two package-visibility `<queries>` entries — the speech engine, and the camera app that
"צילום סרטון" hands the parent (without it the button quietly opens the file picker on
Android 11+). The manifest declares **thirteen** permissions since v1.3.0: the six of v1.2.x,
CAMERA, RECORD_AUDIO and MODIFY_AUDIO_SETTINGS for the overt peek (§7.2), and for Phase 2
(§14.3) ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION and USE_FULL_SCREEN_INTENT, and for the permanent service (§8.2)
FOREGROUND_SERVICE_SPECIAL_USE, pinned by name
in `test/remote-native.test.mjs`. `firebase-messaging` merges WAKE_LOCK,
`com.google.android.c2dm.permission.RECEIVE` and ACCESS_NETWORK_STATE into the APK on top of
them. The `<queries>` list is pinned to exactly those two actions.

Phase 2 (v1.3.0, §14.3) adds, in `KidsNativePlugin`: `adminStatus` / `adminRequest` /
`screenOff`, `locationPermission` / `locationRequest` / `locationRead`, `fcmToken` and
`notifyPermission`; and two new classes, `KidsMessagingService` (the wake's FCM receiver) and
`KidsAdminReceiver` (the device admin, `res/xml/device_admin.xml`). The JS side:
`wakelogic.js` (pure, imports nothing), `wakesettings.js` (pure, imports wakelogic),
`wakeclient.js` (imports the two; its one request is injected), `locationlogic.js` (pure,
imports nothing), `locationsession.js` (imports only locationlogic; every I/O injected). The
relay is `tools/apps-script/wake-relay.gs`.

`tools/fake-rtdb.mjs` is the in-process database emulator (it enforces the shipped
rules); `npm run serve` mounts it at `/__rtdb` so two browser tabs can be a phone and a
tablet.

**What could not be READ is never taken for empty.** The feature made three old
assumptions dangerous, and the review found each of them live in the app:

- The engine's own start-up: a state store or a family key that could not be read is
  not "a new device" / "no key" — start-up is retried (every 10 s, six times) and
  nothing is minted or wiped meanwhile.
- `settings.putSetting` reads the whole store **strictly** before it writes it back: a
  read that failed used to be taken for `{}`, and the write that followed erased every
  setting on the device — the family key included.
- The Drive document is built from, and applied over, a strictly read store
  (`getAllSettingsStrict`); a failed read aborts the push or the apply instead of
  uploading an empty settings map over the family's.
- The parent gate (`pin.pinGateMode`): "could not read whether a code exists" opens the
  **verify** pad, never the *set a new code* pad — which would have let whoever held the
  tablet choose the code.

## 12. What is proven, and how

- `test/remotelogic.test.mjs` (pure), `test/remotecrypto.test.mjs` (the cipher's
  properties, stated as the attacks they stop), `test/rtdb.test.mjs` (the transport, the
  rules and the emulator agreeing), `test/remote.test.mjs` (two real engines, the real
  transport and the real cipher against the emulator: "phone taps → tablet acts → phone
  sees ✓", and everything a stranger can try), `test/remotehost.test.mjs` (the family
  key's three writers — mint, reset, switch off — run for real against the emulator),
  `test/remote-wiring.test.mjs` and `test/invariants.test.mjs` (the DOM and app wiring
  node cannot run, pinned at source level), `test/remote-native.test.mjs` and
  `test/platform.test.mjs` (the native half),
  `test/medialogic.test.mjs` (the recorded message's pure rules — above all which files
  the sweep may delete) and `test/drivemedia.test.mjs` (the Drive door against an
  in-memory Drive: every request it makes, each refusal, each timeout, and the sweep
  never naming the backup).
- **Every guard was proven red on a planted regression**, including mutation sweeps of
  the security rules themselves (each freshness, replay, binding and cipher rule removed
  or loosened in turn), of the transport, the rules file and the emulator, of the engine,
  of the tablet-side handlers, and of the recorded message — its pure rules, its Drive
  door and its catalog entry, statement by statement. Every mutant is caught, every
  mutant was checked to still *parse* (one that is a syntax error is red for the wrong
  reason), and an audit confirmed that every assertion of the wiring guards has itself
  been the one that failed. The counts, and what the sweeps found (rules that could be
  deleted with every test green), are in [TESTING.md](TESTING.md).
- **Independently reviewed before release** (the release gate, §15), twice: four
  reviewers that had not written the code — the engine, the security model, the native
  half, the app wiring — and, once the recorded message was built, two more on that.
  Each worked from the source alone. Every finding was checked against the code before
  it was acted on. What was confirmed was fixed together with a test that fails without
  the fix; what was deliberately not changed is stated as a limit in §4.4, §4.7 and
  §7.1. The list of what the reviews changed is in the v1.2.0 entry of CLAUDE.md.
- **And read once more as a whole** when the feature was complete — every hunk of the
  diff, by the session that wrote it, so this pass is thorough but NOT independent. It
  found a way around the forward-only rule (§4.3) and a siren that could leave a tablet
  at full volume (§7), and gave the family key's module its first executed tests; the
  same rule applied (each finding checked against the code, each fix with a test that
  fails without it).
- **Browser-verified end to end** with two tabs against the emulator, a stubbed native
  bridge and an in-memory Drive. **The Gradle build passed** (`npm run apk`,
  2026-12-24; the packed APK's permission set is v1.1.1's, unchanged), **and a real
  Firebase project passed the self-check from a desktop browser** the same day (every
  row, plus a full round trip between two engines — TESTING.md has the numbers). **Not
  verified yet**: a real device — the self-check from inside its WebView and the
  recorded message's Drive transfer included; see the device checklist in
  [TESTING.md](TESTING.md).

## 13. Limits and costs

The Spark plan allows **100 simultaneous connections, 1 GB stored, 10 GB downloaded per
month** — per *project*, which means **shared by every family using the same build of
the app**. (Verified against Firebase's own documentation on 2026-12-21: no payment
method is needed; the connection limit cannot be raised on Spark; a plain REST request
does not count as a connection, an open stream does.)

- **Exceeding a monthly quota switches the database OFF until the next month** —
  Firebase's wording for a Spark project is that the app "will be turned off for the
  remainder of that month". For a database built into the APK that means remote control
  stops for **every** family on that build at once. Nothing else in the app depends on
  it (the library, the backup and playback never touch this database), and a tablet's
  already-applied locks keep working — they are local records (§8).
- **A rough capacity estimate (an estimate, not a measurement):** about 100 devices can
  hold a live stream at the same moment — foreground tablets plus open remote tabs — and
  the rest fall back to polling, where one poll is ~1–2 KB every 5 s (≈1–1.5 MB per
  device-hour on screen). 10 GB a month is therefore in the order of **7,000–10,000
  device-hours of polling**, far more when most devices stream. A few hundred moderately
  active families fit comfortably; an APK distributed widely does not, and one abusive
  client writing noise (§4.4) spends the same quota.
- **Whoever builds the APK decides** whether to bake a shared database in
  (`REMOTE_DB_URL` in the gitignored `keys.local.js`) or to ship without one and let
  each family bring its own ([REMOTE_SETUP.md](REMOTE_SETUP.md) covers both).
- **The published build ships one** (the maintainer's decision, 2026-12-24, taken with
  the cost stated): no family has to set anything up, and every family on that build
  shares one free project. Anyone on the internet can spend its quota (§4.4, first row),
  which switches the feature off for all of them until the next month — and does nothing
  else: nothing can be read, and no tablet can be made to do anything. What the decision
  obliges: the project's Usage tab is looked at after each release; a family may leave
  for a database of its own at any time (the tab's "מסד נתונים משלנו"); and the address
  can be replaced in a later release — the family key lives in the Drive document and
  the mailbox address is derived from it, so no pairing is lost, while a device still on
  the older build stays on the old database until it updates, and nothing stored in the
  old one is carried over.

- A tablet holds one connection while the app is on screen, and while the permanent service runs
  (§8.2) with the screen off. A phone holds one only while the remote tab is open. An unwatched tablet
  writes nothing, except the permanent service's 25-second beat: about 3,456 small sealed status records
  a day per tablet (86,400 s / 25 s), the one standing write cost of this feature. A device that cannot
  get a stream polls (no connection held), so running out of connections costs latency
  (≈5 s), not function.
- Stored data is a few kilobytes per family; receipts are pruned after 10 minutes.
- **A recorded message costs this database one padded envelope** — the recording itself
  goes to the family's own Drive (§7.1): up to 64 MB of the family's storage and of the
  phone's upload per recording, kept a day and until the next one is sent.
- **A family can use its own database** — the tab's advanced section takes an address,
  stored as a synced setting, which overrides the one built into the app for that family
  only. That is the escape hatch if the shared project is ever exhausted or abused.
  A blank field — also one left holding only spaces — goes back to the built-in one;
  anything else must be a usable address or nothing changes (`rtdb.typedDbUrl`).
  The tab has TWO fields for that one address (the setup box while nothing is
  configured, the advanced section afterwards): whichever stores it, one answer is on
  screen and the advanced form shows what is stored — and that form is read again with
  every visit, because one that still shows an address another device has since replaced
  would write the old one back for the whole family. For the same reason it follows the
  address while the tab stays OPEN: the host builds a new engine only when the address
  changed, and the form is read again with it — never on a timer, and never over text
  that is being typed (a field that was only tapped is not being typed in). An answer
  that was given about the previous address leaves the screen with that address. And a
  removal, like a save, says so when the other devices were not told (no working
  backup): they stay on the address this device has just left, in another mailbox.
- There is no App Check: it cannot attest a sideloaded APK. Noise is therefore possible
  (§4.4) and bounded only by the rules' size limits and the plan's quota.

## 14. Phasing

### 14.1 Shipped in v1.2.0

Everything in §3–§13 — the foundation, and the first of the two media features: **a
recorded message from the parent to the child** (§7.1). It was built so that it needs
**no camera or microphone permission at all** (true of v1.2.0; since v1.3.0 the parent's camera-app button needs CAMERA, §16): the recording is made by the phone's own
camera app (or picked as a file) in the parent's hands, and the tablet only plays.

### 14.1a Shipped in v1.2.1

The card fix (§10: a device card leaves the parent's tab only on a whole list) and the website lock
(§8.1). No new permission, no new Google scope and no new command verb: the website lock is a value
of the existing `contain` want. The public privacy page already names what the database operator can see, by kind: that a lock
request exists, without its details, and when and how big it is. A site lock is that same kind of
record; its site id stays inside the encrypted envelope. The pre-release review's findings are in §8.1.

### 14.2 The overt peek — built in v1.3.0, not yet run on a device

**Overt peek** — a short clip (video + sound) to Drive on demand, and a live view over
the home Wi-Fi (WebRTC, device to device, signalled through the `sig/` nodes, §7.2).

**Why it is its own step.** It is the first thing that would make the app *able* to
capture. It needs `CAMERA` and `RECORD_AUDIO` on the child's device — a change to the
manifest's permission list, a runtime grant, Android's own indicators — and its whole
safety argument (the indication cannot be defeated, capture stops with the foreground,
the on-device switch really is local) is about behaviour only a device shows. This
version was written with no Android SDK and no device. Shipping capture code that has
never run on one would be the opposite of the rule in §4.6. It was built in v1.3.0 on the
user's instruction (2026-12-25) without a device session: the device checklist in TESTING.md is
what is open.

Design constraints (all implemented in v1.3.0, §7.2):

- **armed on the tablet**: a device-local switch behind the parent code, **off by
  default, never synced** — a stolen key cannot turn it on from afar;
- **non-defeatable indication**: a banner across the screen and a chime for as long as
  anything is captured, in addition to Android's own indicator; foreground only;
- an entry in the activity log on both devices for every capture;
- clips are files in the family's own Drive, with a retention sweep — the recorded
  message's Drive door (`drivemedia.js`) is the place, with a tag **of their own** (a
  clip of a child must never be listed, kept or swept as "a message from the parent");
- the capture code lives in **one** module, and the no-capture guard (§4.6) is narrowed
  to exactly that module in the same change.

**Decided with the user on 2026-12-25** (parameters; all implemented in v1.3.0):

- **Clip:** up to 2 minutes, stopped automatically; the parent may stop it sooner.
- **Retention:** clips sit in their own Drive folder, with their own tag, and are deleted for good after
  30 days by whichever device next opens the app. No server runs a clock, so a clip can outlive 30 days
  if no device is opened in that time. Accepted.
- **Arming:** the approval is kept on the tablet across restarts of its app (`remote.peek.armed`), until
  the parent takes it away, and it is bound to the family key it was given under: switching remote control off or replacing that key takes it away too. Arming and taking it away both need the parent code on the tablet.
- **Permissions:** `CAMERA` and `RECORD_AUDIO` approved, for video and sound. The manifest's six-permission
  pin became nine (MODIFY_AUDIO_SETTINGS is the third, which the WebView's audio grant requests
  with RECORD_AUDIO), changed on purpose, with the guards reshaped for the one module. Since v1.3.0
  CAMERA also gates the camera-app button of §7.1 (§16). Phase 2 (§14.3) then made the nine
  **thirteen** (the two location grants, USE_FULL_SCREEN_INTENT and, for the permanent service (§8.2), FOREGROUND_SERVICE_SPECIAL_USE).
- **Viewing:** clips play on the parents' phones only. A live view works on the home Wi-Fi; otherwise only
  the Drive clip is available.
- **Order of the two stage-1 features (Claude's proposal, not the user's words):** the page lock (§8.1) first, because it needs no permission and no
  capture code; then the peek.
- **Decided in the build:** the capture route is the WebView's `getUserMedia` with `MediaRecorder`, and
  the live view is WebRTC over the `sig/` nodes on the local network, with no relay. The device session
  confirms both.

### Feedback to the parent — the entry line, the mark, the wait and the bubble (decided with the user on 31.12.2026; built, not yet run on a device)

The parent's phone hears about a peek at both ends, and says so where the parent is looking.

- **At acceptance.** The tablet's `ok` answer to a `peek` start is the moment the phone's wait
  begins (`peekWait.begin`, from the viewer's `accepted` callback). The live box says so at once,
  in the words the user chose: "הטאבלט נכנס להצצה. הסרטון יהיה מוכן בעוד מספר דקות."
  (`PEEK_WAIT_TEXT.waiting`). A refused start begins nothing.
- **The tablet's mark.** The tablet writes ONE mark into the peek's own mailbox,
  `sig/<session>/peekclip` = `{type: 'clip', state}`, once its outcome is known. `ready` only after the
  upload succeeded, and only for a
  clip that is in Drive. Every other outcome is `failed`: a seal that fails, a refused upload, a
  peek that ends with nothing to upload. A clip that is not known to be in Drive is
  never announced as ready. A clip that cannot come is reported at once when the tablet knows it, and
  otherwise it expires as described below.
  The mark is written UNLISTED (`sigPut` with `journal: false`): the tablet's start-up sweep
  removes only what it listed, so a phone that was away still finds the mark.
- **The wait.** While a wait is open the phone reads the mark every 5 s (`PEEK_WAIT_POLL_MS`).
  The wait counts the app's LIVE time on the monotonic clock (`performance.now()`), never the
  wall clock, and one look adds at most 10 s (`PEEK_WAIT_MAX_STEP_MS`): a phone that slept for an
  hour has not watched fifteen minutes run. A wait ends
  - on a mark, `ready` or `failed`, at the next look; or
  - as **expired**, once it has spent fifteen minutes (`PEEK_WAIT_MS`) AND a read reached the
    mailbox and found no mark. A read that failed (offline, no engine) says nothing about the
    clip and never expires a wait. A value that opens under no name (`noise`) is a read that found
    nothing, so it cannot hold a wait open for ever.

  Every outcome removes the mark, the expired one included.
- **Across restarts.** The open waits are kept in this phone's own preferences (`remote.peek.wait`:
  a list of `{session, spent}`; a device preference, never synced). The time they have spent is
  written every 30 s of live time and on every outcome. A wait the app was closed in is taken up at
  the next start: its mark is read there, and its outcome shows there. A stored list that cannot be
  read starts nothing.
- **The bubble and the line.** The outcome is said once, in a sticky note at the bottom of the
  screen (`ui/peekbubble.js`). It stays until it is tapped and keeps the newest three outcomes. The
  outcomes not yet tapped away are kept on the phone (`remote.peek.notes`, a device preference, never
  synced): a note the parent did not tap before the app closed is shown again at the next start,
  oldest first, and a tap stores the empty list. The live box shows the line of the newest wait
  (`peekWaitText`); a restart takes up the stored waits again (`remote.peek.wait`). A failure and an
  expiry are shown as errors. A `ready` outcome also reads the clip list again.

**Bounds, stated.** (1) The fifteen minutes are the app's live time: while the app is closed
nothing counts, so a wait can outlive the day, and its outcome shows at the next open. The wall
clock is not used, as CLAUDE.md requires for every interval.
(2) The mark is one unlisted write, and the tablet does not retry it. If it is lost, the parent sees
"not arrived" after fifteen minutes of live time although the clip may be in Drive; the expiry
line tells the parent to look in the list and try again. (3) A peek whose acknowledgement was lost on the
way back starts no wait, though the tablet may still record. Its mark is never read, and nothing
removes it: it is unlisted, so no sweep takes it, and only a key replacement does (it empties the old
family's mailbox). A mark that lands after its wait expired, and the mark of a wait the five-wait cap
dropped (a newer wait drops the oldest without removing its mark), stay there the same way. The
signalling mailbox has no count cap in the rules (see "The signalling mailbox has no count cap" under §7).
(4) The outcome note is kept on the phone until it is tapped (`remote.peek.notes`). A tap in the instant the app closes may leave the note for the next open, because the write is not awaited when the app closes. Switching remote control off or replacing the family key does not clear the note; only a tap does. A read of the stored list that fails writes nothing in that run, so the stored list stays as it was.

### 14.3 Phase 2 — the wake, device-admin screen-off and location: built in v1.3.0, not yet run on a device

**Status: built, tested in node and against the emulator, NOT run on a device.** The planning
notes this section started from are kept below, under "As planned", because they say why each
choice was made. What was built:

**The wake (a tablet whose app is closed).**

- The phone asks the family's OWN relay — a Google Apps Script web app the family deploys in its
  own account, `tools/apps-script/wake-relay.gs` — to send one high-priority FCM **data** message
  `{k: 'wake'}` (`android.priority: 'HIGH'`, `ttl: '60s'`) to the tablet. The wake carries no
  command and reads nothing. The command is sent afterwards exactly as before, wake or no wake,
  and the woken app judges its mailbox as it always does.
- When: `wakeclient.wakePlan` — only for a target whose card says it is OFFLINE, with the relay
  configured on this phone and an FCM token on the target's card, and at most once per target per
  `WAKE_GAP_MS` (60 s; noted before the request, so a second press while the first waits is not a
  second wake). `sendWake` is bounded by `WAKE_TIMEOUT_MS` (8 s), retries one `replay` answer with a
  fresh nonce, and never rejects. A FAILED wake never holds its command: the command goes at once, as
  before. An ACCEPTED wake to an offline target holds the command until the target reports online
  (the next paragraph).
- **The wait for the tablet.** After an accepted wake, `waitForOnline` reads the target's presence
  every `WAKE_ONLINE_STEP_MS` (1 s), for at most `WAKE_ONLINE_MAX_MS` (60 s), and the command is sent
  only once it reads online — so the command's stamp is taken when the tablet can read it, not when the
  wake was sent. A target that does not come up in time gets NO command: the engine's `send` answers
  `{ok: false, error: 'offline'}` (the panel shows its generic failure line; the toast says why), and the
  parent is told `WAKE_NOT_ONLINE_TEXT`. A target that is online, or not known to this phone, is sent to
  at once. Presses for one target during one wait share that wait. The gate is `commandMayGo` in
  `remotehost.js`, in front of the engine's `send`.
- **What the parent sees.** `app.js` passes a `log` to the wake hook, and each outcome is shown as a
  toast: the wake's own sentence (`wakeText`, kind `ok` or `warn`) and, when a command was held, the
  not-online sentence. Toasts are the only parent-facing surface of the wake; a line that stays in the
  remote tab's log would need changes to `remotelogic.js` and `remotepanel.js`, which are not made here.
- What is signed (`wakelogic.js`, pure, imports nothing): HMAC-SHA256 over
  `'wake|' + token + '|' + ts + '|' + nonce`, keyed with the 32-hex **wake secret**, a fresh 32-hex
  nonce per attempt. The body is `{t, ts, n, m}` sent as `text/plain` so the WebView makes no CORS
  preflight (an Apps Script web app cannot answer one); the request itself goes through the
  native HTTP bridge (`app.wakePost`). The relay's reply is read by `readWakeReply`: `{ok: true}`
  or one of `bad`, `auth`, `skew`, `replay`, `rate`, `gone`, `fcm`, `unavailable` — nothing else of the
  reply is passed on, and each code has its own sentence in the parent's log (`wakeText`). `skew` means
  this device's clock is outside the relay's window: its sentence says the clock is not set correctly,
  and does not blame the family's code.
- **The signing clock.** `ts` is the engine's server time (`serverNow`: this device's clock plus the
  offset the engine measured against the database's server clock), not the bare device clock, because
  the relay judges freshness by its own clock. A phone that has not measured the server clock this
  session signs with its last saved offset, as its other stamps do. A clock that is still wrong is
  answered `skew`.
- The relay checks the body's shape, that `WAKE_SECRET` and the FCM target (`SA_JSON`, optional
  `FCM_PROJECT_ID`) are configured, the HMAC (constant-time) FIRST, then the timestamp skew
  (`WAKE_MAX_SKEW_MS`, 120 s). A request without the family's secret is `auth` whatever its timestamp
  says. An authentic request outside the skew is `skew` (reply `status` 412), and a skew refusal
  records nothing: no nonce, no budget. Then a nonce cache (the nonce is recorded BEFORE the rate
  decision, so a refused request is still single-use), and its rate limits: 4 wakes per token per 10
  minutes, 120 per hour in all. It then mints an OAuth token from the service account and calls FCM's HTTP v1
  `messages:send`. No reply and no log line carries the token, the secret or FCM's own text. The
  file holds no secret; everything secret lives in Script Properties.
- The settings (`wakesettings.js`, pure, imports wakelogic only): `wakeUrl` (exactly
  `https://script.google.com/macros/s/<id>/exec`, at most 300 characters) and `wakeSecret`
  (32 lowercase hex) are synced ACCOUNT settings — they travel in the family's Drive backup like
  the family key's other companions. Half a relay is no relay (`readWakeSettings`). The secret is
  generated in the app: "🎲 סוד חדש" in the remote tab calls `newWakeSecret` on
  `crypto.getRandomValues`; the parent sees it once, copies it into the relay's Script Property
  `WAKE_SECRET`, then saves it in the app. The form never shows a stored secret back.
- The tablet's FCM token is published **sealed inside its device card** (`remotehost.cardFcm`, an
  absent field when there is no token). The card waits for the native token at most `FCM_TOKEN_WAIT_MS`
  (3 s): a native `getToken` call may stay pending in the background, and the engine does not wait for
  it. A token that arrives after the bound is not put on the card (the card is read once per engine
  build), so the device cannot be woken until the engine is built again, at the next start of the app;
  the console says so once. Native: `KidsNativePlugin.fcmToken` (Firebase's token,
  else the last one `KidsMessagingService.onNewToken` stored); `KidsMessagingService` acts only on
  data `k == 'wake'` and posts a notification on channel `kp_wake` (IMPORTANCE_HIGH,
  CATEGORY_MESSAGE, PRIORITY_HIGH) whose content intent and full-screen intent are one
  `PendingIntent` to MainActivity (FLAG_IMMUTABLE). It opens the app only the way Android lets a
  notification do it: the full-screen intent needs USE_FULL_SCREEN_INTENT, which Android 14+
  grants only through Settings → Apps → Special app access → Full screen notifications; without
  it, and whenever Android shows a heads-up instead, the notification waits for a tap.
- Firebase is optional at build time: `google-services.json` is gitignored and the Gradle plugin is
  applied only when the file exists. Without it Firebase never initialises, no token reaches the
  card, and `wakePlan` never wakes that device.
- Gate: the phone's only gate for a wake is the FCM token on the target's card (only a build that
  publishes a token on its card can be woken). The `WAKE_FROM` and `wakeSupported` constants were
  removed from `remotelogic.js`: nothing called them.

**Device admin: screen-off.**

- `KidsAdminReceiver` with `res/xml/device_admin.xml` naming ONE policy, `force-lock` — no wipe,
  no password rules, no camera control. A person activates it on the tablet: its remote tab
  ("המכשיר הזה" → "הפעלת מנהל המכשיר") opens the system's own activation screen
  (`adminRequest`; refused under screen pinning). While it is active Android does not let the app
  be uninstalled until it is deactivated in the system settings.
- The `screen` command (`{action: 'off'}`, TTL 30 s) calls `DevicePolicyManager.lockNow` once.
  It is a one-shot lock: nothing persists it and nothing re-applies it. Without the right the
  tablet answers `noadmin`, and the phone's card says the admin is not active there.

**Location: one point on demand.**

- The `locate` command (TTL 60 s, dedup window 10 s) asks for ONE point. The tablet judges it with
  `locationlogic.judgeLocate`, in this order: `native` (no location bridge — a browser), then
  `not-armed`, `not-foreground`, `no-permission`; the first failure is the answer (`loc-<code>`).
- The switch: "איתור מיקום במכשיר הזה" in the tablet's remote tab, behind the parent code, kept in
  THIS device's Preferences (`remote.loc.armed`), OFF by default, never synced. Like the peek's
  arming, it survives a restart of the app.
- The permission is READ (`locationPermission`), never asked for during a read — a system dialog
  would land on the child's screen. It is ASKED at arming only: the parent's own press, behind the
  parent code, runs `setLocArmed` → `platform.locationRequest` → `KidsNative.locationRequest`, which
  shows Android's own location dialog. A refusal writes nothing and leaves the switch off
  (`no-permission`); the grant can also be given in Android's settings for the app.
- The read is native only (`platform.locationRead` → `KidsNative.locationRead`): a last-known fix
  younger than 2 minutes, else one update from GPS or the network, with a 6 s native timeout
  (`LOC_TIMEOUT_MS`, pinned equal to the JS bound `LOC_NATIVE_TIMEOUT_MS`; the JS wait is 6.5 s); `disabled`
  when location services are off. No browser geolocation API exists under `www/js`.
- Overt: a banner (`#loc-banner`, `locationBannerText('read')`) is on screen before the read, and
  says the point was saved afterwards (`'done'`, a few seconds).
- Storage: each point (`{v, lat, lon, acc, at, src}`, coordinates rounded to 6 decimals) is
  sealed with the family key, the file name as associated data, and uploaded to the family's own
  Drive under its own tag `kpLoc` and name `kids-player-loc-<at>-<token>.kploc`, as opaque bytes.
  The parent's tab lists the history (newest first, up to 60 rows) with an https Google Maps link
  per point, opened by the native opener, never by the page.
- Retention: 30 days by Drive's own creation stamp, swept at launch on whichever device opens the
  app (`sweepLocationPoints`, at most 25 a pass). `locateRetentionPlan` names a file only if it
  carries a point file's name, a readable age past the cutoff, and is not the backup's id;
  `deleteSealedFile` asks Drive what the id is first and deletes only a file with that tag and
  prefix. A list that could not be read removes nothing.
- Modules: `locationlogic.js` (pure, imports nothing), `locationsession.js` (the flows, imports
  only locationlogic; every I/O injected), wired in `app.js` (`locationDeps`, `remoteLocate`).

**What it moved that was pinned**: the manifest's permission list (nine → thirteen, by name); a
second service in the manifest (`KidsMessagingService`, not exported) beside PlaybackService; a
device-admin receiver (exported, guarded by `BIND_DEVICE_ADMIN`). "Foreground only" still holds
for the mailbox: a woken app is an app the notification brought to the screen.

**Not verified**: everything a device shows — FCM delivery while the app is closed, the
notification and the full-screen launch on Android 14, the device-admin activation and
`lockNow`, the location grant, banner, read and history, and the relay in a real Apps Script
project. The device items are in [TESTING.md](TESTING.md), "v1.3.0 device checklist".

#### As planned (the notes Phase 2 was planned from)

Each of these is a feature of its own. It starts the way this one did — planned with the
user until it is understood, then code, documents, tests and a review in one change. What
is written here is what was ASKED for and what the foundation already fixes; it is not a
finished design, and the lists of open questions are where the planning starts.

**Order.** This version on real devices first (§15, item 7): everything below is built
on an engine, a transport and a Drive door that have never run on one. Then the overt
peek (§14.2) — the smallest thing that crosses the capture threshold. Then Phase 2 and
Phase 3; the calls reuse every part of the peek, and need Phase 2 only to ring a device
whose app is closed.

**Phase 2 — acting while the app is in the background or closed.**

- *Asked for*: a command reaches a tablet whose app is not on the screen; real locking
  and screen-off of the device; the child's location "at any moment", with its history.
- *Decided in planning*: the wake is a **content-free** FCM message relayed by a Google
  Apps Script the family deploys in its own account (free, no card, nothing secret in
  the APK). It carries no command: the woken app opens its mailbox and judges what it
  finds exactly as it does today. Device locking through device-admin. Location is
  **overt and opt-in on the device** (§2, rule 3 — never a silent locator), and its
  history is kept in the family's own Drive, not in the mailbox.
- *What it moves that is pinned today*: the manifest's permission list (six, by name);
  "foreground only" and "a tablet nobody is watching writes nothing" (§6); the free
  plan's connection budget (§13) — a woken device must not sit on one of the hundred
  connections; and the setup, which grows a second half (Cloud Messaging needs the
  Firebase project's app registration in the build, where today a build needs nothing
  but an address).
- *To settle in planning*: who may call the relay and how often — its address is a
  capability like the database address, so a stranger who learns it can wake devices,
  and a wake must therefore stay worthless and be rate-limited; what a woken app may do
  under Android's background limits (for how long, whether it needs a foreground
  service, what Doze delays); what "overt" means for location on current Android (which
  indicator, whether a person can dismiss it, the separate grant for the background);
  how much history is kept and how it is swept (the recorded message's sweep is the
  model — with a tag of its own); whether points are sealed with the family key or
  protected the way the backup is; what device-admin costs a family (it must be switched
  on by hand on the device, and an app that holds it cannot be uninstalled until it is
  switched off).

### 14.4 Phase 3 — video calls: built in v1.3.0, not yet run on a device

**As built (v1.3.0).** The calls are in the v1.3.0 tree. No build of them has run on a device.

- **Who can be called.** A device shows the call button on its home screen while three things hold: calls are on here (the default; the switch is the device's own card in the remote tab, behind the parent code, and it is stored on that device only as `remote.call.off`); the device has a camera and is not a TV box; and at least one other device of the family can be called (`calllogic.callableDevices`: parents' phones included; a TV box is excluded by its `tv` flag; `callCapableRecords` offers only devices whose app is 1.3.0 or later). Otherwise the button is hidden.
- **The profile's own switch (v1.3.2).** Each profile has "לאפשר שיחות וידאו" on the parent screen, beside "המשך ניגון" and
  in the same way: per profile, synced with the family's other devices, ON unless written, and a tie resolves OFF
  (`settings.js` `SAFE_ON_TIE`). A profile switched OFF neither receives nor makes a video call, and its home button is
  hidden. The callee's judge refuses a ring with `video-off` (`calllogic.judgeRing`: after the device's own switch and before
  the camera), and the caller reads the ordinary decline, "השיחה נדחתה". A dial from an OFF profile is refused before
  anything is raised, with "השיחות כבויות לפרופיל הזה כרגע". A call that is up when its profile's switch goes OFF ends at
  once with the same sentence (`profile-off`, one of `callsession`'s local reasons); the other side reads it as
  `peer-gone`. Which switches decide (`calllogic.videoDecidingIds`): an open profile decides alone; with none open (the
  picker) every profile on the device decides, so one profile switched OFF refuses a ring that reaches the picker. A
  switch that cannot be read is OFF, and so is a profile list that cannot be read (`app.js`: `profileVideoState`,
  `videoAllowedFor`). A call needs the device's own calls switch as well. The parent screen's hint names that device
  switch by the label it has on the screen: "גם המתג "שיחות וידאו במכשיר הזה" צריך להיות פעיל." (The approved draft
  said "שיחות במכשיר הזה"; the label on the screen is the longer one, and the hint follows it.)
- **Ringing.** A call is the `call` command (`ring`, or `cancel` with a session id). The callee judges it on its own device before anything shows (`calllogic.judgeRing`, `judgeCancel`), and a refusal is an answer, one of `CALLEE_REFUSALS`: `call-off` when calls are off there, `native` without a camera, `not-foreground` when the app is not on the screen, `call-busy` when a peek, a card, a dialog or another call is running, `no-permission` when the camera or the microphone is not granted, and `locked` when a lock is on and the sender is not a parent's device (the gate, the rule of 27.12.2026). A call nobody answers within `CALL_RING_MS` (40 s) times out; the connection must come up within `CALL_CONNECT_MS` (25 s); a call lasts at most `CALL_MAX_MS` (one hour).
- **States.** The caller runs `idle → ringing-out → connecting → live → ended`, the callee `idle → ringing-in → connecting → live → ended` (`calllogic.nextCallState`, pure). Turning the switch off ends a call (`off`); leaving the screen ends it (`background`); a fullscreen video or the site viewer covers the app and ends it (`covered`). Each end is a sentence on both screens (`endReasonText`) and a line in both activity logs.
- **Outside the home network (an experiment, OFF by default).** The family's switch is the synced ACCOUNT setting `callStun`, read into memory by `app.js` and written from the remote tab's box "שיחות מחוץ לבית (ניסוי)" (`callstun.js`, pure). ON adds ONE public STUN server to each call's peer link, `stun:stun.cloudflare.com:3478` (Cloudflare's free endpoint on UDP 3478, with no account and no key, as its developer documentation shows). Each device learns its public address from it, and the two devices then try a direct connection. No TURN server exists anywhere in the code: `peek.js`'s `callServers` drops every server except STUN, pinned by `test/call-stun.test.mjs`. What is disclosed: each device's public address to the STUN server, with the time of its request, and each device's public address to the other device. The switch takes effect on the next call; a network that blocks the direct path fails the call. The live view is unaffected: its peer link has no server at all.
- **Signalling.** Three sealed values under `f/<fid>/sig/<session>/`: `calloffer` (the caller's session description), `callanswer` (the callee's), `callhangup` (`{ reason }`). Each side removes what it wrote when the call ends. A hang-up a side wrote is removed two of the slowest poll cycles later even if the other side never reads it (v1.3.1, review item 8: a peer that had gone away used to leave it for ever), and the side that read a hang-up removes that too (`callsession.js`). Every signalling node a device writes is journaled under `remote:sigjournal` until its removal is confirmed, and the next start removes what is left (`sweepSignalling`, once per process). The rules name `sig` (§5), and the emulator agrees with them.
- **Media.** Only `peek.js` names the capture and peer APIs (§4.6). `createCallMedia` opens the lens and builds one peer link. The caller's lens opens at once after its own tap on a device in the picker; the callee's opens after its own tap on "לענות". The peer is `new RTCPeerConnection({ iceServers })`, where `iceServers` is `[]` by default: host candidates only, so a call works on the same local network and nowhere else, and no STUN or TURN server is contacted. With the family's experiment switch ON it is the one public STUN server of the bullet above, and nothing else. `createCallMedia` builds no recorder, so nothing is recorded or written to Drive. Picture and sound travel directly between the two devices, encrypted by WebRTC (DTLS-SRTP).
- **The parent screen's switch, read fresh (v1.3.2, review B5, B6 and B8).** The switch on the parent screen is read again after every settings write, a pull among them (`onSettingsWritten` → `paintVideoCallsToggleNow`), so a change made on another device shows at once and not at the next entry. Its own write is checked: when the store refuses it, the box goes back to the value that is stored and the parent is told "השינוי לא נשמר, נסו שוב" (the switch's handler). The profile list that the switch reads is strict (`getProfilesStrict`): a stored list that cannot be read is refused, never taken for "no profile", so a damaged list cannot make a profile's switch read as allowed. The other readers of the list keep their lenient form.
- **Decisions (v1.3.1).** (1) Calls are on by default. Under ANY lock (a rest, timed or until released, and the profile's own break) the gate refuses a call (`locked`) unless its sender is a parent's device, as decided on 27.12.2026: during a rest only a parent's call reaches a tablet. The sender's standing is read from its own registry card when the call arrives (`remote.js` `senderIsParent`, with the registry's replay rule); a card that cannot be read, or one not marked as a parent, is no parent. A parent's call rings, and its camera and microphone open only when the child accepts. The bound is the one every family-key claim has (§4): a family device running a modified app could mark itself as a parent. The version released as v1.3.1 refused calls under every lock; this is the change. (2) `callDial` refuses while this device is capturing a peek ("אי אפשר להתקשר בזמן שההצצה פעילה"), so no call is raised over a live capture (review item 7). (3) Known bound: the rules do not yet cap how many `sig` sessions a holder of the family key can write. A cap is a rules change, deployed by hand (REMOTE_SETUP.md), and the rules reference lists no child count on its snapshot (checked 27.12.2026), so a cap needs a design of its own, tested in the emulator first; the local clean-up above keeps a device's own leftovers from piling up in the meantime.
- **Permissions.** The camera and the microphone are asked when the calls switch is turned on, and by the remote tab's grant button (`callAskGrants` in app.js, which calls the call media's `askGrants`; a refusal leaves the switch off); both are read back through `platform.mediaPermissions`. No permission was added for calls: `CAMERA`, `RECORD_AUDIO` and `MODIFY_AUDIO_SETTINGS` are declared already, for the peek.
- **Reading the registry.** The home button's state comes from the device registry: read when the home screen is entered, and again every `CALL_HOME_EVERY_MS` (5 minutes) while the home screen is in the foreground (`app.initCalls`). The inbox is now opened by a parent's phone as well as by the tablet, so each foreground parent phone holds one more connection (§13); that is the cost of being rung.
- **Not verified on a device:** a ring on a tablet whose app is on the screen, picture and sound in both directions, the echo, a call across two networks (expected: no link, and the app says so), what Android does to a call when the screen turns off, and the first-call prompt. The device items are in [TESTING.md](TESTING.md), "Calls, key ownership, PIN and idle cadence (v1.3.0)".

**The planning notes (written before the build; unchanged below).**

**Phase 3 — video calls between the family's own devices, on the home Wi-Fi.**

- *Asked for* (the user, 2026-12, on the day the live peek was approved): everyone in
  the household — the devices that share the Google account — can video-call one another
  while they are on the same Wi-Fi, and the call travels over the home network.
  **Between devices, not profiles**: two tablets may share one child's profile. With
  sound, in good quality, with no lag. Free outside services are acceptable **as long as
  the video is secure**. "Like WhatsApp": talking, filters and emoji, text messages.
- *What the foundation already gives it*: the family is whoever holds the family key, so
  "whom can I call" is the device registry (`pub/dev`) — per device, nothing to pair,
  and nobody outside the family to call or to be called by. `sig/<session>/<k>` is
  reserved for exactly this in the paths, the rules, the emulator and the size limits
  (§5, §16). Signalling travels as sealed envelopes, and that is the call's security
  argument: WebRTC encrypts the media itself between the two devices (DTLS-SRTP), the
  fingerprints that authenticate that encryption travel inside the session description,
  and the session description travels sealed with the family key — so someone who holds
  only the database address can neither listen, nor join, nor stand in the middle. The
  mailbox carries a few small envelopes per call; picture and sound never touch it.
- *Fixed by the constraints of §2*: no relay server — a relay (TURN) costs money, and
  it is where video would leave the home. A call therefore needs a direct path, which is
  what "the same Wi-Fi" buys; when there is none the app says so and offers nothing
  else. And a call is a capture, under rule 3 and §4.6 in full: it rings, and a lens
  opens only when a person on that device answers — opening one without that tap is the
  peek, with the peek's rules; the lens and the microphone are live only while the
  call's own screen is on top, with the app's indicator beside Android's; every call is
  written in both devices' activity logs.
- *What it shares with the peek (§14.2) — which is why the peek comes first*: `CAMERA`
  and `RECORD_AUDIO` in the manifest and their runtime grant; the WebView handing that
  grant to the page; the ONE module allowed to name a capture or a peer-connection API
  (the guard of §4.6 admits one module, never a list); the indicator; and what declaring
  `CAMERA` does to the parent's "צילום סרטון" button (§16).
- *What it needs from Phase 2*: nothing, for two devices that both have the app on the
  screen. To RING a tablet whose app is closed, or whose screen is off, it needs Phase
  2's wake — say which of the two is being built before it is promised.
- *To settle in planning*: who may call whom, and when (children among themselves? only
  a parent's device? hours? under a rest lock or a containment?); whether a device must
  be armed for calls behind the parent code, as it must be for the peek (recommended:
  yes — off by default, never synced); ringing, declining, "busy", a missed call; two
  devices calling each other at the same moment; more than two devices in one call;
  where text messages travel and whether they are kept; which filters a cheap tablet can
  run without costing the "no lag" that was asked for (an emoji is an overlay, a filter
  is work on every frame); what a TV box does (no camera); and whether a free STUN
  server is wanted at all — what was asked permits it and one network does not need it,
  and using one tells a third party both devices' addresses.
- *Only a device answers these — measure before promising*: whether the WebView offers
  the two devices' real local addresses to each other (browsers hide them behind
  generated `.local` names in some states); routers and guest networks that isolate
  wireless clients from one another; picture and sound on the family's actual tablets,
  both directions at once; echo with two devices in one room; what Android does to a
  call when the screen turns off or the app leaves the screen.
- *Testing shape*: the call's state machine (ring, answer, decline, time out, busy, both
  calling at once, hang up, the other side vanishing) is pure and belongs in node, like
  `remotelogic.js`; signalling runs between two real engines against the emulator, as
  the commands do today; the media path can only be driven in a browser and on devices,
  and the device checklist carries it.

### 14.4a The group call, its controls and the look — built in v1.3.2, released 29.12.2026, not yet run on a device

- **The room.** Up to `ROOM_MAX` = 4 devices, the caller's own included (`callroomlogic.js`). It is a mesh: each device holds one pair connection (`callsession.js`) to every other member. The room id is the session of the first pair (`isRoomId`). A ring to a joiner names the room and carries a roster of up to `ROSTER_MAX` = 2 other members, so the joiner can dial them (`dialsFor`). `canInvite` counts the members of the caller's own room (`memberIds()`), so a device that is in a full room refuses its own dial with `room-full`. A device outside the room cannot count it: the member it rings answers `room-full` only when that member is in the room (`judgeJoin`, below).
- **Joining.** "הוספת מכשיר" inside a call opens the picker of the devices that are not members (`callAddPicker`; `callableDevices` with the member ids excluded). The joining device rings first: its child taps the answer button. Then the joiner dials the other members of the roster, and each of them rings too: every ring waits for its child's tap, a parent's included. The approved "המצטרף בלבד" (only the joiner taps) was withdrawn on 28.12.2026 (V5), and the user confirmed V5 again on 29.12.2026. The picker lists the closed
tablets too (`callableDevices` reads no presence), and a call from a device that is not a parent's to a closed
tablet is not woken (§14.5, review B2).
- **Every ring waits for a tap, a parent's included (V5: decided 28.12.2026; the user confirmed it on 29.12.2026).** The room id is a session id, and the rings that name a room sit in mailboxes that every device holding the family key can read. So any family device could learn the id and dial a room that has space, so the id alone is no reason to trust a ring. No device joins a room without a tap: `judgeJoin` answers `ring` for every ring it does not refuse (`busy`, `room-full` or `bad`), and it has no auto-accept answer. `fromParent` never enters the join: `judgeJoin` does not read it. A member of a full room refuses any ring into it (`room-full`, a parent's included). The card waits for the child's tap: `ring()` in `callroom.js` returns once the card is up, and the accept runs on the tap only. The joiner's own ring and each roster ring it sends are answered the same way. A second ring that arrives while a card still waits for its tap is refused `busy`, as any second call is. A room can still exceed four members when two devices invite at once (the known bound below). The consequences: (a) when a parent's phone joins a call, no camera and no microphone open on a member's tablet until that tablet's child taps the answer button; (b) a child's device that joins a call needs a tap on its own device and on every member's device, a parent's phone included; (c) a family device that writes a parent's id as `from` reaches no join, because no join is answered without a tap. What that id does reach is the bound of §14.5: a ring under a lock, a mute of a call member, and a parent's tune on a closed tablet. A parent-only join without a tap was chosen on 29.12.2026 and withdrawn the same day, once that forgery was shown: such a join would have opened a member's camera and microphone with no tap.
- **The switches decide the dial (v1.3.2, B7).** A joiner dials the roster it was sent only while both switches allow it: the device's own calls switch and the video-calls switch of the open profile (every profile's while no profile is open, as in the picker). The gate is `mayDial` in `createCallRoom` (`callsOn` and `callVideoOk` in `app.js`), and `onRoster` in `callroom.js` refuses the dial when the gate answers no. Until the profile switch has been read, the gate refuses (fail closed). The gate stops only the roster dial: it drops no pair.
- **Pictures.** One tile per member whose picture has arrived (`attachRemote(stream, peerId)`), named by its device name (`tileNameOf`) and given its words (`memberBadgesOf`: "מושתק", "מבקש לדבר"). The layout follows the count (`tileLayoutOf`): one picture fills the screen, two sit side by side, three or four sit in a 2×2 grid.
- **Mute.** A device mutes its own outgoing audio with the tray's microphone button: the track is disabled, the microphone stays open. A PARENT's device may mute one member from that member's tile ("השתקה"): it sends the call verb `{action: 'mute', session}` to that member's pair session. The member's device judges it: a mute from a device that is not a parent's is refused `parent-only`, and a session that is not one of its calls is refused `no-call` (`remoteCallCommand`, `callroom.muteMember`). A lens that opens while the room is muted opens with its microphone muted: peek.js forgets the mute when a lens
closes, so the room re-applies its mute before the lens opens (`createLensShare`'s `beforeOpen`, review finding 4).
The `call` verb's actions are `ring` (with its name and the room), `cancel` and `mute`, each with its session.
`readCallValue` (`calllogic.js`) refuses any other, so there is no remote unmute: only the device's own tap unmutes. A muted child may send "לבקש לדבר" (`ask`, only while muted, for `ASK_MS` = 60 s); the word "מבקש לדבר" then shows on its tile.
- **Rest break.** A rest break that starts during a call ends only that tablet's part of it (`leaveForRest`); the other members continue.
- **The control tray.** Mute, "בלי פילטר", "מראה" (the look sheet), "הוספת מכשיר" and "לבקש לדבר" float over the pictures. The tray is up when the call's screen opens and after any touch on it, and hides `CALL_TRAY_MS` = 5 s after its last touch (`trayVisible`), and not while a chat line has the focus: the check runs again every `CALL_TRAY_MS` while the line has it, so the tray closes on the first check after the line lets go (no blur event is needed: none comes while the window lacks focus; `paintTrayVisibility` in `ui/callpanel.js`). It takes no room from the pictures.
- **Quality.** The line is read every `CALL_STATS_MS` = 2 s. When it cannot carry a feature, the child's bubble says so with the approved sentence "הפיצ'ר לא זמין עכשיו, כי השיחה ירדה באיכות. כשהיא תתייצב, הוא יחזור." (`featureBubble`). The order of shedding is face stickers, then the filter's drawing, then resolution and frame rate, then bitrate; audio is never shed. The face stickers are not built (see the bounds below).
- **The look.** The five filters are chips in the controls. The look sheet ("המראה בשיחה") holds the background tint (three), the corner emoji (five) and the symbol avatars, which REPLACE the camera picture: the boys' symbols (kippah, tzitzit, Torah scroll, tefillin), the girls' symbols (Shabbat candles, challah cover, Tehillim, "אישה צנועה", a symbol drawing with no face) and "none". The room gives its look to every new link: a link's session applies its own filter (`'none'`) when the link is made,
so the room answers that call with its own look (`makePair`'s `setFilterCss`), and no link is told `'none'` (review
finding 3). The look is kept on the device (`CALL_LOOK_KEY`). The parent's card sends it (the section "✨ המראה בשיחה", `lookSection` in `ui/remotepanel.js`): the five filters and the nine symbols, each as the verb `look` with `{what: 'filter' | 'avatar', id}`. The tablet refuses it under ANY lock, a parent's included (`commandGate`, answer `locked`). A tablet older than 1.3.2 does not know the verb and answers `unsupported` (the answer every build gives a verb its catalog does not know, `remote.js`), which the card shows; there is no version gate, so a build of this tree is not held back by its package version. `look` is a new catalog entry and is flagged for review.
- **Sheets.** The add-a-device picker and the look sheet are raised above the call's screen (`call-sheet-top`); the home picker keeps its own level. BACK closes an open sheet first and the call stays up; a second BACK hangs up (`callBack`).
- **Ring size.** The sealed ring is padded to `PAD_BLOCK` = 512 bytes (`remotecrypto.js`). A ring that carries a full roster outgrew the former 256-byte block, so the block was raised.
- **Known bounds.** Background blur and the level-3 face stickers need a segmentation or a face model; neither is built and no model is downloaded. Each device encodes one stream per other member, so a four-device call costs three encoders per device (CPU and battery: not measured). The signalling nodes have no count cap in the rules (§14.4, v1.3.1 item 6). Two devices inviting at once can exceed four members. The quality thresholds need tuning on a device. The microphone stays open while the device is muted; Android's own indicator shows it.

- **The join is answered at once (review finding C1, v1.3.2).** Before the C1 review, the ring waited for the member's accept,
  which waits for the member's ICE gathering; a slow gathering could then outlast the command's 10-second bound and end the
  joiner's call. Now the ring returns as soon as it is judged, and the accept runs on the child's tap only, so a slow gathering on a member never holds the joiner's ring. Since 28.12.2026 (V5) no join has an auto-accept: the accept runs on the child's tap only, so nothing runs detached for a join. A failed accept ends
  that pair through its own hang-up (`onPairEnd`). The C1 test holds the member's answer behind a gate and waits for the
  ring from the joiner to return while that answer is still gathering, which an awaited accept cannot satisfy.

- **The picture's quality policy (v1.3.2, `callquality.js`).** The peer links' statistics are read every `CALL_STATS_MS` = 2 s and merged into one sample, the worst of the links. A sample is **bad** when the browser reports a CPU or a bandwidth limit on the outgoing video, a round trip above `QUALITY_RTT_BAD_MS` = 400 ms, or a loss above `QUALITY_LOSS_BAD_PCT` = 5 %. It is **good** when none of those holds, its round trip is at most `QUALITY_RTT_OK_MS` = 250 ms and its loss at most `QUALITY_LOSS_OK_PCT` = 2 %. A figure the browser has not reported yet counts as fine on its measure; a sample with no figure at all is unknown and changes nothing. Anything in between is grey: it holds the level and resets both streaks. Two bad samples in a row step the level DOWN one (`QUALITY_DOWN_SAMPLES`), and ten good ones in a row step it UP one (`QUALITY_UP_SAMPLES`), so the picture gives way in about 4 s and comes back in about 20 s, one level at a time; a flicker between the two never moves it. The seven levels are frozen in `QUALITY_LEVELS`: 0 is full; 1 turns the face stickers off; 2 turns the filter's drawing off, so the raw camera is sent; 3 scales the resolution by 1.5 at 12 fps; 4 scales by 2 at 10 fps; 5 keeps level 4 and caps the bitrate at 300 kbit/s; 6 scales by 2.5 at 8 fps with 150 kbit/s. Audio is never shed. Every threshold is an estimate marked TUNE and has not been measured on a device (TESTING.md, "Call quality (v1.3.2)"). Pinned by `test/callquality.test.mjs` (19 tests) and `test/callquality-bounds.test.mjs` (6 boundary tests). Planted regressions: 61 mutants, 57 red. The other 4 are equivalent and are not pinned: dropping `!cpu` or `!bw` from the good rule (a CPU or bandwidth sample is already bad before that rule runs), and dropping the `null` clause of the round trip or the loss (JavaScript reads `null` as 0, which passes the same comparison).

### 14.4b The call-effects switch — built in v1.3.2, released 29.12.2026, not yet run on a device

The parent's switch that turns the call effects off on one tablet. The decisions (28.12.2026): **device level**, not per profile; **default ON** (a device with no stored value allows the effects); set from the parent's phone as a **standing request**; scope "all". The pure rules are in `callfx.js` (`CALL_FX_OFF_VALUE`, `effectsOffOf`, `effectiveLook`, `fxOffRefusalCode`) and `remotelogic.js` (`WANTS.fx`, `FX_FROM`, `fxSupported`, `wantPending`, `fxSwitchView`, `ACK_CODES['fx-off']`, `ACK_CODES['fx-unread']`).

- **What "all" covers.** While the switch is OFF this device sends and shows none of the effects: the five filters (`CALL_FILTERS`), the background tint (`CALL_TINTS`), the corner overlays (`CALL_OVERLAYS`), the symbol avatar (`CALL_AVATARS`) and the reactions it would send (`CALL_EMOJI`). **A reaction received from the other side is not shown either** (v1.4.0, decided with the user on 29.12.2026: one switch for every add-on, and an OFF device is a plain video call; before v1.4.0 the other side's reaction still showed). The room's forwarder for a peer's reaction (`pairUi` in `callroom.js`) reads the same flag as the sender.
- **Request, apply, report.** The phone sends `fx` with `{off: boolean}`; the catalog refuses any other shape (`bad`). The tablet applies it in `applyRemoteFxWant` (`app.js`): it stores the pref `remote.call.fx.off` on this device only (`'1'` = off; absent or `'0'` = allowed; never in the Drive document), changes the call room at once, and reports the state in its status as `fx: 'on' | 'off'` (`remoteAppStatus`). The phone shows that REPORTED state and never the request: `fxSwitchView` reads only `status.fx`. While the request is on its way the switch is disabled (`wantPending`). The 15 seconds are read from the TABLET's own status stamp, not from the phone's clock, and only while the tablet is online (`wantPending`, `wantText`): once a status the tablet wrote more than 15 s after the request still names an older request, the card shows the existing line "נשלח, אבל המכשיר לא אישר — שלחו שוב" and the switch can be pressed again. While the tablet's screen is off, the request is held for the screen and is not refused, so the card says that instead: "נשלח — המכשיר ימתין להדלקת המסך" (`screenWait` in `wantInfo`, read by `wantText`; B6). The tablet publishes whether its app is on the screen in its status (`screen`: `true` or `false`; `readStatus` reads anything else as `null`, which never waits, so an older tablet is unaffected). The line shows only while the tablet is online. With the permanent service the tablet stays online with its screen dark (its status says `fg: true`, because `remoteForeground` keeps the connection through `keepsConnection`); without the service a dark tablet is offline, and the card says that instead. Until the fix of 28.12.2026 the status carried no screen word, so `screenWait` was always false and the card said "send again" for a request the tablet was holding (the browser run, §15.3 item 5). Until then the line reads "נשלח ✓" and the switch stays disabled, so a tablet that publishes its status rarely keeps both for longer than 15 seconds, and an offline tablet keeps both until it is back and publishes.
- **What OFF does.** The effects tray is HIDDEN, not greyed (`paintEffects` in `ui/callpanel.js`): the filter chips, the reactions, the look button and the no-filter button; an open look sheet closes. Mute and add stay. The room gives the picture the plain look at once, mid-call too (`pushLook` through `effectiveLook`), and the call goes on. No reaction is sent: `sendReaction` refuses before anything leaves the device, and no reaction from the other side is shown either (v1.4.0, the forwarder in `callroom.js`). The quality bubble is empty, so there is no line about the picture. The switch has its own line, and it is the only text the switch adds to the call's screen: while OFF the screen says **"האפקטים כבויים לפי בחירת ההורה"** in the place of the effects controls (`#call-fx-note`; `EFFECTS_OFF_LINE` and `effectsOffLine` in `calllogic.js`, one rule for the line and for the controls). It says why, and it never speaks of the picture. An OFF that no parent chose (the boot read of the switch failed, the A2 paragraph below) says **"האפקטים כבויים כרגע, כי לא הצלחנו לקרוא את ההגדרה במכשיר"** instead (`EFFECTS_UNREAD_LINE`; `effectsOffLine(effects, effectsUnread)`), so a child is never told that a parent chose what nobody chose. The child's own look is kept and comes back when the effects do. A look sent from the phone while OFF is refused with `fx-off` ("האפקטים כבויים במכשיר הזה לפי בחירת ההורה"), never taken as done. While the OFF is unread (the A2 paragraph below) it is refused with `fx-unread` ("האפקטים כבויים במכשיר הזה כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו"), and `fxOffRefusalCode` chooses the code.
- **Face model.** Nothing in this change loads, downloads or names a face model. The gate sits where every picture effect reads its look (`effectiveLook`), so a picture effect placed behind it is gated by construction. The corner overlays are emoji with no face detection (`callfx.js` header): they are gated like the filters, not treated as a face-model feature.
- **Release.** The release-all button of the parent's tab on this device (`self-release`, behind the parent code; §10 describes the tab) releases the switch: effects go back ON, the stored value becomes `'0'`, and the request is written as released (`remoteWantEnded('fx', 'released')`, which the phone reads as "שוחרר במכשיר עצמו, עם קוד ההורים"). The engine never deletes a want node (a delete could erase a newer request written in between, and the rtdb layer has no conditional delete). The request's stamp is marked consumed (`home.wantAt`), so the released request is not applied again after a tick or a restart. A NEW request is a new stamp and is applied. A release the device cannot store is not a release (B4): the stored value is written first, and when that write fails the OFF stays, the phone's request is not ended, the tablet answers `{ok: false, code: 'fx'}` (`remoteLocalRelease`), and the parent's tab says "לא כל ההגבלות שוחררו: כיבוי האפקטים בשיחות לא נשמר, נסו שוב" (`remotepanel.js`).
- **Version gate.** The phone offers the switch only to a tablet at or above `FX_FROM` = 1.3.2 (`fxSupported`; the same shape as `SITE_LOCK_FROM` and `PEEK_FROM`). A 1.3.1 build, and a 1.3.1-dev build (which reads as 1.3.1), does not show the switch at all, and the card says why. This is the trade-off: a family whose tablet has not been updated has no switch until it is.
- **Screen rule.** `fx` is NOT in `SILENT_VERBS`. With the screen off the request waits, the tablet is woken once, and the pass after the screen comes on applies it, like `lock` and `contain`. Making it silent would decide that a device nobody is looking at changes what it shows; that is a decision, and it was not taken.
- **Rules and emulator.** `firebase/database.rules.json` admits `fx` as a standing request, and `tools/fake-rtdb.mjs` agrees (`test/rtdb.test.mjs`). The live database must be given the new rules by its owner (REMOTE_SETUP.md). Until then the database refuses the phone's write, and the card shows the request as not sent.
- **Premises that did not hold.** (1) The brief asked for the request to be REMOVED from the mailbox on a local release. It is not removed (see "Release"): the consumed stamp does the same job without a delete. (2) The brief said the overlays need the face model. They do not. (3) "The effects tray" was read as the four controls above and the look sheet; mute and add are not effects.
- **Known bounds.** A request still pending when the parent releases on the tablet (not yet applied, for instance waiting for the screen) is not cancelled by that release. It is the same for a pending lock or volume request today; a follow-up could stamp the current request as consumed at release. The 15-second line follows the rule the other standing requests use (`wantPending`, `wantText`). A 1.3.1 tablet gets no switch at all (see the version gate). A failed boot read leaves the phone's card at 'off', with no hint that the read failed. A look refused while that OFF is unread says so in its own sentence (`fx-unread`); the card does not.
- **Tests.** `call-effects.test.mjs` (20 pure tests: the stored value; the line the screen shows while OFF, and its own sentence for an OFF that no parent chose; the room's reason for an OFF; the look for every combination of the tables while OFF; junk input; the request's shape; the version gate; the status; the refusal sentence; `wantPending`; the room's gates; the card's view). `call-effects-wiring.test.mjs` (10 source guards: the tablet's boot read and status, the request's handler and its order, the look refusal, the release, the room's gates, the tray, the line that says why while OFF, the card, the catalog and the rules, and that no capture API was added). `remote.test.mjs` (four two-engine tests of the loop: the request reaches the tablet and the card shows the tablet's state; pending and the 15-second line on a screen that stays off; a refusal; a local release that is not applied again after a tick or a restart, and a new request that is). `callroom.test.mjs` (one live two-room test: an OFF device sends none and shows none; a peer's reaction is not shown on it either, judged after a line sent later on the same link; and both show again when it is back on). Every new guard was proven red on a planted regression: 49 mutants, each red on the test it targets (TESTING.md, "Call-effects switch"). The line the screen shows while OFF was added after that: 12 more, each red on the test that guards it (TESTING.md, the same section). The unread sentence adds 13 more (the boot rule, the boot's flag, the room, the request's and the release's clearing, the tablet's own list, the panel), each red on the test that guards it. `call-effects-boot.test.mjs` (5 pure tests: a read that failed is OFF and unread, a read that answered is neither, both rules total and in agreement).
- **Not verified on a device.** The tray hiding on a real tablet, the picture in a real call, a reaction both ways, the screen-off wake for the request, the release on the tablet, the phone's card against a real tablet over the live database, and the line (`#call-fx-note`) on the child's screen: its place above the filter chips, where the effects controls are, its wrapping and its contrast over the picture. The unread sentence shows only when the boot read of the switch fails, which no device check can cause on demand: its rule is covered by the unit and wiring tests, and it is not a device item. The device items are in TESTING.md, "Call-effects switch (v1.3.2)". The browser run of 28.12.2026 (§15.3 item 5) covers the switch, the refusal, the release and the rendered line, in one browser on the emulator; it is not a device run.

- **A boot read that did not answer leaves the effects OFF, and says it was not chosen (v1.3.2, A2 and the unread line).** The
  tablet reads its own switch once at boot (`fxOffAtBoot` and `fxUnreadAtBoot` in `callfx.js`): a read that answered decides;
  a read that failed, or anything that is not a read that answered, is OFF and UNREAD, because no parent chose that OFF. A read that answered with a value other than `'1'` is allowed, as before. That is the rule for
  a restriction set from afar: what could not be read is never taken for empty. The app keeps the flag (`callFxUnread`), and
  the call room carries it (`setEffects(on, unread)`; the snapshot's `effectsUnread`). Until that read answers, the flags start as OFF and unread (`callFxOff` and `callFxUnread` start `true`, B1), so a call that starts in the gap is judged as an unread OFF and never as allowed. The flag is cleared by a parent's
  request applied on the tablet (`applyRemoteFxWant`), and by the release-all on the tablet (`remoteLocalRelease`), which turns
  the effects back on and does NOT tell the phone: no phone asked for that OFF. An unread OFF is listed as its own code, `fx-unread`, in the tablet's
  list of restrictions (`remoteLocalRestrictions`), never as one a phone set; the release-all sentence names it in its own words (`UNREAD_HELD`, B5: "האפקטים בשיחות כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה שלו"). A boot read that answers after a request or a release was written on this device does not apply (`callFxSet`, B3). A relaunch reads the switch again, and the answer goes to the phone at once (`fxBoot` calls `remoteStatusChanged`, B2).
- **The held line names the effects (v1.3.2, A1).** A standing request that holds on this tablet is named in the
  release-all sentence by its own word (`HELD_WORDS`: `fx` reads 'כיבוי האפקטים בשיחות'), so the parent sees what the
  release will end.

### 14.4c The profile's add-ons switch and the device block — built in v1.4.0, not yet run on a device

Decided with the user on 29.12.2026: **one switch for every video add-on, per profile** ("דגל שיאפשר את כל התוספות של הוידאו; כשהוא כבוי יש רק שיחות וידאו ללא אפקטים בכלל"); **an add-on runs only when this device's switch (§14.4b) AND the profile's switch are both ON**; the parent's settings gain **a device selector** ("בחירת מכשיר בהגדרות"), so the switches of this device and of another tablet are reachable from the settings and not only from the remote tab.

- **What the profile switch is.** `videoEffects` (`calllogic.js`, `VIDEO_EFFECTS_KEY`) is a per-profile synced setting. A profile that never wrote it is ON. On a tie between two copies it is OFF in both orders (`settings.js`, `SAFE_ON_TIE`), so a profile never gets its add-ons on a tie. It covers the picture effects (the filters, the tints, the corner overlays, the avatar), the reactions and the quality bubble. In the parent settings it is `#video-effects-toggle`, under the video-calls switch, with its owner label. Its sentence says that the add-ons work only while this device's "אפקטים בשיחות" is on too.
- **The room's one answer.** `effectsNow` (`callfx.js`) is ON only when neither side is OFF. Each side is `{off, unread}`: `off` must be an explicit `false` to be ON, and an OFF is a parent's choice only when `unread` is an explicit `false`; any other OFF is unread, and `unread` is reported only when no side is a choice. The device side is §14.4b's pair. The profile side is `profileEffectsRead` (`calllogic.js`) over every profile that decides the call (`videoDecidingIds`: the active profile alone; with none open, every profile): every one must read ON, a parent's OFF beats an unread one, an unreadable list or store is unread, and an empty list (no child profile) allows.
- **One door.** `applyCallEffects()` (`app.js`) is the ONLY caller of `callRoom.setEffects`. Every path that changes either switch ends there: the boot read, a parent's standing request, the release-all on the tablet, the profile's re-read (`refreshCallEffects`, from `refreshCallVideo`), and a settings write (`onSettingsWritten`, which never waits).
- **The device block, "מכשירים ושיחות"** (`ui/settingsdevices.js`, mounted once by `initRemote` into `#settings-devices`; its pure rules in `devicesettingslogic.js`; the DOM helpers it shares with the remote tab in `ui/dom.js`). The selector's first choice is this device (`SELF_CHOICE`); the other choices are the family's tablets (role `controlled`), by name. For **this device** the block has the calls switch (`setCallsOn`), the effects switch (`setSelfCallFx`, which is `applyRemoteFxWant`, the same write a parent's request makes, with its unread line) and the location switch (`setArmed`). For **another tablet** it has its effects switch only: the block sends the standing request `fx` through `WANTS.fx` (no new verb; the box stays as it was until the tablet reports), while that tablet's calls and location switches change only on that tablet, and the block says so in words. The family's STUN switch (§14.4) is in the block with its explanation.
- **Version gate.** A tablet below `ADDONS_FROM` = 1.4.0 (`remotelogic.addonsSupported`) does not read the profile's switch, so its calls keep the device's own switch only. The block names every such tablet in a note (`addonsVersionNote`). That is the trade-off: a family whose tablet has not been updated has the profile switch on the phone but not on that tablet until it is.
- **Every sentence after a press is decided in one place** (`devicesettingslogic.js`): a refused calls grant says it is missing the camera or microphone permission on the device; a location grant that was refused says so and that the permission is asked only when the switch is pressed here; a write that did not land says "השינוי לא נשמר — נסו שוב", and an unreadable answer is never taken for done; a request that did not leave says why, in the words of the device card (`sendErrorText`).
- **Guards.** `test/video-effects.test.mjs` (the profile read's matrix, `effectsNow`'s full table, the fail-closed rules, `addonsSupported`), `test/devicesettingslogic.test.mjs` (the selector's list and order, another tablet's view, the version note, and every sentence the block shows after a press), `test/settings-devices-wiring.test.mjs` (the markup, the single `setEffects` door, the strict reads, the mount and its doors, and the boundaries: no HTML is painted, no capture or position API is named, only `app.js` imports the block, and the block's one standing request is `fx`), `test/settings.test.mjs` (the tie in both orders). Planted-regression checks: the first version of these rules was swept on a scratch copy (not kept in the repo). The review fixes below are pinned by the tests named for them; they have not been swept.
- **Known bounds.** A tablet below 1.4.0 ignores the profile switch (the note says so). The room's unread line covers an OFF that no parent chose on either switch, and its chosen-off line names a parent's choice on either switch. Under node the `app.js` guards are source guards: the DOM is verified on a device and in the browser run, not in node.
- **Review fixes (v1.4.0, before the release).**
  - *Two sources for the device's OFF.* `CALL_FX_OFF_VALUE` (`'1'`) is a phone's standing request; `CALL_FX_SELF_OFF_VALUE` (`'2'`) is this device's own switch in the device block (`setSelfCallFx`, which calls `applyRemoteFxWant` with `self: true`). Both are OFF to `effectsOffOf`. Release-all releases a phone's OFF and an OFF that nobody chose, never the parent's own choice: `heldFxFrom` names the `fx` item only for those, and `fxSelfAtBoot` reads a `'2'` from the boot read (an unread read is never a self choice). Before the fix, release-all turned the parent's own OFF back on, which the parent had not asked for.
  - *Two refusal sentences.* `fxRefusalCode(device, profile)` names the switch that is OFF: `fx-off` or `fx-unread` for the device, `fx-profile` or `fx-profile-unread` for the profile ("האפקטים כבויים לפרופיל הזה לפי בחירת ההורה", "האפקטים כבויים כרגע, כי המכשיר לא הצליח לקרוא את ההגדרה של הפרופיל"). The profile's sentence never names the device.
  - *A reaction from the other side* is refused while the effects are OFF, as in the first item of §14.4b (decided with the user on 29.12.2026). The room is the only sender in the app: `callsession.js`'s own `sendReaction` has no caller outside the tests.
  - *A tablet that reports no version* is shown in the version note as "לא ידוע איזו גרסה רצה", never as an old build (`addonsVersionNote`).
  - *The device block's paint order.* The lock (`disabled`) is set before the box's checked state, so a box locked by an earlier paint is updated when the lock lifts (`paintOther`, `ui/settingsdevices.js`). The tab's handler calls `d.engine()` only through `safe(...)`.
  - *The hints' spacing.* In the device block each hint sits on its own line under its label (`.sd-row .setting-hint` and `.add-on-row .setting-hint` in `www/css/styles.css`). Before, the hints ran into the labels. Checked in the browser on the dev server, not on a device.
  - **Known bound (F7).** The sentence after a press in the device block stays until the next press or until the app is restarted: the settings screen has no leave hook, so an answer given on one visit is still shown on the next. A leave hook would be a new seam in the settings screen; it is not built.
- **Not verified on a device.** The settings screen on the family's phone, a live call's picture and reactions with each switch OFF, the device block against a real tablet over the live database, and the location prompt that the switch raises. The device items are in TESTING.md, "Profile add-ons switch and the device block (v1.4.0)".

### 14.5 The call's ring while the app is closed — built in v1.3.2, released 29.12.2026, not yet run on a device

Until v1.3.2 a call rang only while the tablet's app was on the screen: a closed tablet was woken with the ordinary
notification, and nothing rang. v1.3.2 makes a call ring the tablet the way a phone call does, with the same tune
inside the app and out of it.

- **The wake carries the kind, and nothing else.** The phone asks for a call's wake with `c: 'call'`
  (`remotehost.withWake` → `remotelogic.callWakeKind`; `wakelogic.buildWakeRequest`). The relay signs the kind under
  the MAC (`|call` after the nonce), so a plain request cannot be turned into a call's ring on the wire. The FCM data
  message carries `c: 'call'` beside `k: 'wake'`. The label names a kind; it is not content: the wake still carries no
  command, no name and no call data.
- **The native ring.** `KidsMessagingService` starts `CallRingService` for a wake with `c == 'call'` and posts the
  ordinary notification for any other wake. The service runs in the foreground (`specialUse`, declared in the
  manifest; no permission added) on channel `kp_call` (IMPORTANCE_HIGH, no channel sound, a vibration). Its
  notification reads "שיחה נכנסת" / "ההורה מתקשר" — it names no one — and opens MainActivity from its content and
  full-screen intent. The service plays the in-app tune (`CALL_RING_NOTES`, mirrored in Java;
  `test/call-ring.test.mjs` compares the two tables) on the media stream, at the tablet's own level: nothing reads or writes a
  ceiling, and the ring sets no volume. The calls switch is kept natively too, and the value pushed is the device's calls switch AND every profile's
  switch: `pushCallSwitch` writes `kp_call_switch`/`on` through `setCallRinging` (default ON), and a call's wake rings
  nothing while it is off. A closed app has no profile open, so the picker's rule applies to it (v1.3.2): a ring that a
  profile has switched off is not sounded, because the app would refuse it at the picker anyway. The app pushes the value
  at boot, on every change of the device switch, and on every refresh of a profile's switch (a settings write, a
  profile's opening, a deleted profile).
- **The ring ends by itself** after 40 seconds (`RING_MS`), when the app takes the ring over (`callRingStop`), when
  the app refuses a call it has read (`runRemoteCommand`; see "Which refusals end the ring" below),
  when the call ends, when the task is swiped away (`onTaskRemoved`), and when the service is destroyed.
- **Which refusals end the ring (v1.3.2, review findings 5 and 6).** A refusal the app reads ends a ring a wake may have
  started, with two exceptions, both decided in `refusalEndsNativeRing` (remotelogic.js). `not-foreground` does not end
  it: there the native ring IS the ring, and the caller's own wake asks again. `locked` does not end it either: a
  non-parent's call under a lock never rang natively, so a stop would silence a PARENT's ring. A cancel that finds no
  ring of the app's own still ends the native ring (`remoteCallCommand`'s cancel branch): the native ring carries no
  session id, so a stale cancel can silence a fresh ring of the same device. That is an accepted bound, recorded here. **Open decision (review F1).** A `locked` refusal does not end a ring that the native store let through: such a ring keeps sounding to its 40 seconds, because stopping it would silence a parent's concurrent ring (the reason above). The alternative is to stop the ring on a `locked` refusal too. The code keeps the current rule; the user decides.
- **Not while the app is on the screen.** `MainActivity` tells the service whether the app is visible
  (`noteAppVisible`, from `onResume` and `onPause`). While it is, a start does nothing and the app's own ring plays
  alone. A start the system refuses falls back to the ordinary wake (`RemoteControlService.postWake`), so the child still gets a
  notification.
- **In the app.** The in-app ring is `ui/sound.js` `playCallRing`, scheduled from the same `callRingPlan` (triangle
  notes on WebAudio; it ends by itself at the same 40 seconds). `callSessionNow` stops the native ring when the app's
  ring takes over (`showRing`, `hideRing`, `stopNativeRing`).
- **Reach.** The ring's reach window, `CALL_REACH_MS`, is 120 seconds: from the first send until the tablet has taken
  the ring. The ring's own 40 seconds start only once the tablet has taken it. The window covers the waits the dial
  performs in their longest order: the wake (8 s), the wait for a closed tablet to come online (60 s), the first
  receipt (12 s), a forced wake for a tablet that answered `not-foreground` (8 s), the wait before the re-ask (15 s)
  and the re-send's receipt (12 s). That is 115 seconds, pinned by `test/call-ring-rules.test.mjs`. That chain is a parent's. A child's ring to a closed tablet has no wake and no wait for the tablet to come online
(review B2): it is written at once, and only the 12-second receipt wait remains, so the caller hears the `no-ack`
line about 12 seconds after dialling (`background` when the caller's own app is hidden), and the call does not start. The transport's
  own timeouts are not added: a network that fails there ends the call with its own code. v1.3.2 raised the window
  from 90 seconds, which did not cover the re-ask.
- **Re-ask.** A tablet that answers `not-foreground` is online with its app off the screen. It gets one forced wake
  (`remoteWakeFor`), a 15-second wait, and one re-send. The forced wake is the call's own kind for a parent's ring and a plain wake for a child's (review B2). A cancel never
wakes anyone.
- **A cancel is silent (v1.3.2, N3).** With the screen off the engine runs a `call` `cancel` at once (`screenPlan` →
  `isSilentCallCancel`): it wakes nobody and only ends a ring. A ring, a mute and any junk value still wait for the
  screen. A closed tablet has no open connection to receive a cancel, so its native ring runs its own 40 seconds (the
  bound below).
- **Known bound: a closed tablet rings on after the caller hung up (v1.3.2, N2).** The wake carries no call id and no
  time, so the tablet cannot tell a cancelled call from a fresh one. A fix needs a timestamped wake or a relay change;
  neither is built. This is an open question for the user.
- **A refused notification permission (v1.3.2, N1).** The service does not check the notification permission before it
  rings. Without it the melody still plays at the tablet's own level, and Android suppresses the full-screen call
  notification. Whether a refused permission should stop the ring is an open question for the user. Not verified on a
  device.
- **Floating window (v1.3.2, V10).** Leaving the screen clears the app's visible flag (`MainActivity.onPause`), and a floating video is the app leaving the screen. So a parent's call that rings while a video floats sounds the app's own tune beside the floating video. It is not a lock bypass: the native ring checks the lock (`lockedAgainstCalls`) before it sounds, and a floating video does not skip that check. Not verified on a device.
- **Native hardening (v1.3.2, N4–N7; both java copies).** A start removes the finish timer before it arms its own, so two
  starts never stack two timers (N4). The ceiling re-clamp of N5 (`RECLAMP_MS`, every 500 ms) is retired with the ceiling: the ring has no level of its own, so a volume press during it changes the ring like any other sound. The wake
  for a refused start sits in its own `try`, so the ring still ends and the service returns (N6). A track that did not
  start is released on every way out (N7).
- **Who is woken.** A PARENT's call wakes an offline tablet the way a command does (`wakeFirst`, `wakePlan`): at most once a
  minute, only to a device whose card carries its FCM token, and, for a tablet that is not a parent's phone, the call waits for
  the tablet to come online (`commandMayGo`, 60 s at most); when it never comes up, the call is not sent at all. A parent's phone is woken at once and not awaited (`callWakeAtOnce`): it never
  publishes a status, so it cannot be seen online. A tablet whose LAST status says calls are off is not woken at all,
  and its call goes straight into its mailbox (`stat.call === 'off'`). The calls switch is changed only on the tablet
  itself, behind the parent code, so the app is open when it changes and pushes the change to the native side at once:
  a closed tablet's ring honours the switch as it was last set. The wake also says whether the SENDER is a parent's
  device: `p: 'parent'`, beside `c: 'call'`, signed as `|parent` after `|call` (`remotehost.wakeFirst` → `isParentSelf`,
  `wakelogic.wakeMessage`). The relay accepts `p` only beside `c: 'call'`. The label names a role, not content; a tablet
  under a lock needs it (the next bullet).
- **A CHILD's ring is not woken at once (v1.3.2, review B2).** A call from a device that is not a parent's (`isParentSelf`
  is false) is written to the tablet's mailbox at once, with no wake and no wait for the tablet to come online
  (`remotehost.withWake`, `childRing`). A tablet that is closed never reads it, so no receipt comes back: after the
  12-second receipt wait the caller hears the `no-ack` line (`background` when its own app is hidden), and the call does not start. A child's
  call to a PARENT's device still wakes that device at once, as a plain wake and never as a call (`callWakeAtOnce`;
  `wakeFirst` makes a child's kind plain). The only wake a child's ring can get is the re-ask's (§14.5, Re-ask): a plain wake, sent once, to a tablet that answered `not-foreground`.
  **Known bound, open decision for the user (review B2).** The caller of a closed tablet is not refused at once: it hears
  the `no-ack` line only after the 12-second receipt wait. A
  refusal would need the tablet's presence on the child's device, and the app does not have it there: the device list
  is built only while the app watches (§6), and "not on the screen" cannot tell a closed tablet from a backgrounded one,
  which is still alive and takes the ring through its own not-foreground retry. A refusal sentence at once would need a
  presence the app would have to carry; the user decides.
- **The lock windows (v1.3.2; the user's option A).** A tablet under ANY lock — the rest break included — must not let a
  call from a device that is not a parent's ring it, even with the app CLOSED. The app keeps the tablet's lock windows
  natively. `callLockWindowsNow` (app.js) reads the three sources through the same readers the locks use: the phone's
  standing lock (`remoteLockWindow`), the rest break (`scheduledLockWindow`: a countdown or a due break holds from its
  deadline for its length, and a break already entered holds until its own end) and the folder, sites or site lock
  (`containLockWindow`: until released is the largest integer JSON reads exactly). `callLockWindows` drops the windows
  that are over, and `callLockedAt` judges the call inside the app as well (`runRemoteCommand`, `commandGate`'s
  `callLocked`). `pushCallLock` hands the list to the native side (`KidsNativePlugin.setCallLock` →
  `CallRingService.setLockWindows`, kept under `kp_call_switch`/`lockWindows`): only when it changed, recorded as sent
  only once the native side confirmed it, and never two at once. The app pushes at the lock ticker (every 5 s), at every
  write of a lock (a phone's lock, a rest break's entry and arming, a folder or site lock set or released), at the boot,
  at a profile switch and at every return to the screen. `CallRingService.start(ctx, fromParent)` refuses a call from a
  device that is not a parent's while `lockedAgainstCalls` holds; a store the ring cannot read holds (fail closed); a
  parent's call rings under a lock, as the parent's own way to reach the child. **The refusal is silent**: no ring, no
  ordinary notification and no app wake. The caller hears the `no-ack` line about 12 seconds after dialling (`background` when its own app is hidden), as for any child's call to a closed tablet (§14.5); nothing shows on the tablet.
  If a ring sounded anyway (a stale store), the app's own refusal ends it (`runRemoteCommand`), except a `locked` refusal, which does not (open decision F1 above).
  **Bounds, stated not fixed.** The `p` label is self-declared, as a card's role is: the wake secret is the family's one
  shared secret, so a device of the family that holds it can label its call as a parent's. The user accepted this bound on 28.12.2026:
it is recorded here, not fixed. The same kind of bound applies to a call's `from`: `senderIsParent` (`remote.js`) reads the `from` the sender wrote in the call's command and then that id's card, and the result becomes `fromParent`, which the command gate takes as the lock exemption (`commandGate`, `callerParent`). A modified family device can write any parent's id there and pass that exemption with no label at all. The user accepted this path as a bound on 28.12.2026 too, the same class as the label's: every family device holds the family key by design, the database cannot tell its senders apart, and a real check would need a signature per device, which is a redesign. What such a call can start is a ring that a member taps to answer. No join is answered without a tap (§14.4a), so a `from` that a family device writes as a parent's id opens no camera and no microphone. What it does reach is a ring under a lock, a mute of a call member, and a parent's tune on a closed tablet (§14.4a, §14.5). The 28.12 acceptance rests on the premise that a camera opens only after a tap, and V5 keeps that premise (confirmed 29.12.2026). The windows are the tablet's
  own last-pushed state and are time-bounded natively: a rest break whose settings change while the app is closed is
  judged on its old deadline until the app opens. A push the native side refused (`setCallLock` answers false) leaves the store with the
  windows of the last push that landed, so a lock that began since is missing from it and one that ended is still in it,
  until a later push point succeeds. The later push points are the ticker (every 5 s while the app is open), a lock write,
  a return to the screen, the boot and a profile switch.
- **The rest edge (v1.3.2, review finding 1).** When the tablet starts to rest, it hangs up its own part of a call (`callRoom.leaveForRest()`, which is `hangup('rest')`; the other members stay in the call), and it reads a rest
  only when it HOLDS now: `restingNow` (remotelogic.js) over the phone's standing lock and the rest break, through
  `callRestEdge` (app.js). A countdown that is still counting is not a rest; a break that is due, or already entered,
  is one. Before this fix the edge read any scheduled window, a countdown included: a call up when the countdown was
  armed ended at the arming, and a call started during the countdown never ended when the break began.
- **Dialing under a lock (v1.3.2, review finding 2; decided for the release, to be confirmed by the user).** A locked
  tablet places no call. Under ANY lock (the rest break, the phone's lock, a folder or a site lock) a dial is refused
  with `locked` before any pair, session or ring exists. The tablet shows the call's toast `לא בוצע — המכשיר נעול כרגע` (`endReasonText` → `refusalText`). The room reads the lock synchronously (`lockedNow` in
  callroom.js, `callLockedHereNow` in app.js), so a dial is never held back to wait for a read. The reader judges the
  windows last pushed, against the clock on every read; before the first push it reads as locked. The callee's rule
  above lets only a parent's call ring under a lock, and this dial rule is stricter on purpose. The consequence is a
  known gap: a parent-started group call under a folder or site lock can leave the locked tablet unlinked to a sibling,
  because the roster dials it would make are refused. Narrowing the rule to the rest break alone is the alternative; it
  was not taken.
- **Bounds, stated not fixed.** A tablet on mute rings silently: the ring plays at the tablet's own level, so a level of 0 is silence. On Android 14
  and later the full-screen launch needs "Full screen notifications" allowed for the app (Settings → Apps → Special
  app access); without it the wake arrives as a heads-up notification and the child taps it. The relay's quota is
  shared with commands. A tablet on v1.3.0 or 1.3.1 (call-capable, but without this ring) receives the call's wake as
  an ordinary one: its notification shows and no tune sounds, and the call itself is judged when its app opens.
- **Open decision (review F2): a profile open in the background.** The closed-app ring reads the switch of EVERY profile (`pushCallSwitch` → `allProfilesAllowed`), so when the app is in the background with a profile open, one profile switched OFF silences the ring for the open profile as well. The alternative is the open profile's own switch, which is what the in-app rule uses. The code keeps the current rule; the user decides.
- **Resolved (review F5, A2): a call and a plain wake no longer share one in-flight wake.** `commandMayGo` keys its in-flight wake by the kind (`wakeKey`, `remotehost.js`): a call joins only a call's wake, and a plain command only a plain one, so a call never goes out without `c: 'call'` by joining a wake sent for something else. Two calls to one device still share one wake.
- **Verified so far.** Node: `call-ring-rules` (the tune, the ring's timeline, the reach arithmetic, the wake kind),
  `call-ring-glue` (the sound over a fake AudioContext, the platform wrappers), `call-app-wiring` (the overrides and
  the imports, the refused call's stop), `call-ring` (the service's order, channel, end and start guard, the
  calls switch's default and write, the manifest), and `remote-native` (the seven pinned pairs, byte-identical). The lock windows: `call-lock` (the three sources, what is over is dropped, junk holds nothing, a phone's lock, a rest break, a folder or site lock, and the command gate under any lock), `call-ring-glue` (`setCallLock` hands the windows under the key the ring reads, and answers false where it cannot), `call-app-wiring` and `remote-wiring` (the push points, the one reader of the rest break, the judging of a command under a lock), `wakelogic` and `remotehost-wake` (the parent's label only beside a call and signed after its kind; a parent's plain wake goes out unlabelled), `call-ring` (the store's order, its fail-closed reads and its element check), and, in `remote-wiring`, the wait branch, which reads the sender's card only until the wake for that command has gone.
  Planted regressions: 23 on the native guards, 12 on the pure rules and their pins, 14 on the glue, and 12 on the
  calls switch (its native guard, its push at boot and on every change, the refused call's stop, the wrapper). The lock windows: 40 planted regressions, of which 36 went red on the test that owns them, each for its own reason; the other 4 were equivalent and were not pinned but deleted: `remotelogic.remoteLockWindow`'s `expired` clause (`evalRemoteLock` already answers 'off' for an expired lock), the `typeof` checks beside `Number.isFinite` in `callLockPair` and `callLockedAt`, and the `kind === 'call'` guard in `remotehost.wakeFirst` (`sendWake` already sends the label only beside a call). The
  debug build compiles and packs (`assembleDebug`, 2026-12-27: BUILD SUCCESSFUL). `aapt2 dump badging` on the packed APK (`com.assaf.kidsplayer.dev`, versionName 1.3.1-dev) lists the same 19 `uses-permission` entries as the build before this change, so v1.3.2 adds no permission to the
  manifest. **Not run on a device**: delivery to a closed tablet, the notification and its full-screen launch, the
  loudness at the tablet's own level, each stop path, the switch with the app closed, the lock windows (four items under the heading below: a call from a device that is not a parent's under a lock, a parent's call under a lock, a rest break maturing while the app is closed, a folder or site lock set from a phone), and the relay redeployed. The device items are in [TESTING.md](TESTING.md), "Call ring while the
  app is closed (v1.3.2)".
- **Verified after the independent review (28.12.2026).** Node: `call-review-fixes` (nine tests: the rest edge's pure
  rules and its wiring, the refusal rule, the dial's order under the lock, the room's look, the mute hook and their
  source pins) and `callroom` (40 tests, now with the dial lock, a reader that throws, the look kept across a new link
  and the mute hook on a fresh open, and a remote stream's repaint of the room) and `call-stream-repaint` (one test: a
  stream repaints the room); all 50 green in the three files, and the full suite (`npm test`) 1904 tests, all green. Planted: 19 new regressions across findings 1 to 6, each red
  on the test that owns it, and the 27 earlier ones still red (46 of 46). Finding 4's trigger is narrow: it needs the
  last lens holder to end inside the async gap of a join's accept (the accept that runs on the child's tap, V5 of 28.12.2026; before V5, also an auto-accept), a window the rig cannot time, so the room-level
  behaviour is pinned by the share-level test and the wiring guard, not by a race test. **Not run on a device**: a
  locked tablet placing no call, and a call across a rest break's countdown (the device items are in
  [TESTING.md](TESTING.md), "Call ring while the app is closed (v1.3.2)").
- **Browser check of the call screen (28.12.2026; the dev server, the real panel in `ui/callpanel.js`, empty streams, no call, no camera, no microphone).** A four-member call painted in a grid: each name, the muted and asking badge on the one muted member, the parent's mute button only on live, unmuted members, and the tray up on the call, hidden after `CALL_TRAY_MS` (5 s), and back on a touch. Its mute, look, add and hang-up buttons are the top element at their centres. The look sheet lists three tints, five corner emoji and the symbol avatars (eight symbols and "none"); each group has its own "none" entry. The picker lists only the callable devices (the TV box, the device itself and the excluded members are left out); the ring card and the picker sit above the call; the banner shows and clears; the console was empty. The check found one gap, now fixed: a stream that arrived after the room's last paint left its tile with no name until the next paint, so the pair's stream now repaints the room (`makePair` in `callroom.js`), pinned by the `callroom` test and by `call-stream-repaint.test.mjs`; a planted removal of the repaint is red. Not verified here: a real call, the stream itself, and any device (the device items are in [TESTING.md](TESTING.md)).

- **Verified after the second review of the call ring (28.12.2026; the fixes B1–B10, A2 and B2).** Node: the full suite (`npm test`) 2002 tests, all green. New or changed tests: `remotehost-wake` (a child's ring is written with no wake and no online wait, whether the tablet is online or not; a child's ring to a parent's device is a plain wake, sent at once; a child's forced retry is a plain wake; a call and a plain command keep separate in-flight wakes; a parent's ring to a parent's offline device is sent at once; a plain wake does not stand in for a ring inside the minute), `call-review-fixes` (the lock sources as lists), `call-app-wiring` (the boot read's rejection, the chained switch pushes, the ticker's retries, the lock sources of a closed app), `remotelogic` (a tablet in the background is away) and `call-ring` (the wake's route: a parent's call only). `remotehost-wake` ran three times in parallel, green each time. Planted: 10 regressions across these rules, each red on the test that owns it. **Not run on a device**: everything above; the device items are in [TESTING.md](TESTING.md), "Call ring while the app is closed (v1.3.2)".

## 15. Release gate (user directive)

This version is not released until all of these hold:

1. Documentation updated in the same change as the code — this file,
   [REMOTE_SETUP.md](REMOTE_SETUP.md), [ARCHITECTURE.md](../ARCHITECTURE.md),
   [TESTING.md](TESTING.md), CLAUDE.md.
2. A test for every new behaviour; pure decisions extracted so they can be tested.
3. Every guard proven red on a planted regression.
4. The whole suite green.
5. The changed flows verified end to end in the browser; device-only items written into
   the checklist.
6. An independent code review, findings resolved.
7. **On the release machine**: `npm run apk` (the real Gradle build — only a `javac`
   type-check was possible where this was written; **passed 2026-12-24**), the device
   checklist, and a real Firebase project passing the self-check (**passed 2026-12-24
   from a desktop browser**; the device's own run is part of the checklist). The device
   checklist is what is open.

**v1.2.0 was released with item 7's device checklist open** — the maintainer's decision
(2026-12-24), taken knowingly: the family is in practice the whole user base, and the
released build is the one that gets tested. Items 1–6 held. The gate is not rewritten to
fit: the checklist stays open in [TESTING.md](TESTING.md), a device's findings are
recorded there as they come, and a fix ships as 1.2.1. What bounds the risk meanwhile is
that the feature does nothing until a parent switches it on.

### 15.1 v1.3.0 against the gate (what the release tag v1.3.0 carries)

What holds in the v1.3.0 working tree (the overt peek, Phase 2, the calls, the Drive-folder
links lines and the PiP X close):

- **Verified**: the pure rules and the flows in node (`wakelogic`, `wakeclient`,
  `wakesettings`, `locationlogic`, `locationsession`, `peeklogic`, `peek`, the relay's logic in
  `test/wake-relay.test.mjs`); the engines against the database emulator; the native half as
  text (`test/remote-native.test.mjs`: the thirteen permissions by name, the receiver and the
  service in the manifest, the full-screen intent's permission beside its one call, both copies
  byte-identical); the wiring guards (`remote-wiring`, the location and wake wiring tests).
- **Not verified**: anything on a device. No build of this tree has been installed or run;
  the Firebase Android registration, the relay in a real Apps Script project, FCM delivery, the
  notification and full-screen launch, the device admin, the location read, the peek's camera
  and banner, the live view on a LAN, the calls, and the PiP X close are all open. The device
  checklist is [TESTING.md](TESTING.md), "v1.3.0 device checklist" and "Overt peek (v1.3.0)".
- **Planted regressions**: the guards of this change (the cadence and its in-use set, the owner
  binding, the PIN record) were each proven red on a planted regression. The earlier calls and
  Phase 2 guards are not recorded in this document.
- **Browser verification**: the calls, the cadence and the owner binding were not run in a
  browser. Their node tests and source guards stand in for that, and the device items are open.
- **Independent review**: none has been made of the calls or of this change. The review before a
  release is the user's gate (§15).

### 15.2 v1.3.1 against the gate (the release tag v1.3.1)

What holds in the 1.3.1 tree (the review fixes of v1.3.0: §4.1, §7.2, §8.2, §9, §14.4, and the PiP receiver):

- **Verified**: `npm test` 1640 of 1640, the five new tests of `test/pip-receiver.test.mjs` among them; the pure rules and the engines in node and against the database emulator (the key rotation order, the settings queue, the owner binding, the cadence, the stream close, the signalling sweep); the native half as text (`remote-native.test.mjs` and `pip-receiver.test.mjs`: the explicit receiver, `exported="false"` with no intent filter in both manifests, the permission set unchanged); the release build and `apk:verify`, run before the tag.
- **Correction (not part of 1.3.1)**: the 1.3.1 tree did NOT ring a call under a lock. Its gate refused every call under `locked` (`call` was in `CHANGES_CONTENT`, and `commandGate` answered `locked`), and its test pinned that refusal, although decision 8 said that calls ring under the rest lock. The verification above listed "the calls under the rest lock" as verified; it was not, and it is removed from that list. The decided rule (a call from a parent's device rings under any lock; any other call is refused) is in the working tree after 1.3.1, with its own tests (§14.4).
- **Planted regressions**: proven red for the key rotation order (item 12), for the stream close (item 13(b): it failed before the fix), and for the PiP receiver (item 13(c): an implicit broadcast and an exported receiver each failed one guard). The other new guards were not planted.
- **Not verified**: anything on a device (TESTING.md, "v1.3.1 review fixes — device items"). `firebase/database.rules.json` did not change and was not redeployed.
- **Browser verification**: not run; the in-app preview is not enabled on this install.
- **Independent review**: none of the 1.3.1 diff. Its findings are those of the review of 1.3.0 (§15.1), each answered by a fix and a test.
- **Decision**: released on the maintainer's go-ahead of 27.12.2026, with the device checklist, the planted regressions for every guard, the browser run and an independent review of this diff still open, as 1.2.0 and 1.3.0 were released with their gaps recorded here.

### 15.3 v1.3.2 against the gate (released 29.12.2026; items 6 and 7 open)

What holds in the v1.3.2 working tree: the call-effects switch (§14.4b), the group call's controls and look and the picture's quality policy (§14.4a), the call's ring while the app is closed (§14.5), and the review fixes of the self-check and the native ring.

1. **Documentation.** This file, TESTING.md (the device items of each v1.3.2 feature, and the planting numbers), REMOTE_SETUP.md ("Updating the database rules (v1.3.2)" and "Updating an existing relay (v1.3.2)"), and ARCHITECTURE.md (the new modules). **CLAUDE.md, partly updated.** On 28.12.2026 its v1.3.2 entry lacked the `fx` line and gave the 15 s figure and the 1740-test count. Its status line was updated on 29.12.2026 with the maintainer's OK; the `fx` line is still not in the entry, and that edit awaits the maintainer's approval.
2. **Tests for new behaviour.** Every new behaviour has a test. The decisions are pure modules (`callfx.js`, `callquality.js`, `callroomlogic.js`, `calllogic.js`, and the rules in `remotelogic.js` and `selfchecklogic.js`); the wiring that node cannot run is pinned by source guards.
3. **Planted regressions.** Every guard of this change was proven red on a planted regression. The screen word of the status (review B6, the fix of 28.12.2026) has three more, each red on the test that guards it: the tablet's publish, the reader and the phone's line. The final numbers are in TESTING.md: the review spec 24 of 24, the call-ring and wake spec 36 of 36, the self-check spec 13 of 13, and the picture's quality policy 57 of 61, where the other 4 are equivalent and not pinned. The first runs left 16 survivors: 4 real gaps (now pinned by new tests), 11 mutants that the sweep's own test lists did not name (corrected, and red in the files that pin them), and 1 mutation the runner refused (re-planted).
4. **The whole suite green.** `npm test`: 1995 of 1995 on the working tree, run on 28.12.2026 after the B6 fix (the one new test is the status's screen word).
5. **Browser verification.** Run on 28.12.2026 for the call-effects switch, in the two-origin rig of the dev server: a keyless copy of `www` taken BEFORE the B6 fix in item 3, the emulator under `/__rtdb`, a stubbed native bridge and a stubbed Drive. The family key was written into both devices' stores, so the backup's pairing was not run. Verified: (a) the release-all on the tablet sets the stored value back to `'0'`, the phone's switch shows on, and a reload does not apply the released request again; (b) an OFF request from the phone is applied on the tablet, and the phone's receipt reads "בוצע ✓✓"; (c) a look sent while OFF is refused with `fx-off`, and the phone's receipt says why; (d) a request sent while the tablet's screen is dark is held and not applied, and is applied once the screen is back. The screen was simulated through the engine's screen flag, not a real screen; (e) with the switch off, the call panel shows "האפקטים כבויים לפי בחירת ההורה" in place of the effects, hides the chips, the reactions and the look button, and keeps the mute, and the unread sentence renders too (a module-level render with a stub call, not a real call). The run found defect B6, the card's "send again" for a request the tablet was holding; it is fixed (§14.4b). Still open: the self-check press in the browser, and the group call's tray and look, which were not run.
6. **Independent review.** Open. The user's gate requires an independent review of the final tree, and no reviewer has read it.
7. **Release machine.** `npm run apk` passed for this tree on 2026-12-28: `app-debug.apk` (7.0 MB), versionName 1.3.1-dev, versionCode 10301, applicationId `com.assaf.kidsplayer.dev`. The packed assets equal `www`, apart from the Capacitor `cordova*.js` files. Open: the device checklists (TESTING.md, the v1.3.2 sections), the live database rules ("Updating the database rules (v1.3.2)" in REMOTE_SETUP.md), and the relay redeploy ("Updating an existing relay (v1.3.2)" in REMOTE_SETUP.md). The call-effects switch is offered only to a tablet that reports 1.3.2 or later (`FX_FROM`). The release tree reports 1.3.2 (the bump in `package.json` was part of the release on 29.12.2026), so a device on that build is offered the switch.

**Decision:** released on the maintainer's go-ahead of 29.12.2026. The device checklists, the database-rules paste and the relay redeploy (item 7) are not confirmed, and the independent review (item 6) is not done; this is the same kind of decision as v1.2.0 (§15). On the release tree: `npm test` 2005 of 2005, the signed APK verified with `apk:verify`, `versionCode` 10302, tag `v1.3.2` = `184f1d8`, `package.json` 1.3.2.

## 16. Handoff for the next session

Released since the v1.3.2 handoff: v1.3.3 (29.12.2026, tag `v1.3.3` = `59094eb`, fix commit `ae03730`). Its device items are in TESTING.md, "Call end: the banner and the sound"; the microphone indicator and the sound after a call are not proven here.

The release tag v1.3.0 (not pushed until the user approves the release) carries the permanent service and the screen rule (§8.2). Nothing of it has
run on a device, and it is the first device run to do: start with TESTING.md, "Permanent service and the
screen rule (v1.3.0)". Every other device item below assumes a tablet that listens with its screen off,
or that waits for a wake.

Then start from the device checklist for v1.3.0 (TESTING.md: "Overt peek (v1.3.0)", then "v1.3.0
device checklist"). Read §2 and §4 first; they are the contract. The device items for Phase 2,
in the order they depend on each other:

1. Register the Android app in the family's Firebase project, put `google-services.json` in
   `android/app/` (never commit it), build, and check that a token reaches the tablet's card
   (the phone's tab can wake it only then). REMOTE_SETUP.md, the English section at the end.
2. Deploy the relay, set `WAKE_SECRET` / `SA_JSON` (and optionally `FCM_PROJECT_ID`), open its
   URL once (`{"ok":true,…}`), save the URL and the secret in the app.
3. Wake a tablet whose app is closed (not force-stopped); then on Android 14 with and without
   "Full screen notifications" allowed.
4. Activate the device admin on the tablet; send "screen off"; deactivate it and check that the
   app can be uninstalled again.
5. Location: grant the permission (in this tree, through Android's settings — see §14.3), arm the
   switch, read a point, check the banner, the history and the map link; leave a point 30 days
   (or plant an old one) and check the sweep.
6. The PiP window's X: it should close the app (`closeDismissedPip`); the next launch is cold.

Grants asked on a parent's press, never at launch: the location grant when the location switch is
armed (`setLocArmed` → `platform.locationRequest`, §14.3), and the notification grant that the wake's
notification needs on Android 13+ when the parent presses the notifications button (`platform.notifyPermission`
through the panel's `notify.request`). The `WAKE_FROM` and `wakeSupported` constants were removed from
`remotelogic.js` (nothing called them): the device card's FCM token is the wake's only gate.

Things that will bite:

- The engine is deliberately dependency-injected — keep it that way; it is the only
  reason the pipeline is testable.
- `sig/<session>/<k>` already exists in the paths, the rules, the emulator and the size
  limits. Signalling payloads are envelopes like everything else (AAD
  `kp1/sig/<session>/<k>`).
- Adding a command is a product decision: it is something a phone can make a child's
  tablet do. Add it to `COMMANDS`, to `commandGate`'s lists, to the handler in `app.js`,
  to the tab — and to the tests that enumerate the catalog (they fail until you do).
- The permission count in the manifest is test-pinned. Changing it is supposed to be
  loud.
- **`CAMERA` gates "צילום סרטון" on the parent's phone (since v1.3.0).** The WebView needs that
  grant before it opens the camera app for the page's one `capture` input, so the first press on a
  phone may show Android's camera prompt. What a refusal leaves behind is a device item
  (TESTING.md, the v1.3.0 section).
- **A new way to start a video is a new door under the cards.** Shut it where it is —
  the count to the next video and the play nudge both ask `remoteHolds` before they
  act — and do not lean on the backstop (`remoteVideoStarted`): it pauses a video
  *after* it started, which under the siren is already a moment at full volume.
- **A fourth card must be placed in the stack deliberately**: its position in
  `index.html` is its place in the stack — and the siren's card is drawn one level
  above the others (`z-index` 81 over 80), so a card placed after it in the document
  would be drawn UNDER the siren while the remote and BACK took it for the top one.
  BACK must learn the new card too, and the guard that lists the three cards fails
  until all of it is decided. A card that makes sound must also say what it does to
  the recorded message's "one sound" rule (§7.1).
- **The recorded message's Drive transfer has never run on a device.** It is the
  WebView's own `fetch` to `www.googleapis.com` with a bearer token (the backup uses the
  native HTTP bridge, which has no CORS). The device checklist in
  [TESTING.md](TESTING.md) lists what to watch: the upload, the session address being
  readable, the download, and which phone-camera formats the tablet can play.
