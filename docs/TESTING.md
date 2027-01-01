# How this app is tested — and what the tests cannot see

`npm test` is ~1150 node tests and it is the fastest, cheapest signal in the project. It is
also **not sufficient**, and this file exists because that gap has bitten repeatedly: in the
v1.0.25/v1.0.26 work, **four real bugs shipped past a fully green suite** and were caught by
driving the app in a browser.

Read this before adding a feature, and before believing a green run.

---

## 1. What the suite covers

| Layer | Where | Notes |
|---|---|---|
| Pure decisions | `plan.js`, `playerlogic.js`, `normalize.js`, `quota.js`, `settings.js`, `order.js`, `search.js`, `spatial.js`, `tour.js`, `update.js` | The real logic. If a rule matters, it belongs here as a pure function. |
| Parsers | `classify.js`, `csv.js`, `ytrss.js`, `sync2.parseSourceRows` | Fed the exact strings the field produces. |
| CRDT merges | `drive.js`, `settings.js` | Commutativity **and** idempotence, always. |
| Wiring | `invariants.test.mjs` | Source-level pins: the tested core is the LIVE one. |
| Remote control (v1.2.0) | `remotelogic.js`, `remotecrypto.js`, `rtdb.js`, `remote.js`, `medialogic.js`, `drivemedia.js` | The one feature whose whole PIPELINE runs in node — two real engines against an emulator, and the recorded message's Drive door against an in-memory Drive. See below. |

**No DOM. No IndexedDB. No network.** There is no jsdom and no `fake-indexeddb`, deliberately
— the suite stays fast and dependency-free. The cost is section 2. (One deliberate exception:
a single loopback socket in `rtdb.test.mjs`, which proves that the database emulator's HTTP
face — the one `npm run serve` mounts — keeps streaming after its first event and releases
a client that dropped.)

### The two rules for a new test

1. **Extract the decision into a pure function**, then test the function. If a rule lives
   inline in `app.js`, it is untestable and it will drift.
2. **Plant the regression and watch the test fail** before you keep it. This repo has shipped
   guards that could never fail — a `walk()` that matched zero files, patterns that matched
   nothing this codebase can write, an import scanner blind to `await import()`. A guard that
   has not been proven to fail is decoration.

### Wiring pins (`invariants.test.mjs`)

A pure function nobody calls is worthless, so the suite also pins that production uses it.
The pattern (see `nav.test.mjs`'s `handleBack` test):

```js
const app = MODULES.get('www/js/app.js');
const fn  = app.slice(app.indexOf('async function onVideoFinished('));
assert.match(fn, /planAutoplay\(/, 'app.js re-implements the decision inline');
```

Match **call shapes**, never prose — several of these tests describe the bug they prevent in
a comment that names the very function or endpoint being banned.

### Remote control (v1.2.1) — the website lock ("נעילה לאתר")

Not yet run on a device. Items 1–8 and 10–12 need the phone and the tablet on 1.2.1; item 9 needs
a 1.2.0 tablet. The tablet must hold at least two approved sites for the profile it shows (added
in the מקורות tab).

1. Phone → remote tab → the tablet's card → "נעילה לאפליקציה, לתיקייה או לאתר". The picker lists
   the profile's approved sites in the profile's order, and 🌐 "נעילה לאתר" is enabled.
2. Pick the second site, leave the duration at 0 (until released) and press. The phone says "נשלח ✓",
   then "בוצע ✓✓". The tablet goes to the websites screen and opens that site in the viewer, and the
   toast says the parents locked the child on this site.
3. Tap another site's tile on the tablet. The locked site opens instead, never the tapped one.
   Back and home must not leave the locked site.
4. From inside the locked site, follow a link to another site. The other site must not open.
5. Let a page outside the lock be blocked, then approve it with the parent code. The child returns
   to the locked site, not to the site of the approved page.
6. A timed break that ends under the site lock lands the child on the locked site, not the gallery.
7. Release from the TABLET: its padlock with the parent code ends the lock, and the phone's card
   stops showing it. A press from the phone never releases a site lock.
8. Stale list: with the site synced to the phone, remove it on the tablet without a sync, then press
   it on the phone. It must say "לא בוצע — האתר לא ברשימה המאושרת של הפרופיל במכשיר", and no lock starts.
9. Older tablet (the 1.2.0 build) with a 1.2.1 phone: the picker and the 🌐 button are disabled on
   the phone with the version note, and nothing is sent.
10. A 1.2.1 tablet with no native website viewer (a TV box, a browser build): the 🌐 button is enabled
    and a press is sent. The phone must say "לא בוצע — לא נתמך במכשיר הזה", and no lock starts.
11. Offline: the locked site shows what the viewer shows for an unreachable page. The lock still
    holds and nothing else opens over it.
12. A lock that runs out while the child is INSIDE the locked site: set a site lock for one minute (not
    "until released"), open the site, and wait. The site must close at once and the home must show, with
    the toast "הנעילה הסתיימה". No padlock may offer a new lock over the site that was open, and the
    phone's card must say "הסתיים", not "שוחרר במכשיר עצמו, עם קוד ההורים".

Report what each step showed, with a screenshot of the phone's section. The browser run of the
phone side is recorded in CLAUDE.md, in the v1.2.1 entry.

### Remote control (v1.3.0) — the page lock ("נעילה לדף") and the padlock's own page

The page lock is the website lock's `page` grain: the TABLET names the page the child is on when the
lock arrives (the phone cannot see it), and locks that page's prefix. The suite proves the want, the
plan, the version gate, the `no-page` answer and the native read. The real page, the viewer and the
padlock are device-only.

1. Phone, a 1.3.0 tablet: remote tab → the tablet's card → "נעילה לאפליקציה, לתיקייה או לאתר". With an
   approved site picked, both 🌐 "נעילה לאתר" and 🌐 "נעילה לדף שהילד נמצא בו" are enabled.
2. Phone, a 1.2.1 tablet: the page button is disabled and the note says "נעילה לדף דורשת שהמכשיר יעודכן
   לגרסה 1.3.0 לפחות". The whole-site button stays enabled.
3. Child on a page of the picked site (not the site's home page). Duration 0 (until released), press the
   page button: "נשלח ✓", then "בוצע ✓✓". The tablet stays on that page, and the toast says "ההורים נעלו
   את הילד על הדף הזה".
4. Inside the locked page, follow a link that leaves the page's address: it must NOT open. A link that
   stays inside the page's address still opens.
5. Child on the websites screen (no page open), press the page button: "לא בוצע — הילד לא נמצא עכשיו
   בדף של האתר הזה במכשיר". A lock that was already there stays exactly as it was.
6. Child on a page of ANOTHER approved site while the picker names this one: the same refusal.
7. The padlock's own page (a correction in this build): open a site, follow a link to a second page of
   the same site, tap 🔒 and choose "רק הדף הזה". The lock must hold the SECOND page, the one on screen.
   Before 1.3.0 it held the page the viewer was first opened on.
8. Restart the tablet's app during the page lock: the child lands on the locked page, not on the site's
   home page.
9. Release with the parent code on the tablet's own padlock: the page lock ends and its site keys are
   cleared.
10. A page lock whose timer runs out with the child inside the page: the same as item 12 above.

### Remote control (v1.2.1) — a recorded message's card survives the camera app

On the RELEASED 1.2.0 build this is the first device item to run. Phone (the parent's), with the
tab open and the tablet online:

1. Remote tab → the tablet's card → 🎥 הודעה מוקלטת → 🎥 צילום סרטון. Record ten seconds with the
   camera app and confirm. Back in the app, the line under the buttons must say the recording is
   chosen ("סרטון · … מוכן לשליחה"), the section must still be open, and the card must not have
   been redrawn.
2. Press "שליחת ההקלטה". The tablet must play it. (1.2.0: the section closed and send said
   "לא נבחר סרטון".)
3. Repeat with 📂 בחירת קובץ, choosing a voice note from another recorder.
4. Put the phone in the background for about 30 seconds with a recording chosen, bring it back.
   The recording is still chosen; the card is the same ("מתחבר מחדש…" may show for a moment).

Report what the card showed at each step, with a screenshot. No device log is needed for this one.

### Remote control (v1.2.0) — the one feature whose whole pipeline runs in node

Everything `remote.js` touches is injected, so the suite can do here what it can do nowhere
else: run **two real engines** (a phone and a tablet) with the **real transport** (`rtdb.js`)
and the **real cipher** (`remotecrypto.js`) against an in-process database emulator
([tools/fake-rtdb.mjs](../tools/fake-rtdb.mjs)) that enforces the shipped rules file.
The recorded message's Drive door (`drivemedia.js`) is built the same way — `fetch`, the
token, the clock and the timers are handed in — so every request it can make runs against
an in-memory Drive inside its own test file.

| File | What it proves |
|---|---|
| `remotelogic.test.mjs` | every pure rule: ids and paths (a hostile id can never steer a path), the readers re-normalizing every value, `commandVerdict` (life, future tolerance, handled ids, the replay floor), wants (last-writer-wins, stale, future), the lock/containment plans (the website lock: its want and id, its plan, `siteLockSupported`), `commandGate`, the catalogs, the texts — and the small decisions the app's handlers are built on: `transportPlan` (a parent's pause under a card), `remoteLockStarted` / `armedAfterRest` (the tablet rested), `siteReturnPlan` (the website a card closed), `failureCode` (a handler's word is not an answer), `fixedVolumeRefuses`, `dimLevel`, `linkText`, `urlResultText` (an address saved OR removed that the backup did not take says so — the other devices were not told), `ringLeftover` (the level a siren that never ended still owes — put back only downward) — and for the parent's cards `cardHoldPlan` / `overlayResume` (EVERY card silences a playing video; a dismissed card restarts only the video the cards paused, never a person's pause) and the `media` command's value (one Drive file id and nothing that could steer a URL) |
| `remotecrypto.test.mjs` | the cipher's properties, each stated as the attack it stops: an envelope opens only at its own node, one flipped bit is rejected, junk is "not from the family" and never a throw; every receipt, standing request and ordinary command seals to ONE size (the padding buckets) |
| `rtdb.test.mjs` | the transport (timeouts, the POST-override fallback — for a refused write and for one that timed out, a non-JSON 200, a body read only up to its ceiling, SSE and every way a stream ends), what a TYPED database address asks for (`typedDbUrl`: a blank field — also one holding only spaces — is "back to the build's own", anything else must be a usable address) **and that the shipped `database.rules.json` and the emulator describe the same tree**, key-shape rules included: one schema is derived from the rules file, one from the emulator, and they must be equal — the emulator is evidence about Firebase only as long as that test holds |
| `remote.test.mjs` | the pipeline, phone → tablet → phone: sent / executed / receipt; the website lock (a site reaches the tablet as its id and duration; a refusal is answered and is not a lock that ended; an address is never sent as a site; a page lock reaches the tablet as the page grain, and a refused page is answered, never taken for a release); late commands; freshness on the server's clock; the same press twice; **everything a stranger who knows the address can try** (noise, replay, a command moved to another device, a planted clock, an old card or status put back — also after junk, a delete, the tab left or the app in the background — a standing request rolled back, a registry filled with junk); two families on one database; switched off = silent; a restart; leases and the 20s heartbeat — a tab opened and closed in one breath is not watched, and "I am watching" is said again the moment the clock is measured; the background; the polling fallback; a flooded inbox and its recovery; **the clock**: nothing judged, answered or announced before THIS session measured it, a wall clock set back and forward under a running session, the retry pace; **receipts**: owed until written, across a dead network, a dead session and a restart, and never written twice; standing requests one write at a time, a look before a late write, "sent but not confirmed"; an unreadable store is not an empty one; `diagnose()` green on the shipped rules and red on an open database or on rules that do not enforce names |
| `remotehost.test.mjs` | the family key's ONE home, **run** (until the third review it was pinned as text only): a key is minted only with a backup that was read and a store that could be — never beside a key that is there; enabling again adopts; a key that arrives with a settings write reaches the running engine with no call site involved, and a store that cannot be read is not "the feature was switched off"; a reset mints a new key and empties the mailbox the family leaves, a stranger's leftovers included; switching off removes the key for everyone; an address that is not one changes nothing; a CHANGED address is a new engine — in place when the write answers — the same address is not, and one that arrives with a settings write builds its engine by itself (which is what tells an open tab to read its address form again). One module, one engine: the file's tests are a sequence |
| `medialogic.test.mjs` | the recorded message's pure rules: what may be sent (a video or a sound recording, not empty, at most 64 MB) and what a file is taken for — its TYPE first, its extension only when the type says nothing; the name and the ONE tag a recording carries (never the backup's); the two text ends of a one-request upload (no header can be forged through a file name); which address may be sent the bytes (Drive's own upload endpoint, nothing else); every way Drive answers an upload — "full" told apart from a rate limit; what the tablet accepts as "a recording this app made"; what the phone is told; the card in every phase, a clip shown as a voice message where its picture cannot be decoded, where a TV remote's OK lands; a transfer's wait growing with its size; **and the retention plan** — a file is named for deletion only if EVERY condition holds (the tag, the name prefix, none of the backup's tags, older than the cutoff by Drive's own stamp, not the backup's id), checked in the plan itself and never left to the search |
| `drivemedia.test.mjs` | the Drive door against an in-memory Drive that records every request: one request up to 5 MB, a session above it — a session Drive did not open is never sent to, an address that is not Drive's never gets the bytes, an unreadable address costs a slower upload and not the feature, a failed session is not a second upload; what may not be sent is refused before anything leaves the device; the type that was judged and the tag that was promised; **every wait is bounded** — a token that never arrives, a call that never answers, a body that stalls half-way, and `info`'s ONE deadline for the token and the question together; `download` — only a `200` is the file, the whole of it, under the type Drive holds, and a transfer the caller gave up ends at once; the round trip (what one device uploads is what another plays); and **the sweep** — old recordings go, the backup, the young and the untagged stay; a list that NAMES the backup still cannot make it delete the backup; NOTHING is removed when the backup's id could not be read, when there is no clock to measure from, when the list could not be read or after a dead line; only a real removal is counted |
| `peek.test.mjs` | the overt peek's capture and viewer (`peek.js`) against stubbed devices: arming (both grants, or nothing; taking it away ends a running peek), the refusal order with the camera never opened on a refusal, the banner and the chime, the two-minute cap, every way a peek ends (each one in the activity log), the clip's seal, name and upload (and what a failed upload or seal says), the tablet's answer to the phone's offer (its own session only, host candidates only, none when no offer comes), and the phone's viewer (a refusal keeps its reason; no picture is called live without one), the clip's mark (unlisted; `ready` only after the upload; `failed` for a clip that cannot be saved), and the parent's acceptance (once, after the tablet's answer, never after a refusal) |
| `call-stun.test.mjs` | the family's STUN switch for calls outside the home network (`callstun.js`): the value's shape (exactly `on`), the one server, a fresh list per call; the peer link reads the switch when it is made, drops every TURN server, and the live view stays host-only; `app.js` (the getter, the boot read, the settings listener, the write value, fail-to-OFF) and the remote tab (the box, its repaint, the visit's read) by source guard. 11 tests. |
| `call-effects.test.mjs` | the call-effects switch's pure rules (v1.3.2, REMOTE_CONTROL.md §14.4b): the stored value (`'1'` is OFF; absent, `'0'` and any junk are allowed), the look while OFF for every combination of the tables, the request's shape, the version gate (`fxSupported`), the status word, the refusal sentence, `wantPending`, the room's gates (a reaction, the picture's look, the quality line) and the card's view (`fxSwitchView`: the tablet's REPORTED state, never the request); and the line the call screen shows while OFF (`effectsOffLine`, calllogic.js: only an explicit false, the exact words, the same reading as the look), and the sentence for an OFF that no parent chose (`EFFECTS_UNREAD_LINE`; the room's `effectsUnread`), and the code a refused look carries (`fxOffRefusalCode`: `fx-unread` for an OFF nobody chose). 20 tests |
| `call-effects-wiring.test.mjs` | the switch's wiring at source level (v1.3.2): the tablet's boot read and its status word, the request's handler and its order, the look refusal, release-all (an unread OFF is cleared there and not reported to the phone), the room's gates and the flag it carries, the tray (hidden, not greyed), the line that says why while OFF (one rule, starts hidden, in the controls before the chips), the card (the reported state; a request disables it), the catalog and the rules, and that no capture API was added. 10 tests |
| `call-effects-boot.test.mjs` | `fxOffAtBoot` and `fxUnreadAtBoot` (v1.3.2, REMOTE_CONTROL.md §14.4b): a boot read that answered decides; a read that failed, and anything that is not a read that answered, is OFF, and UNREAD (no parent chose that OFF); the rules agree with `effectsOffOf` on every read that answered, and unread implies OFF. 5 tests |
| `video-effects.test.mjs` | the profile's add-ons switch, its pure rules (v1.4.0, REMOTE_CONTROL.md §14.4c): the value a profile reads (`profileEffectsRead`: every deciding profile must read ON, a parent's OFF beats an unread one, an unreadable list is unread, an empty list allows), the one answer a room gets from both switches (`effectsNow` over every combination), and the version gate (`addonsSupported`, 1.4.0). The synced key's tie is in `settings.test.mjs` |
| `call-fx-sources.test.mjs` | the device's call-effects switch has two SOURCES (v1.4.0): a phone's standing request is stored as `'1'`, the parent's own switch in the device block as `'2'`, and both are OFF. The pure rules (`effectsOffOf`, `fxSelfAtBoot`, `heldFxFrom`, `fxRefusalCode`, the twelve OFF combinations of the two switches against `effectsNow`), the catalogue sentences of a refused look, and the wiring by source (`applyRemoteFxWant` writes `'2'` only for `self: true`; the boot read; the release list; the refusal) |
| `devicesettingslogic.test.mjs` | the pure rules of the parent settings' device block (v1.4.0): which tablets the selector offers and in what order, another tablet's effects view, the version note (a tablet that reports no version is not called an old build), and every sentence the block shows after a press |
| `settings-devices-wiring.test.mjs` | the wiring of the parent settings (v1.4.0) by source, since `app.js` runs in the browser: the profile's switch, the device block's mount and doors, the ONE `setEffects` door (`applyCallEffects`), the strict reads, and the boundaries (no HTML painted, no capture or position API named, only `app.js` imports the block, its one standing request is `fx`) |
| `settings-devices-paint.test.mjs` | the device block's paint order (the lock is set before the box's checked state) and its engine guard (`safe(() => d.engine(), null)`), by source on `ui/settingsdevices.js` |
| `call-bubble.test.mjs` | the call's screen with its menu behind a bubble (REMOTE_CONTROL.md §14.4c): what counts as a tap (a press that did not move), where the child's own picture sits after a drag (kept whole on the screen), and source guards for the bubble, the menu opened only by the bubble, the status line, and the self-view's drag |
| `callquality.test.mjs` | the picture's quality policy (`callquality.js`, v1.3.2, REMOTE_CONTROL.md §14.4): the statistics interval and the hysteresis (two bad samples step down, ten good ones step up, one level a step), the readers (a call's outbound picture, a nominated pair in milliseconds, the mesh's worst), the table of levels as a frozen product decision, `shedOf` and `senderPlanOf`, `pictureMode` (an avatar replaces the camera), `featureBubble` (the child's sentence only when a feature the child chose is really shed). 19 tests |
| `callquality-bounds.test.mjs` | the same policy at its edges, written after the planting sweep found 21 mutants the original file let through: the streaks and the one-level step report, the thresholds at their exact values (250 ms and 2 % are good; 400 ms and 5 % are bad only beyond them), the grey band (380 ms and 4 % hold the level and reset both streaks), the readers' worst-of, the precedence of the reasons (CPU, then bandwidth, then round trip, then loss), and the table's limits. 6 tests |
| `selfchecklogic.test.mjs` | the self-check's pure judges (`selfchecklogic.js`, §10.1): `batteryReading` (E1: the native status read into the judge's shape; an unknown level stays unread, so the row can still read), `judgeRing` with a call ring already sounding (A5: the test ring answers `busy` and silences nothing), every relay answer's own line, and the detail texts |
| `selfcheck-wiring.test.mjs` | the self-check at source level: the battery row reads through `batteryReading`, never the raw status object (E1); the ring row asks `callRingSounding` before it plays (A5); the report never shows a token, a key or an address (E6) |
| `call-ring-glue.test.mjs` | the call ring's sound in node with a fake audio context: `playCallRing` schedules the in-app tune; `callRingSounding` (A5) is true while its notes are due and false after them; a stop ends it |
| `call-ring.test.mjs` | the native call ring as text, both java copies: the melody table equals the in-app table, the permission names, the foreground type, the finish timer re-armed rather than stacked (N4), the refused-start wake inside its own `try` (N6), a track released on every way out (N7), and no ceiling anywhere in the ring (no store to read one from, no clamp, no re-clamp, no volume written: the child's own buttons move the tablet's level) |
| `wakeclient.test.mjs` | the phone's wake client: the bounded send, the one replay, and (E7) a late answer that arrives after the caller was answered `unavailable` posts nothing more |
| `callroom.test.mjs` | the group call's room over an in-process mesh (two to five devices, a fake clock): the 1:1 call, the full mesh, the join and the roster (every ring waits for a member's tap; C1: the ring is answered at once, even while the member's answer waits for its ICE gathering), busy and room-full refusals, mute, leave and decline |
| `callroom-end-release.test.mjs` | a call's END on every path (no tablet, timeout, decline, hang-up while ringing and while live, a camera that arrives late or is refused): the top banner is cleared once the room is idle (29.12.2026), the screens are down, every camera and microphone track is stopped and every peer link closed |
| `sound-release.test.mjs` | the shared audio context of `ui/sound.js` (fake Web Audio): suspended once nothing sounds (a call's end, the siren's own end, the parent's stop); a call ring, the siren or the gift jingle still due is never cut; a sound started while the release is pending resumes the context; the app's resume does not wake a released one |
| `remote-screen.test.mjs` | the screen rule's pure function `screenPlan`: the silent verbs and a call's `cancel` run with the screen off (N3); a ring, a mute and junk wait for the screen |
| `remote-owner.test.mjs` | the family key's owner binding (REMOTE_CONTROL.md §4.1): the binding, the verdicts, the push plans, minting, switching off and a legacy key, driven against the in-memory database at the family's OWN address, which the test writes itself — so the file also passes in a checkout without the build's keys file |
| `peeklogic.test.mjs` | the overt peek's pure rules (`peeklogic.js`): the session's shape, the refusal order (`judgePeek`), the banner's time, a clip's name and ownership (its tag AND its name), the retention plan (old clips of ours only, bounded, and it fails toward keeping), the Drive queries and the folder choice, the playback type read from the bytes, and the one list of end reasons; and the feedback's pure rules (the mark's shape, the wait's numbers and verdict, the stored waits, and the outcome notes' stored list and its constants) |
| `peekwait.test.mjs` | the parent's wait for a peek's clip (`peekwait.js`) against a fake clock and mailbox: ready, failed and expired (at exactly fifteen minutes of live time, and only after a read that found no mark), an unusable read never expiring a wait, `noise` counting as a read, a step longer than ten seconds counting as ten, a backwards clock adding nothing, the stored list (a restart, junk, the cap of five, the save cadence, a wait begun before the stored list is read), and the live box's line |
| `peekbubble.test.mjs` | the outcome note (`ui/peekbubble.js`) on a fake DOM and a fake store (`createPeekBubble`): one sticky element, the newest three outcomes, a tap clears it and stores the empty list, an outcome the note does not name makes nothing and writes nothing, the stored outcomes come back at a start (oldest first, merged before the outcomes that came before the read), nothing is written before the stored list is read, a failed read writes nothing, junk reads as no note, a refused write costs no screen content, the writes land in order, and the stored list is read once |
| `peek-feedback-wiring.test.mjs` | the feedback's wiring, pinned at source level: the tablet's mark written only from `markClip`, unlisted, `ready` only after the upload; the acceptance announced after the ack and before a stop; the engine's one journal call; the app's one wait and its resume; the panel's entry and outcome lines; the new modules naming no capture API; the rules admitting the mark's name; the global `.hidden` rule the note depends on |
| `remote-wiring.test.mjs` | the DOM/app wiring node cannot run, pinned at source level (35 guards): the website lock (the tablet's refusals in their order and the whole-site grain, the tile and approval redirects, the owed landing, the phone's picker by id with no address field, the version gate), the handlers, the gates, the foreground rule, the release-on-device promise, the cards (fullscreen left, the website viewer closed and returned, the siren's level put back exactly once — also when the app is closed from the phone mid-siren, and at the next launch when it died under one; **every** card pauses the video, the count to the next video and the play nudge wait under one, a video that ended is not held, nothing plays under the siren, a written message ends the voice of the one before it), the three cards' ONE stacking order and what the TV remote, BACK and the focus do with it, the lock (drawn over nothing, re-asserted after a launch, stamped as a rest where it is written), the parent tab's texts, the recorded message from end to end (the tablet only PLAYS a file the family's own Drive vouches for; ONE Drive door, never a consent screen on a child's tablet, only the phone uploads or deletes; the picker opened by a person's press, the send refused BEFORE anything is uploaded, the sweep only after the upload arrived, a download given up with its card), the tab's two fields for the family's ONE database address (one `saveUrl`, one answer on screen; the advanced forms read again once per visit and the address form with every engine the host builds — never over text being typed, and a field that was only tapped is not one; answers gone with the tab, with a section that left the screen and with the address they were given for) — **and that nothing under `www/js` but `peek.js` can capture a camera, a microphone, a location or the screen**: the page's single `capture` input (the door to the phone's own camera app) is pinned whole, and so is the list of the page's four file pickers |
| `page-lock.test.mjs` | the page lock (v1.3.0): a `page` grain is read, any other grain is refused, and a whole-site want is unchanged; a whole-site plan carries no grain key; `PAGE_LOCK_FROM` (unknown and junk versions refused); the `no-page` answer is in the catalog and never reported as done; the platform's read of the viewer's page (`siteViewerCurrentUrl`: "" with no viewer, a failing bridge, or a URL that is not text); the native `currentUrl` (answers the page only while the viewer is visible; both java copies byte-identical) |
| `remote-native.test.mjs`, `platform.test.mjs` | the native half as text (both java copies) and the `platform.js` wrappers |

**The v1.3.2 review fixes** (E1–E7, A1, A2, A5, C1, N3–N7 and the native pair): 19 planted regressions, each red on the test that guards it, against a baseline of the 13 test files they use, which was green. Two were GREEN on the first pass and turned their tests into real guards: the awaited join accept (C1), whose test counted rings that the earlier 1:1 call had already counted, so it proved nothing (it now waits for the join's own ring from the joiner); and the `diagnoseLine` denied branch (E2), which had no assertion (it has one now). Every file was restored and hash-checked. The script that planted them is not committed.

**The call-effects switch (v1.3.2)**: 49 planted regressions, each red on the test it targets — in the app (the boot read, the request's handler and its order, the look refusal, release-all, the room's push at boot), the room, the call panel's tray, the phone's card, the catalog and the rules, the two-engine loop and the pure rules. Every file was restored and hash-checked after each one. The script that planted them is not committed.

**The line the call screen shows while OFF (v1.3.2, added after the switch was complete)**: 12 planted regressions, each red on the test it targets — the pure rule (`call-effects.test.mjs`: the words, the totality, the agreement with the look), the panel's own rule and its markup (`call-effects-wiring.test.mjs`), and the ids of the call's markup (`callgroup-wiring.test.mjs`). The baseline was the three files, green. The mutant that makes the panel ignore the snapshot (L4) is caught by the "HIDES" test, which pins the call to `effectsOffLine(s.effects)`; the "says WHY" test does not look at that argument. Every file was restored and hash-checked after each one. The script that planted them is not committed.

**The call-quality policy (v1.3.2)**: 61 planted regressions in `callquality.js`, each run against both of its test files. 57 went red: the original file killed 36, and the boundary file killed the 21 the original let through. The other four are EQUIVALENT (no test can tell them from the original), so they are not pinned: dropping `!cpu` or `!bw` from the good rule (a CPU or bandwidth sample is already bad before the good rule runs), and dropping the `null` clauses of the round-trip and loss tests (in JavaScript `null <= 250` and `null <= 2` are true). Every file was restored and hash-checked after each one. The script that planted them is not committed.

**The planting sweeps of the v1.3.2 review, final numbers.** The review spec plants 24 mutants of the call and the switch: 24 red. Its first run had one green, R-B7c, the gate of the roster dial in `app.js`, which no test named; `test/call-app-wiring.test.mjs` now pins it. The call-ring and wake spec plants 36: 36 red. Its first run left 13 green for two reasons. Ten mutants of `judgeRing` and one of `wakeScreen` were green in the spec's test list and red only in a file that list did not name (`test/calllogic.test.mjs`, `test/remote-wiring.test.mjs`); the list was corrected, and the same mutants are now red there. Two were real gaps: the last note of a ring that starts exactly at the ring's end (`test/call-ring-rules.test.mjs` now checks every whole length up to two seconds), and a parent's call that waited for the relay's answer (`test/remotehost-wake.test.mjs` now holds the relay's answer and requires the ring to be written at once, with an 8-second bound, not a tick). The self-check spec plants 13: 13 red. Its first run had S7 green, a real gap (`test/selfcheck-wiring.test.mjs` now pins both share toasts by their words), and S3 not applied: its new text contained its old text, so the runner refused it, and S3 was planted again as a different mutation of the same device row. The scripts that planted them are not committed.

**The sentence for an OFF that no parent chose (v1.3.2)**: 16 planted regressions, each red on the test it targets, against a baseline of the call-effects test files, which was green (U1–U13 on the boot read and the line, F1–F3 on the refusal). The boot's flag (U1, U12), the request's clearing (U2), the release-all and what it tells the phone (U3, U4, U13), the tablet's own list (U5), the panel's rule (U6), the room's snapshot (U7) and its setter (U8), the pure rule (U9, U10) and the boot rule's totality (U11). The refusal of a look under the unread OFF: the look command's choice (F1), the helper `fxOffRefusalCode` (F2), and the sentence the phone shows for `fx-unread` (F3). The room's snapshot is pinned object by object, because the first version of its guard matched the idle snapshot's text and would have let the call's own snapshot lose the flag without a red test. Every file was restored and hash-checked after each one. The script that planted them is not committed.

**The second review of the call ring (28.12.2026: B1–B10, A2, B2)**: 10 planted regressions, each red on the test that owns it, against a baseline that was green (291 tests in the seven files they use). The in-flight key ignoring the kind (A2: 2 tests red); a child's ring woken (B2: 1 test); the native gate of a parent's call removed (B2: `call-ring` and `remote-native`); the lock sources read for the active profile only (B1); the ticker not resending the native switch (B10), a failed boot read taken as ON (B3) and the native switch pushed unchained (B10), all three on the calls-switch test; a lock source read as one window instead of a list (B1); an offline send no longer saying it waits (B5: 2 tests); and a child's wake labelled as a call in `wakeFirst` (B2: 3 tests). Every file was restored and hash-checked after each one. The script that planted them is not committed.

**The screen word in the status (v1.3.2, review B6, the fix of 28.12.2026)**: 3 planted regressions, each red on the test it targets — the tablet's publish (`remote.js`: the two-engine test "after 15 s with the screen dark"), the reader (`remotelogic.js`: the status test in `call-effects.test.mjs`, and the same engine test), and the phone's line (`remote.js`'s `screenWait`: `call-effects-wiring.test.mjs`, which pins it, and the engine test). The baseline was green: 1995 of 1995. The script that planted them is not committed.

**Every guard was proven red on a planted regression** — 2010 plants on the JS side:
681 for the wiring guards, 189 for the rest, and eight MUTATION SWEEPS — 74 mutants of the
security rules themselves (each freshness, replay, binding and cipher rule removed or
loosened in turn), 29 of the transport, the rules file and the emulator, and — after the
independent review — 220 of the ENGINE (every statement the review's fixes added or
moved), 149 of the fixes outside it (the settings store, the parent gate, the Drive
document, the key-shape rules) and 129 of the tablet-side handlers and their pure helpers;
then, for the recorded message, 315 of its pure rules (`medialogic.js`), 164 of its Drive
door (`drivemedia.js`) and 60 of what it added to `remotelogic.js`; plus 750 on the
native side (650 for the java, the manifest and the bridge as text, 100 for the
`platform.js` wrappers). The sweeps earned their keep. In the first two **the
product code was right in all 18 mutants that first survived, and the TESTS were not** — a
desired state a sibling tablet could have opened, noise that would have been answered with
a receipt, a command judged before the clock was measured: each would have stayed green on
the day it broke. The engine sweep was worse news and better value: **74 of its first 205
mutants survived** — whole rules the review had just added (the clock gate on a receipt,
the owed-receipt store, the flood recovery) could be deleted with every test green. Each
survivor became a test that fails on it, or a line that was deleted because nothing could
tell it was there. The sweep outside the engine left 10 of 148 standing: eight rules a test
only walked past (a flooded answer's connection never let go; a stream that had only
breathed counted as open; a node literally named `$dev` admitted by the emulator) and two
EQUIVALENT mutants — a check repeated one call above the check that already refuses, a
guard on a value that is only ever copied to nothing — which were deleted.

The recorded message was swept the same way, module by module, and the pattern held:
**55 of the first 322 mutants of its pure rules survived, and 26 of the 168 of its Drive
door.** Most were rules a test only walked past — a download that would have taken a
`403`'s body for the recording when it happened to be the right length, the sweep's
question going on the wire unencoded, a timer that was never cleared, an upload answering
without the stamp the sweep measures from. Each became a test. The others were
conditions nothing could tell were there (a refusal for "no kind" beside the refusal for
"no type", when the two readers refuse together), and those were **deleted, not
pinned**: an equivalent mutant is a line of code that does nothing. Of the 60 mutants of
what the feature added to `remotelogic.js` nine survived, and two of those were neither a
weak test nor dead code but **a number nobody could ever observe**: the `media`
command's same-press window (5 s) could never join two sends — every send uploads a NEW
file, so no two carry the same value — while the parent's list of windows promised one.
It is 0 now, and a test says why. ⚠️ And one mutant was red for the wrong reason: it
**did not parse**. A mutant that is a syntax error fails every test and proves nothing
about the rule it was meant to break — so every mutated JavaScript source of every suite
is now parsed before it counts (1,989 of them). That pass found three more, among the
oldest wiring plants — an `await` in a function that is not `async`, a second top-level
declaration of one name; a source-level guard reads text and never noticed — and each
was rewritten as a mutant that parses and stops on the same guard. None is a syntax
error now. (The native plants mutate the java and the manifest as TEXT, for guards that
read text; nothing compiles them.)

**A third review, once the feature was complete, added 20 tests and 134 plants** — and
its first finding was a hole in a rule the suite already "covered". A status or a card
only moves forward, and every test of that rule put the old envelope back over the NEW
one. Junk first, a delete first, the tab closed first, the app in the background first —
and the same replay was news, because each of them emptied what the rule compared
against. **A rule is tested when its test comes at it through every door that empties
what the rule remembers**, not through the one door the rule was written with in mind.
The same review found the one module nothing had ever RUN: `remotehost.js`, the family
key's only writer, was pinned as text by the wiring guards and simply absent from
`node --test --experimental-test-coverage` — which lists the files the suite LOADED, so
a file missing from it has no executed test at all. Read that report for what is absent,
not only for low percentages. Its plants deleted two equivalent conditions, and one
survivor taught the third lesson: the reset's own engine refresh could be removed with
the suite green, because its test WAITED for the new mailbox — and a settings write
brings the engine there by itself 50 ms later. **A test that waits for an outcome cannot
tell which of two layers produced it**; that one now looks at the moment the call
answers.

⚠️ **"Equivalent" is a claim about the caller's world — measure that world before deleting
the line.** A third surviving mutant was the trim in `writeRemoteDbUrl`, and it was
deleted as equivalent: both callers are `type=url` inputs, `normalizeDbUrl` trims again,
and the HTML standard says such an input strips its value. It does — a value set by
SCRIPT. What a person TYPED keeps its spaces (probed in Chromium: `execCommand
('insertText')` into the field, read back before and after blur), so a field cleared
down to one stray space would have been answered "not a usable address" instead of
going back to the build's own database. No test could have said so: the only test that
shows it clears the family's address, and the host then runs on the BUILD's database —
a real one, named in a gitignored file no test may depend on. When a line is unkillable
because its test would leave the sandbox, the answer is neither "delete it" nor "leave
it unpinned": move the decision into a pure rule (`rtdb.typedDbUrl`) that node can ask
directly, and pin by source that the host only obeys it.

⚠️ **Run a new test side by side with itself before trusting it.** Two of that review's
tests were flaky: each asserted AT ONCE something the cipher finishes a moment later —
WebCrypto works off the main thread, so "the snapshot arrived" is not yet "its cards are
open", and "the phone wrote the lease" is not yet "the tablet read it". One failed once
in six runs. The other was green in forty runs alone and red once in 72 with twelve
copies running together (`for i in 1..12; node --test test/x.test.mjs &`) — and once in
five runs of the whole `npm test`. Both now WAIT for the thing they assert (120 parallel
runs of the two files and twelve parallel runs of the whole suite: green). A positive
assertion that follows an `until(...)` on a different fact is the shape to look for. And
the same last pass found that a FIX had quietly broken four older plants — an `else`
added after a statement turned every plant that inserted a line there into a syntax
error, still red on the right guard because a guard reads text — which is why the parse
pass over every suite (2,123 mutated sources now) is run again after the last change,
not only when plants are written.

A last audit asked the opposite question of the wiring guards: not "is every plant caught"
but **"has every assertion ever been the one that failed?"** 41 had not. 40 plants now stop
on exactly those lines, and one lookup that could not fail (the match above it pinned the
same text) stopped pretending to be a guard. The guards written after that audit (the
recorded message, the cards) were planted the strict way from the start — every plant
names the assertion it must stop on — and the audit was run again over all of them. It
found one more: a guard that stood BELOW an anchored match of the same function's whole
body (the siren's pause is never marked as the child's own) could not be the assertion
that fails — the match above it refused first. It moved above the match, the order the
hold function's two guards already had, and no assertion is left that has never been
the one that failed. When you add a rule to this feature, mutate
the rule before you trust its test — and when a mutant survives, first ask whether the rule
is real.

⚠️ **What this suite still cannot see**, on top of section 2: the REAL Firebase endpoint
(the emulator is our reading of the documentation — the in-app self-check is what proves a
real project), the WebView's own streaming `fetch`, the REAL Drive as that `fetch` meets
it (cross-origin from `https://localhost`: the upload session's `Location`, the redirect
behind `alt=media` — the in-memory Drive is our reading of Google's documentation), what a
device can decode and whether it may start a sound by itself, and everything native
(volume, brightness, speech, screen pinning, the phone's camera app). Those are the
device checklist's.

---

## 2. What the suite CANNOT see

Everything below is invisible to `npm test`. All four bugs listed here were green.

| Blind spot | Real bug it hid |
|---|---|
| **Module wiring at runtime** | `syncLibrary` joined a forced run when the running one was also forced. Its own comment said the opposite. Adding a channel imported nothing and the approval dialog never appeared. |
| **Migration / upgrade paths** | The PIN migration never ran: `getSetting(scope, name, undefined)` triggers the `fallback = null` default, so "never written" read as "already migrated". **Every pin test called `setPin()` first, so none took the lift branch.** A real install would have lost its parent gate. |
| **Real stored data** | The autoplay chain would have opened WRAPPED GIFTS — gift state lives per child *on the video*, so wrapped tiles exist inside channel folders, not only in 🎁. |
| **Cross-function state** | Selection preservation done by parameter looked right; `refreshAfterAdd` rebuilt the list a beat later and cleared the ticks straight back. |
| **A swallowed throw in app.js** | v1.0.58: the empty-folder sweep spread `{items,total}` as an array. The throw escaped the promise's `.catch` into the caller's `.catch(() => {})`, so the whole sweep silently did NOTHING — suite green, because no node test executes `app.js`. |
| **A comment asserting a precondition nobody checks** | v1.0.58: the folder-picture editor's `else` branch said "an emoji was chosen" and nothing verified it, so opening 🖼️ and tapping save ERASED the picture. |
| **A name re-derived instead of read** | v1.0.58: the cache sweep re-derived a file name from `media`, which v1.0.56 corrects at playback — so a live cached file stopped matching its record and was deleted as an orphan. |

**The pattern:** tests set up the NEW state and skip the branch that converts the OLD one.

**And the v1.0.58 pattern, which is different: VERIFY THE NEGATIVE TOO.** Three of the four
defects above showed up as a feature doing *nothing* rather than doing something wrong. When
you check a fix in the browser, check the CONTROL as well — the empty-folder sweep looked
correct because the folder that had to survive survived, and the folder that had to be
deleted was still there.
When you add a feature that changes where something is stored, the migration branch is the
one with no coverage.

---

## 3. Browser verification (`npm run serve`)

The dev server is at `http://localhost:5173` (fixed port, no-store, `/__proxy` for CORS).

```bash
npm run serve
```

**Before you touch anything, check the blast radius.** The browser profile is a real
IndexedDB with real data:

```js
// in the console — is this sandbox connected to a real Drive / sheet?
(await (await import('/js/db.js')).getMeta('drive'))   // null ⇒ no backup, safe
```

If Drive or a sheet is connected, writes leave the machine. Prefer a **throwaway profile**
for anything destructive, and purge it afterwards.

- Escape stands in for the hardware back button.
- **Fullscreen is DENIED in embedded panes** — not an app bug.
- Modules are live: `await import('/js/plan.js')` gives you the same instance the app uses,
  so you can call pure helpers against real data.
- Leave the sandbox as you found it. Record the counts before you start.

### Remote control in the browser (v1.2.0) — two origins are two devices

`npm run serve` also mounts the database emulator at `/__rtdb` (in memory — a restart forgets
everything — and it enforces the shipped rules). A "device" is one origin's storage, so a
phone and a tablet are two ports:

```bash
npm run serve                 # window A → http://localhost:5173  (and it hosts the emulator)
PORT=5174 npm run serve       # window B → http://localhost:5174
```

1. In BOTH: parent screen → שליטה מרחוק → paste `http://localhost:5173/__rtdb` (the SAME
   emulator — B's own `/__rtdb` is a different database) → "שמירת הכתובת". Plain `http` is
   accepted for loopback only.
2. The family key normally travels in the Drive backup. With no Drive, pair the two by hand
   — **dev only, with a throwaway key**:
   ```js
   (await import('/js/remotecrypto.js')).newFamilyKey()        // once, in A — copy the result
   // then in BOTH windows:
   const s = await import('/js/settings.js'); await s.putSetting(s.ACCOUNT, 'remoteKey', '<the key>')
   ```
   The engine re-reads the key when the setting is written. (The switch-on / adopt /
   reset-pairing flows themselves need a Drive — a real one, or one stubbed at `fetch`.)
3. Mark A "זה מכשיר של הורה", keep its remote tab open, and drive B from it.

- **A hidden tab IS a backgrounded app** — the engine closes its stream on
  `visibilitychange` — so the "tablet" must stay visible: two windows side by side, never two
  tabs of one window.
- `KidsNative` does not exist in a browser: volume, brightness and speech answer `native`
  ("לא בוצע — …") unless the bridge is stubbed. `exit` reloads the page.
- What the browser run of v1.2.0 covered, end to end through the real tab: naming and the
  parent switch, forget, reset pairing, off/on, every command, the countdown lock and its
  release on the device with the code, app/folder containment, the play picker, the volume
  ceiling / ring / message / dimming against a stubbed bridge, the local release, the
  self-check (12 rows), the activity log, and the same-press window.
- **The recorded message in the browser** needs two things a browser does not have: a
  Drive and a token. The run used a throwaway in-memory stand-in for Drive on a third
  port — ONE "account" for both windows (the backup file, one-request and session
  uploads, `alt=media`, removal, and switches for each failure and delay) — with each
  page's `fetch` pointed at it in place of `https://www.googleapis.com`, a stubbed bridge
  that hands out a token (or none, or never answers), and a synthetic clip and voice
  note made in the TEST PAGE (never a real camera or microphone, and never under
  `www/js` — the suite fails on a capture API there). The stand-in is not kept in the
  repo; `drivemedia.test.mjs` carries its own for node. What that run covered, through
  the real tab and the real cards: choose → upload → card → ▶ → "🔁 שוב", and "play at
  once"; a voice note; a clip degraded to sound only; the camera button reaching the
  `capture` input; every card pausing the video and the last one releasing it; the siren
  over a playing video and the backstop for one started under it; the count to the next
  video standing still under a card, and a video that ended not being "carried on" by a
  card's dismissal; the three cards stacked (BACK three times, ▶ inert under the siren);
  one sound, both ways; a file chosen during an upload staying chosen; a second
  recording replacing the first; the sweep removing a 30-hour-old recording after the
  next upload and leaving the backup; an upload over 5 MB through a session and through
  the one-request fallback; a full Drive, a `500` and a rate-limit `403` each under its
  own sentence, then a retry that succeeds; a tablet that is not connected (nothing is
  uploaded); no Drive sign-in on the tablet or on the phone (asked non-interactively
  only) and a sign-in that never answers; a slow Drive (the question cut at 3.5 s, a slow
  download answered "the message is on its way" and then ▶, a card closed mid-download
  building no player); a TV remote under a card. After the last changes to the text
  (two comments, one guard moved, one invariant added) the first of these was run once
  more, on a frozen copy of the final code: a voice note from the phone's tab → upload
  → the sweep (one old recording removed, the three files that are not recordings
  left alone) → "נשלח ✓" → "בוצע ✓✓" → the card on the tablet → ▶ → "🔁 שוב" → closed,
  with no error in either console.
- **After the third review** the two-origin rig was run on the final code for what that
  review changed: a siren, then "close the app" from the phone while it sounded → the
  level was put back (60) and the record struck off BEFORE the exit, and the phone read
  "בוצע ✓✓"; the app launched over a leftover record with the stream at 100 → put back
  to 20 and the record gone (a stream already lower, junk in the record, no record:
  nothing moved); a spoken message followed by a written one → the voice was stopped; a
  card closed while its recording was held half-way → the request was aborted within a
  millisecond, and the next recording played; a level sent from the phone, the tab left
  and entered again → the status followed, the watch ended and resumed. (The launch
  needs the native stub BEFORE the app boots, which a page script cannot arrange for
  its own page: the app was booted in a same-origin frame whose window carried the stub.)
  And one probe of the BROWSER rather than the app, on a bare page: a `type=url` input
  hands back the spaces a person typed (only a value set by script is stripped) — which
  is why "a blank address field" is decided by `rtdb.typedDbUrl` and not by the field.
  Then the tab's two address fields, on the final code, typed into the way a person
  types (`execCommand('insertText')`, never `.value =`): the advanced field cleared down
  to ONE SPACE → accepted as "remove the address": the setting empty, the engine
  `unconfigured`, and — the frozen copy ships no database — the tab back at its setup
  box under "לא הוגדרה כתובת למסד הנתונים"; the setup field
  holding "not an address" → refused with its own sentence, nothing stored; the
  emulator's address with spaces around it and a trailing slash → stored as the address
  it is, "מחובר ✓".
  ⚠️ **That run found a defect no reading had**: after the address was cleared in the
  advanced field and a new one saved in the setup box, "הכתובת נמחקה" was still on
  screen beside "הכתובת נשמרה", and the advanced field still said "none defined" — each
  of the tab's two address fields answered on its own line and knew nothing of the
  other. Fixed (`saveUrl`, `reloadForms`) and driven again with real focus moves (a tap
  puts the focus on the button; a script's `.click()` does not, and the form's reload
  skips a field that still has it): clear in the advanced field → save in the setup box
  → ONE answer, the advanced field and its hint showing the stored address; the other
  direction → the notice line empty; and across a visit — an answer on each advanced
  line, the tab left, the stored address and one window changed through the host's own
  writers (what a backup pull does), the tab entered again → both lines empty, both
  open forms showing the new values. **Drive a form the way a person does, in the order
  a person might, before calling a tab verified**: every flow here had been run — from
  one field at a time.
  ⚠️ **And the fix was then driven like a feature** — the tab left OPEN while the
  stored address changed under it through the host's own writers (what a backup pull
  does, with no button pressed), on the frozen copy and then, **for the first time, on
  a copy that ships a database** (a scratch `keys.local.js` naming the emulator; every
  earlier pass ran on a copy that ships none, where a removed address hides the whole
  section). Four more defects came out, each fixed and driven again with real focus
  moves:
  - the open address form followed an address another device stored in ~120 ms
    (before: it went on showing, and offering to save, the old one until the next
    visit); a field being TYPED in kept its text while the hint beside it followed; a
    typed, unsaved edit in an unfocused field survived three seconds of repaints
    (nothing reads the form on a timer); and a field that was only TAPPED followed
    (before: it kept the old address — focus alone had been taken for an edit);
  - the address removed in the advanced field → the section leaves the screen, and
    when the address arrives again from another device it comes back with BOTH answer
    lines empty (before: "נשמר ✓" and "הכתובת נמחקה" were waiting there);
  - on the copy with a built-in database: the field empty under "ריק = מסד הנתונים
    שמגיע עם האפליקציה"; a removal with the fake Drive DOWN → "הכתובת נמחקה במכשיר
    הזה. כדי ששאר המכשירים יחזרו גם הם למסד הנתונים שמגיע עם האפליקציה צריך גיבוי
    פעיל ל-Google Drive" (before: a plain success, while a save in the same state
    warned); with it UP → "הכתובת נמחקה — חוזרים למסד הנתונים שמגיע עם האפליקציה";
    then an own address arriving from another device → field and hint follow and the
    removal's answer is GONE (before: it stayed beside the new address);
  - and the line that makes that last one safe, proven the way a guard is: with
    `urlEngine = remoteNow()` taken out of `saveUrl` in the served copy, the answer
    to a removal and to a save each appeared and was gone ~100 ms later; with it, the
    same answers stood through four seconds of repaints (and the setup box's answer
    through three).
  **A fix is driven in every state the screen can be in, not only in the one that
  showed the defect** — two of these four cannot be seen on the copy every earlier
  pass had used.

---

## 4. Device checklist (`npm run apk` → the `.dev` app)

**Never install a debug build over the release app.** These cannot be verified any other way.

### Android intents and native APIs
- [ ] **Share a video from the YouTube app** → PIN → confirm → it appears, **and a toast at
      the bottom says what happened** (added / waiting for approval / why it failed). Since
      v1.0.26 no share route is silent: if nothing is added, the toast names the reason.
- [ ] Share a link that was **deleted before** → the toast must say so, not stay silent.
- [ ] Share a **playlist** from the YouTube app (v1.0.26).
- [ ] With TWO+ profiles, every share must **ask which profile first**.
- [ ] **Share a CHANNEL** → loading screen → the three-way dialog (`אישור הכל` / `אישור ידני` /
      `אחר כך`) with a real count. *(v1.0.25 rewrote this path; it does not exist in a browser.)*
- [ ] Share with **no profile active** (cold start) → lands on the profile picker, and the
      profile you tap is the destination — it must not ask twice.
- [ ] **Exit lock**: turn it on for one child → the OS pinning confirmation appears, HOME is
      contained, the exit button is hidden, exiting asks for the PIN.
- [ ] **Per-profile lock** (v1.0.25): with a locked child active, tapping the profile chip
      asks for the PIN. Switch to an UNLOCKED sibling → the device unpins and the exit button
      returns. Switch back → it re-pins. *(Both directions; the second one is the escape.)*
- [ ] **Silent keypad** (v1.0.55): on the PIN screen, tap and press-and-HOLD a digit — the
      key must not change color, scale, or ripple; only the dots fill. *(The suite pins the
      CSS rule's absence; only a finger on glass proves no OS-level highlight sneaks in.)*
- [ ] **TV: type the code with the remote's digit buttons** (v1.0.55) — digits fill the dots
      with NOTHING highlighted on screen; the on-screen pad must STAY walkable with the
      D-pad (many remotes have no digit buttons — that path is the only one they have).
- [ ] **Full-tablet break lock** (v1.0.55): turn on "בזמן ההפסקה לנעול את כל הטאבלט" with a
      short break → when the break screen shows, the OS pinning engages (toast); HOME and
      recents are contained; 🚪 asks for the parent code and exits with the break STILL
      RUNNING (reopening the app lands back on the lock); פתיחה להורים cancels the break
      and unpins.
- [ ] The same break with the toggle OFF → 🚪 exits freely, no code (today's behaviour).
- [ ] Let the break **expire on its own** while pinned → the tablet unpins by itself; on a
      device with the system "ask PIN before unpinning" option the DEVICE's own lock screen
      appears — confirm the settings hint matches what the device actually does.
- [ ] **Gesture-unpin during the break** (hold back+recents) → within ~5 seconds the app
      re-pins (the tick re-assert; no resume event fires for this gesture). **Repeat with
      the 🚪 code screen left open on top of the lock** — the re-assert must keep running
      there too (the v1.0.55 review's escape: gesture under the code screen, then HOME).
- [ ] Break lock + KIOSK both on → the break screen shows NO exit button at all, and when
      the break ends the session stays pinned (the kiosk owns the pin).
- [ ] **Toggle the tablet-lock OFF on a second device DURING a pinned break** → the break
      screen keeps its pin until the break ends (containment errs strict), and at break
      end the pin is still RELEASED (ownership, not a setting re-read — the v1.0.55
      review's stranded-pin case).
- [ ] **Zero the scheduled lock on a second device DURING a pinned break** → the tablet
      leaves the break screen within ~5s, unpins, and does NOT re-lock when the feature
      is later re-enabled (the stale-`until` case).
- [ ] **Parent-code recovery, device path** (v1.0.26) — NEVER RUN ON HARDWARE. On a device
      WITH a lock screen: "שכחתי את הקוד" must raise the system prompt; success goes straight
      to choosing a new code; cancelling must still offer the 24-hour wait.
- [ ] The same on a device with **no lock screen** → no prompt at all, straight to the wait.
- [ ] ⚠️ **With the exit lock ON (screen pinning)** — the open question. If the keyguard
      cannot appear under lock-task, the wait is the only route there and the UI must still
      reach it rather than dead-ending.
- [ ] Real fullscreen on tap, and 🏠 only after leaving fullscreen.
- [ ] **Landscape scroll after leaving fullscreen** (v1.0.52): hold the tablet SIDEWAYS,
      play a video, exit fullscreen, then swipe up ON THE VIDEO ITSELF — the page must
      scroll down to the grid and the pager (the shield is `touch-action: pan-y` now).
      The swipe must NOT pause the video; a clean tap still toggles pause and a double
      tap still seeks. Try immediately after the exit too (the first ~700ms used to be
      snapped back to the top by the v1.0.51 pin — a finger now disarms it).
- [ ] **Fullscreen forces landscape** (v1.0.54): on a PHONE with auto-rotate OFF, tap a
      video → the screen rotates to landscape by itself, and flipping the phone 180°
      follows (SENSOR_LANDSCAPE); exit fullscreen → back to portrait. Let a video PLAY
      TO ITS END → the app returns to the folder in PORTRAIT — never stuck sideways
      (the restore-before-guard invariant). Same behavior on the tablet; on TV nothing
      changes. *(An activity-level request the browser cannot exercise at all.)*
- [ ] **Fullscreen now-playing overlay** (v1.0.53): enter fullscreen, tap the screen —
      the video's title (and for channel content the channel line, logo included when
      the family is subscribed) fades in at the TOP with the HUD and out with it.
      Taps / double-taps still work through it, and in the SMALL player it must never
      appear. *(Embedded browser panes deny fullscreen, so only a device can show it.)*
- [ ] Keep-awake during playback.
- [ ] **Physical power button mid-video** (v1.0.32): the soundtrack STOPS with the screen;
      screen back on → the video is waiting, PAUSED, at the same second — not gone, not
      restarted. Repeat with the exit lock ON: identical. *(The browser only simulates
      `visibilitychange`; the real button and lock-task interplay exist only on a device.)*
- [ ] **Picker exit button** (v1.0.32): with the kiosk armed for the last-used child,
      reach the profile picker (cold-start share is the honest route) → 🚪 must ask for
      the parent code before leaving. With the kiosk off: confirm → straight out.

### Cross-device (needs TWO devices on one Google account)
> Nothing here has ever been verified end to end. The merge logic and local storage are
> tested; **the full round trip is not.**
- [ ] Approve a video on device A → it appears on device B after a launch or a resume.
- [ ] Change the **parent PIN** on A → B opens with the new code.
- [ ] Toggle a per-child setting on A → B agrees.
- [ ] **Delete a profile on A → it stays deleted on B** (v1.0.25 tombstones), and does not
      reappear after several syncs.
- [ ] Add a channel on A → B gets it without duplicating its videos.

### Content sources
- [ ] Add a channel by **Hebrew @handle** (e.g. `@חלומותחסידיים`) — CORS blocks the keyless
      page scrape in a browser, so only a device proves this.
- [ ] **Add `@BARDAK613` from the tablet** (v1.0.32). The device's HTTP layer gets the
      MOBILE page (m.youtube.com), which has none of the desktop identity keys — v1.0.29–31
      all passed in a desktop browser and failed here. The channel must import its real
      videos (~97 long-form), not "הערוץ נוסף, אבל לא נמצאו בו סרטונים".
      **Any scrape-parsing fix must be probed against the mobile page variant.**
- [ ] Add a **playlist** link, `m.youtube.com` form (v1.0.26).
- [ ] Add a channel **and** a playlist of that same channel → one folder, no duplicates.
- [ ] **YouTube search on the device** (v1.0.33): a Hebrew query in the add tab returns
      results through the NATIVE CapacitorHttp POST (Dalvik UA — the live probes say the
      API is UA-safe, but the @BARDAK613 lesson makes device verification mandatory; a
      silently-dropped POST body would surface here as the network/parse message over
      working Wi-Fi). Suggestions appear in HEBREW (not ����), the chips filter, a video
      adds from the bubble ➕ and advances, a channel add reaches the three-way dialog,
      'עוד תוצאות' appends, and airplane mode shows the network message while the
      existing results stay.
- [ ] **Browsing inside a result** (v1.0.33): tap a CHANNEL result's picture/name → its
      Videos-tab list appears with a back header; add one video from inside (✓ נוסף);
      hardware back returns to the intact search results (never out of the screen);
      same for a PLAYLIST result; 'עוד תוצאות' inside a big channel appends pages, and
      on a small playlist the button simply disappears at the end (no error).

### Playback
- [ ] **Boot resume** (v1.0.95; play nudge v1.0.96; zombie service v1.0.97/98): enable
      "המשך ניגון בעת כניסה", stop a video mid-way, force-close the app, reopen → after the
      profile loads, THAT video resumes from ~3s before the stop point, **in the ordinary
      (windowed) player with real SOUND and no touch** — the cold start has no user
      activation, so fullscreen is expected to be refused (⛶ still enlarges). ⚠️ **REPEAT
      ~5 COLD OPENS PER ENGINE (a YouTube video AND a Drive song)**: the v1.0.95 failure
      was INTERMITTENT — a one-shot play losing a cold-boot race — so one good run proves
      nothing; every open must be PLAYING within ~2–3s (the nudge's first ticks). While it
      plays, pause by hand and wait ~8s → it must STAY paused (the nudge never overrides a
      person's pause). Let the last video END → the next launch lands on the home and plays
      nothing. With the flag OFF (the default): nothing changes.
      ⚠️ **THE MINIMIZE-KILL PATH (v1.0.97, the field repro)**: play a video → HOME → swipe
      the app away from recents → **the media notification must VANISH with it** (a stuck
      notification = the zombie service is back) → relaunch → the video opens AND PLAYS.
      ×3 — it was deterministic. Then the two controls that ride the same channel: the
      clean-exit path still resumes, and with bgPlay on, ⏭ on the notification pressed
      while the screen is OFF still changes track once the screen returns (the retained
      same-life delivery the freshness gate must NOT break).
      ⚠️ **THE PiP-X PATH (v1.0.98, the field repro — the zombie's third door)**: with the
      PiP setting on, play a song → HOME shrinks it into the floating window → tap the
      window's **X** → **the media notification must VANISH immediately** (stuck = the
      finishing-destroy stop regressed) → relaunch → the video opens AND PLAYS. ×3.
      Then the bgPlay regression the `isFinishing()` gate protects: PiP OFF, bgPlay ON,
      play a song → HOME → **the music KEEPS PLAYING and the notification stays live**
      (HOME is a stop without a finish — if the music dies here, the gate is gone), and
      returning to the app finds it still playing.
- [ ] **Continuous play** (v1.0.25): enable it for one child, let a video end → the countdown
      overlay appears and the next video starts without leaving the player. ✋ returns to the
      folder. With it OFF, a video ending returns to the folder as before.
- [ ] **A TV remote during the count** (1.3.0 tree): let a video end with continuous play on,
      then press OK and the arrows while the countdown runs → the finished video does NOT restart
      or jump, and the next video still starts when the count reaches 0. BACK still leaves the
      video, and the next one does not open after it (in fullscreen the first BACK only leaves
      fullscreen). ✋ is a touch button: a tap on it still stops the chain. Check on the TV whether
      the remote can reach ✋ at all — from the player, up and down go only to the grid and the top
      bar (`ui/dpad.js`), so it may not.
- [ ] Continuous play must **stop** at the 🎁 folder and before a wrapped gift.
- [ ] **Resume playback** (v1.0.32): enable the setting, stop a video mid-way, force-close
      the app, reopen the video → it continues ~3s before the stop point, and the tile
      carries the red progress sliver. Let a video END → next opening starts at 0, no bar.
- [ ] **Channel logos offline** (v1.0.32): open the app once online, then again in airplane
      mode → the channel folders keep their pictures (served from the byte cache).
      *(CapacitorHttp's `responseType:'blob'` base64 answer is assumed from its docs — the
      first device run of the logo fetch is what proves it.)*
- [ ] TV: D-pad through the parent screens, OK toggles checkboxes.
- [ ] **Idle screen-off** (v1.0.34): set the profile to 1 minute, play a video, don't
      touch anything → after ~1 min the "עדיין צופים?" overlay shows (also in native
      fullscreen — it lives inside `#player-wrap`); ~45s later the video pauses, and the
      TABLET's own display timeout then turns the screen off. Answering (any tap or
      remote key) must ONLY dismiss the prompt — the video must not pause/seek from that
      key. With 0 the screen stays on through a whole long video. **Only a device proves
      the screen actually darkens** — the browser cannot.
- [ ] Idle screen-off on TV: same flow with the remote untouched; after the pause the
      TV's own screensaver/sleep takes over (the app cannot power a panel down).

### Picture-in-picture (v1.0.76 — the browser proved the JS with a stubbed bridge; these are
### the parts only a real device can answer, and the whole feature is device-only)
- [ ] **The window itself**: enable "מסך קטן" for one child, play a video (a file AND a
      YouTube one), press HOME → the video shrinks into a floating window instead of pausing,
      and keeps playing. Pressing HOME on a PAUSED video backgrounds normally (no window).
- [ ] **YouTube keeps playing in the window** — the one thing the excluded-from-bgPlay
      rationale said it could not do off-screen; here the activity is visible, so it must.
- [ ] **The three buttons**: ⏮/⏭ change track (grid order, no wrap at either end), ⏯ pauses
      and resumes, and the ⏯ icon matches the real state. A wrapped 🎁 in the grid is
      SKIPPED, not opened.
- [ ] **The X** dismisses the window → the video pauses in place and banks its spot (reopen
      the app, the same video is waiting where it stopped). With background playback ALSO on
      for an audio file, the X leaves the sound going (that is bgPlay's job, not PiP's).
- [ ] **The event order** (the one link no browser can prove): entering PiP must NOT pause
      the video — if it pauses the instant it shrinks, `pipChanged` is arriving after the
      onPause instead of before it.
- [ ] **Every lock refuses it**: with the kiosk exit-lock on, OR a folder/sites/site
      containment lock engaged, OR during a scheduled break, pressing HOME must NOT float a
      window — it backgrounds (or the lock holds) as before. This is the safety property.
- [ ] **Not on TV / old Android**: the "מסך קטן" row is hidden on a device that cannot PiP
      (pre-8) and on Android TV.

### In-app mini-player (v1.0.77 — PURE DOM, browser-verified end to end; this list is a
### device sanity pass, since the touch feel of dragging can only be judged on glass)
- [ ] **BACK floats it**: with "מסך קטן" on, play a video, press the app's BACK → the video
      shrinks to a small floating window and the app goes to the PREVIOUS screen (browsable),
      the video still playing. (From fullscreen, the first BACK exits fullscreen; the next
      floats — that is expected.)
- [ ] **Drag** the window anywhere; it must stay within the screen edges. **Tap** it (no
      drag) → it expands back to the video screen, still playing. **✕** closes and stops.
      **⏮/⏭** change track while STAYING floating; **⛶** expands.
- [ ] **Browse while floating**: open folders, search — the window keeps floating and playing
      over them. Tap a NEW video → it opens fullscreen/docked as usual.
- [ ] **The lock gate** (safety): with the kiosk exit-lock ON, or any folder/site/page lock,
      BACK must NOT float — it leaves the video as before. A scheduled break, a profile
      switch, and the parent PIN screen all close the floating window.
- [ ] **YouTube** floats and keeps playing too (the activity stays foreground, so the WebView
      is not throttled).
- [ ] **v1.1.1 — no leftover floating window on reopen**: float a video (BACK → mini), then
      press HOME and reopen the app → the mini must be GONE (the app comes back to the plain
      menu, nothing floating inside it). Repeat with the OS-PiP path: play → HOME (OS floating
      window) → tap its ✕ → reopen → no leftover window, no video stripped to a small frame.
      ⚠️ Counter-check that a LIVE watch is preserved: play a video (docked, on the watch
      screen) → HOME → reopen → it is still the paused video on the watch screen, NOT torn down.
- [ ] **v1.1.1 — HOME during a mini no longer opens an OS-PiP window**: float a video (BACK →
      mini), then press HOME → the app just backgrounds (the video pauses); it must NOT shrink
      into a separate OS floating window. (Pressing HOME while actually WATCHING still shrinks
      to OS PiP — that path is unchanged.)

### Search inside a folder (v1.0.58 — the browser proved the scoping; these need a device)
- [ ] **TV**: the 🔍 in the folder header is reachable with the D-pad, and typing works with
      the remote (the folder header now has four controls — check none is unreachable).
- [ ] On a phone in **portrait**, the folder header still fits: 🏠 · name · 🔍 · 🔒.
- [ ] Search inside a 700-song imported collection and tap a result **from another disc** →
      it plays, and the under-player grid pages THAT disc.

### Downloads, cache and folder pictures (v1.0.58 — the browser proved the logic against a
### simulated device; only a real tablet proves the filesystem)
- [ ] **A real download**: play a direct/Drive file whose streaming fails → it downloads,
      plays from the device, and plays again OFFLINE.
- [ ] **Delete that video** → the dialog offers "גם מזיכרון המכשיר"; choosing it frees the
      space (check Android's app-storage screen), and the file in **Google Drive is
      untouched**. Choosing "רק מהאפליקציה" leaves the file — and the daily sweep collects
      it within a day as an orphan.
- [ ] **Delete a video that was NEVER downloaded** → no dialog at all.
- [ ] **Delete a whole folder with several downloaded files** → ONE question, not one per
      video.
- [ ] **The manual cleaner** reports a real count and a real size, and the app-storage
      screen agrees.
- [ ] **The month-old sweep**: set the device clock forward a month (or wait), open the app →
      files not played in that window are gone, the ones being played are not. *(Only a
      device has a filesystem; the browser can only simulate one.)*
- [ ] **A folder emptied by deleting its last video** disappears from the parent's list on
      the next home entry — and a nested Drive ROOT folder does NOT, so new discs keep
      arriving.
- [ ] **🖼️ תמונה on an existing folder**: search by name, paste an https link, or pick an
      icon → the tile changes, and it still renders in airplane mode (the bytes are cached).

### Nested Drive folders (v1.0.58 — the browser proved the walk against the real folder;
### these need a device, a second account, or both)
- [ ] **The reported folder on a DEVICE**: paste a Drive folder of folders → one app folder
      per subfolder, named as in Drive, and the songs play. *(The browser proves the import;
      only a device proves the CapacitorHttp transport reads the same pages.)*
- [ ] **An unwidened / keyless build**: the same paste must still work through the public
      page. This is the door most families are on, and the one the "empty folder" bug hid.
- [ ] **A folder that is genuinely empty** still says "התיקיה ריקה", and an UNSHARED folder
      says to check the sharing — the two must never swap.
- [ ] **A subfolder shared differently from its parent** (open the parent, restrict one
      child) → the import must report "חלק מתת-התיקיות לא נקראו", keep the folders it could
      read, and delete nothing.
- [ ] **Add a song to a disc in Drive**, wait for the refresh (30 min) or reopen the home →
      it arrives in that folder. **Add a whole new disc folder** → a new tile appears.
- [ ] **Delete the ROOT folder in the app** → the discs stay and keep refreshing themselves.
- [ ] Watch the mobile-data cost of one refresh on a 33-folder tree: it must be ONE walk
      (~33 listings), not 33 walks.

### Swipe paging (v1.0.57 — the browser proved the decision and the wiring; these are the
### parts only a real finger on a real panel can answer)
- [ ] **A flick turns the page in all three grids**: home, a folder, and the grid under the
      player. RTL — a swipe to the RIGHT goes to the NEXT page (the ◀ arrow's direction),
      left goes back. The blue arrows still work and still disable at the ends.
- [ ] **A vertical scroll never turns a page** — with a real finger on a scrolling folder,
      including a scroll that drifts sideways. This is browser gesture ARBITRATION
      (`touch-action: pan-y`), which no synthetic pointer event can prove.
- [ ] **The flick that ends on a tile does not open that video**, and an ordinary tap still
      does. Try both fast and slow flicks — the ceiling is deliberately loose (2500ms), so
      an unhurried deliberate drag must still turn the page.
- [ ] **A swipe across the PLAYER changes nothing**: centre tap still pauses, double tap
      still seeks ±10s, and the under-player grid keeps its page.
- [ ] **In the bottom gesture inset**: a flick started at the very bottom of the screen
      belongs to Android (back / home). It must not leave the app in a state where the NEXT
      swipe is ignored — the v1.0.57 lost-end bug, whose fix is pinned but whose trigger is
      the OS.
### 🕒 נצפה לאחרונה (v1.0.57 — the browser proved the folder; these need a device or two)
- [ ] **The stamp survives a force-close**: watch a video past ~10 seconds, kill the app from
      the recents switcher, reopen → the video is in 🕒. *(The write is immediate, but only a
      real process kill proves nothing was buffered.)*
- [ ] **Two devices, one account**: watch different videos on the tablet and on the phone →
      each keeps its OWN 🕒 list, and neither pull empties the other's. Then change the
      NUMBER on one device → the other device's 🕒 resizes after its next pull, while its
      contents stay its own. *(This is the whole device-local/synced split in one check.)*
- [ ] **The number is per child**: set 🕒 to 3 for one profile and 0 for a sibling → the
      sibling's home has no 🕒 tile at all, and the first child's holds 3.
- [ ] **An incoming CALL mid-video** (with feature 3): the stamp must still land — the pause
      does not reset the playhead, so a video already past 10 seconds stays watched.
### Interrupted by a call (v1.0.57 — the browser proved the machinery with a stubbed
### bridge; only a real call proves these)
- [ ] **A real incoming call mid-video**: answer it → the video pauses; hang up → the video
      carries on by itself, from where it stopped, with no tap. Try it both ways round: with
      the call ANSWERED (the call app takes over and the video app backgrounds) and DECLINED
      from the heads-up notification (the app never backgrounds at all — that path is the
      poll, and it is the one a lifecycle-only implementation would miss).
- [ ] **A WhatsApp / Messenger call** does the same. This is the important one on a tablet
      with no SIM, and it is why the app reads the audio mode instead of telephony state.
- [ ] **The power button is NOT a call**: press it mid-video, wait, wake the tablet → the
      video is still PAUSED and waits for the child. Same for HOME and the app switcher.
      *(Auto-resuming any backgrounding is exactly what the user's "calls only" decision
      rules out.)*
- [ ] **A video the child paused THEMSELVES before a call** must still be paused after it.
- [ ] **A very long call** (over 15 minutes) → the video stays paused. By then it is a
      surprise noise, not a convenience.
- [ ] **A scheduled break that matured during the call** → the lock screen wins, and nothing
      plays behind it.
- [ ] **Older APK / no bridge**: nothing auto-resumes and nothing breaks — the pre-v1.0.57
      behaviour, which is what an 'unknown' audio mode must always fall back to.

### Drive files + audio (v1.0.56 — the browser proves the scene and the parsers, NOT these)
- [ ] **A Drive mp3 plays and looks like music**: share an mp3 in Drive as "anyone with the
      link", paste the link in הוספה → the tile carries its REAL name (from the file's
      metadata, not "view") and a 🎵 badge; opening it shows the music scene, not a black
      rectangle, and the HUD/seek/⛶ behave exactly as for a video.
- [ ] **A Drive mp4 still works** (the regression risk of the same path): name from the
      file, 🎬 badge, normal picture.
- [ ] **A NOT-shared Drive file is honest**: paste a link to a private file → the add
      succeeds but the message says to check the "anyone with the link" sharing. (Playback
      of that file will legitimately fail — the app cannot read a parent's private files;
      `drive.file` is the only OAuth scope and must stay that way.)
- [ ] **The download fallback caches with the right extension**: play a Drive mp3 where the
      stream fails (airplane mode mid-play, or a large file) → after "טוען את הסרטון…" it
      plays from `DATA/videos/*.mp3`, and plays again OFFLINE. *(An mp3 cached as `.mp4` is
      a decode gamble — Android guesses the MIME from the extension. Only a device shows it.)*
- [ ] **No black thumbnail is ever burned**: after playing an audio file, its tile keeps the
      placeholder + 🎵 — never a solid black picture. (This is permanent damage when wrong:
      persistThumb never retries a record that already has a thumb.)
- [ ] **A keyless build still names Drive files**: build without `keys.local.js` → the name
      still arrives (the public-page scrape), just slower.
- [ ] Audio behaves like video by design (v1.0.56 decision): the screen-off/background pause
      and the "עדיין צופים?" prompt apply to a song exactly as to a video.

### Folders across devices (v1.0.94 — the reported bug; device only)
- [ ] Update a device whose library has songs in folders that LOST their rows (the bare
      "תיקיה (15)" sections in הוספה): on the first home entry the folders are back on the
      child's home, named from their songs, 🎵 for music, and searchable by that name.
- [ ] Parent screen → מקורות → תיקיות: each rebuilt folder's line says it was rebuilt and that
      pasting the Drive link restores the real name and tree.
- [ ] Paste the Drive folder link again (one device): "התיקיה שוחזרה! N קבצים חזרו למקומם",
      the original names and the folder-inside-a-folder layout come back IN PLACE (the same
      folders, renamed and nested — nothing is deleted or swept), and on the OTHER device too,
      after its next pull.
- [ ] Mixed versions: with ONE device still on ≤1.0.93 holding the real folders, update the
      other and open it — the old device must keep its real folder names (no guessed name may
      reach it). Then update the old device: its real folders replace the guesses everywhere.
- [ ] Create a folder on device A → it appears on device B after B's next pull (it never did
      before v1.0.94). Rename it on B → the new name reaches A, and a pull on B right after the
      rename does NOT revert it.
- [ ] Delete a folder on A choosing "keep its videos": on B the folder disappears AND its videos
      show up in "סרטונים נוספים" (before v1.0.94 they vanished from B's screens).
- [ ] Give a folder a picture on A → B shows the picture (fetched once), not just the emoji.

### Links file (v1.0.38 — device only; the suite cannot see any of this)
- [ ] מקורות → **📤 ייצוא רשימת לינקים**: a real `.txt` lands in
      `Android/data/com.assaf.kidsplayer/files/exports/`, the message NAMES that path, and
      Android's share sheet opens on the FILE (not on 400 links pasted as message text).
      Cancelling the share must leave the file behind.
- [ ] Open the exported file: one link per line, `#` header carrying `# פרופיל: <name>`, a
      subscribed channel is ONE line (not its 500 videos), and no `&list=` / `?si=` anywhere.
- [ ] Send it to the OTHER tablet and **📥 ייבוא מקובץ**: the confirm names the target
      profile and the counts by kind; importing reproduces the library; a channel's videos
      land in ממתינים. Try the `לפרופיל חדש בשם …` button too — it must refuse a name that
      already exists on the account.
- [ ] **Android TV**: no file picker exists, so the paste box must be OPEN by default and
      the whole flow must work from the remote.
- [ ] **v1.0.93 — the Hebrew file name**: on a profile with a HEBREW name, **📤 ייצוא לקובץ**
      must open Android's share sheet (before v1.0.93 the percent-encoded path made it fail
      every time and the message blamed "no app").
- [ ] **v1.0.93 — 📋 העתקת הרשימה**: the message says how many links were copied; long-press
      in WhatsApp → הדבק pastes the whole list; tapping a CHANNEL link in the chat opens that
      channel (the ` ,` keeps the URL clean). On Android 13+ the system's own "copied" preview
      also appears.
- [ ] **v1.0.93 — under the kiosk lock** (exit lock ON, screen pinned): 📤 must SAY the
      device is locked and point at 📋 — never "נפתחה חלונית שיתוף" — and 📋 must still copy.
      The pin must NOT be released by either button. "שיתוף האפליקציה" (About) copies its
      message instead of doing nothing.
- [ ] **v1.0.93 — several profiles**: tick two children → 📋 → paste on another tablet. The
      confirm names both profiles and which will be CREATED; "כל רשימה לפרופיל שלה" creates the
      missing one WITHOUT switching to it, and its channels fill when it is entered;
      "הכול ל…" puts everything into the open profile and creates nothing. Repeat with the
      same Google account on both tablets: an existing sibling must be imported into, never
      duplicated.
- [ ] Delete a video, then paste its link again: the ♻️ dialog must appear, "לא" must leave
      it deleted, and "החזרה" must bring it back and SURVIVE the next launch (that is the
      tombstone revocation reaching Drive).

### Sheet sunset (v1.0.38 — needs a legacy profile that HAD a sheet; ⏳ delete after 2026-09-10)
- [ ] First launch after the update, with the Google account connected: the sheet is read
      once, its rows appear in the app, מקורות no longer mentions a list, and the
      spreadsheet is GONE from Drive — while the folder it sat in still exists.
- [ ] `meta['sunset:<profileId>']` ends at `phase:'done'`, and `sources.libraryId` is
      **byte-identical** to what it was before. This is the one that matters: a changed
      scope strands the whole library with no tool left to repair it.
- [ ] Offline / account not connected: nothing is forgotten, nothing is deleted, no attempt
      is burned (`attempts` stays put), and the next launch tries again.
- [ ] A channel the parent had REMOVED but whose row is still in the sheet must NOT come
      back (`planSheetFold` skips any channel with a tombstone).
- [ ] Two devices, one upgraded and one not: the old one's library stays intact (its sheet
      read now 404s, and with no mirror nothing deletes), and it migrates itself when updated.

---

## 5. Verifying each v1.0.25 / v1.0.26 / v1.0.32 feature

| Feature | Fastest honest check |
|---|---|
| Forced sync chains | Two overlapping forced `syncLibrary` calls must return **different** promises and run in series. Both must receive progress events. |
| Channel/share dialog | Add a channel **immediately after launch**, while the launch sync is still running — that window is what used to break it. |
| Pull before sync | `entryRefresh` awaits `maybePullDrive()` before `syncLibrary`; there must be exactly one pipeline. |
| Synced settings | `merge(A,B) === merge(B,A)` and idempotence, plus the doc round trip in `gdrive.test.mjs`. An older doc with no `settings` key must not wipe anything. |
| Continuous play | Seek to the end with `player.handleTvKey('fwd')` (~80ms apart — faster and YouTube reports a stale time). |
| Profile delete | Create a throwaway profile with content, delete it through the UI, then feed `mergeRestoredProfiles` a doc that still lists it. Nothing may come back. |
| Playlist source | The exact field URL, in an isolated profile. Check the folder title, the 🎵 chip and the video count. |
| Preview bubble | Tick two rows, preview a third, decide → **the ticks must survive**. |
| 30-day purge | Age one rejected record past the window in IndexedDB, run a sync, confirm it is gone, a tombstone exists with `reason: 'rejected-expired'`, and fresher rows survive. |
| PIN recovery | Request a reset, then age `pinRecoveryAt` back past 24h in Preferences. Check BOTH the PIN screen and the child's home — the banner is the actual safeguard. Restore the sandbox PIN afterwards. |
| Share feedback | `plan.shareOutcome` covers every reason `routeShare` can return (pinned). On a device, the toast is the diagnostic — read it before assuming the share was lost. |
| Channel-add waits | Add an already-synced channel: the dialog must appear in <300ms with ZERO loading flashes (defer:250). Then stage pending videos and answer each dialog button — every step must name itself, and the finishing screen must stream the sync's real labels. |
| Empty queue | Approve or reject the last waiting video **without leaving the tab** — the line must appear and the badge must clear on the same rebuild. |
| 20-char names | Create a profile with a 20-character name: the tile wraps to two lines and the picker stays aligned. Note `maxlength` does **not** bind a scripted `.value` — test the stored name, not the input. |
| Resume playback (v1.0.32) | Save at ~60s, reopen → `playbackState().time ≈ 57`. Seek into the tail with `player.handleTvKey('fwd')`, let it end → the position record is GONE, `unwrappedAt` intact, no tile bar. The position must never appear in a serialized Drive doc (`serializeStateEntry` is the pin). |
| Screen-off pause (v1.0.32) | In the browser: `Object.defineProperty(document,'hidden',{value:true,configurable:true})` + dispatch `visibilitychange` → `playbackState().playing === false`, same `time`, position banked. The invariants guard pins listener + order + no-`stop()`. |
| ערוצים חדשים (v1.0.32) | Plant a `libraryChannels` row with `addedAt: Date.now()`, no `decidedAt` → it renders in the new section with the ⚙️ button; answering the dialog (or an empty queue tap) stamps `decidedAt` and moves it. `planChannelSections` covers the clock-skew and legacy-row rules. |
| Logo byte cache (v1.0.32) | After one online render: the folder `<img>` src starts with `blob:` and `performance.getEntriesByType('resource')` shows ZERO new ggpht requests on re-render. The two traps are pinned pure: `logoFirstPaint` (warm memory never touches the network) and `planLogoDelivery` (a late fetch may not paint into a host that moved on — `#folder-logo-top` is shared). |
| Website locks (v1.0.67) | Browser covers the SITES lock (engage, 🏠 refusing, back swallowed, relaunch landing, release). **The SITE lock is DEVICE-ONLY** — the viewer is a native overlay. On a device: open a site, tap 🔒 in its bar, enter the code, choose a duration → the bar's button becomes 🔒 הורים, hardware back walks the site's history and then STOPS, and a link to another approved site is blocked. Tap 🔒 and cancel → the site must REOPEN, not leave the child in the app. Force-close and relaunch → the site reopens. ⚠️ A scheduled break must still close the viewer, and deleting the site in the parent screen must release the lock. |
| Browser back/forward (v1.0.76) | **DEVICE ONLY** — the viewer is a native overlay. Open a site, follow a couple of links: the ▶/◀ buttons at the LEFT of the bar must go back and forward through the pages, and each must be GREYED when there is nowhere to go (▶ on the very first page, ◀ until you have gone back). Going back must never reach a page the site was not allowed to show. Check both child mode and parent mode. |
| Bluetooth / headset / watch / car control (v1.0.84, skip fixed v1.0.85) | **DEVICE ONLY.** Play any video or song (screen ON, background-playback OFF). A Bluetooth headset/watch/car should: **play/pause** (its ⏯) and **change track** with its ⏮/⏭ (next/previous ITEM in the grid order, gifts skipped, no wrap — NOT ±10s). ⚠️ **v1.0.85: a smartwatch/car only SENDS the transport actions the session ADVERTISES** — skip was silent on v1.0.84 until `ACTION_SKIP_TO_NEXT/PREVIOUS` were advertised. Verify the WATCH's next/previous actually changes the song, not just pause. The lock-screen widget/car display should show the title + transport (skip triangles change track; the ±10 ring buttons seek). Repeat with a **YouTube** video (screen on) — same controls work. ⚠️ With the screen OFF, a YouTube video cannot keep playing (Android throttles the WebView) — that is expected. The media **notification now shows during ALL playback** (not just background mode); confirm it has no way to open/leave the app (kiosk-safe). Files with background-playback ON still keep playing + controllable when backgrounded. |
| ⚠️ Headset/hands-free forward+back keys (v1.0.92) | **DEVICE ONLY — and the reported bug: v1.0.84/85 claimed this and it was never actually pressed.** Play a song/video and connect a Bluetooth headset or car hands-free. (a) Its **⏮/⏭** must change VIDEO (next/previous item in the grid order, gifts skipped, no wrap) — not seek. (b) Its **⏪/⏩**: a **short** press changes video, **holding** it ~0.5s moves ±10s inside the video instead. (c) A **one-button** hands-free: 1 press pauses/resumes INSTANTLY, 2 rapid presses change video (no triple-press = previous, by design). (d) The notification's own drawn ⏪10/⏩10 must STILL be ±10s. (e) Press ⏭ while the video FLOATS in the mini-player (BACK with the PiP setting on) → the track changes and it stays floating, never jumping back to the watch screen. ⚠️ Some kits swallow a double-press as "redial" and never send it to Android — that is the device, not the app. |
| Media plays on an approved site (v1.0.83) | **DEVICE ONLY** — the viewer is native. Approve a curated video site whose videos stream from a CDN (anafeam-kids.co.il — HLS from `*.b-cdn.net`) **without** enabling external content. In **child mode**, open a video → **it must now play** (v1.0.83 auto-allows media on any approved page). Confirm a non-media third-party thing is still blocked (the page's own scripts/ads don't leak) and that navigation is still locked to approved pages. |
| ⚠️ Disconnect must NOT wipe the library (v1.0.79) | **DEVICE ONLY, and this was the worst data-loss bug the app shipped.** Have at least one profile with real videos and at least one approved site. Parent → approved sites → tap a site's **"התנתקות"** (log out) → confirm. Then check **every** profile's home: all videos and lists must still be there. The bug was `clearSiteData` calling `WebStorage.getInstance().deleteAllData()` (a per-app singleton), which erased every profile's IndexedDB library. Also press the **🗑️/"הסר"** button — it only removes the site row and must likewise leave all videos intact. The invariants guard bans the wipe call, but only a device proves the actual disconnect clears nothing but the site's login cookies. |
| CDN video on an approved site (v1.0.78) | ⚠️ **SUPERSEDED by v1.0.83** — media now auto-plays on any approved site, so the old "approve WITHOUT external content → video is blank" no longer holds (that was the reported bug; see the v1.0.83 row above). The `allowExternal` per-rule toggle and the child's blocked-page external-content step still exist for NON-media third-party content, and remain worth a device check: enabling external content must let a genuinely embedded non-media resource load, and the blocked-page "הורים" → code flow's second question "לאפשר סרטונים ותוכן מאתרים אחרים?" must still appear. |
| Page-prefix lock (v1.0.76) | **DEVICE ONLY** — the viewer is native. Open a site, tap 🔒, enter the code → the "כל האתר / רק הדף הזה" question appears. Choose **רק הדף הזה**: the child may then follow links UNDER that page (`/abc/1/efg/…`) but a link to a SIBLING section (`/other`) or the site root must be blocked. Choose **כל האתר**: the whole approved site stays reachable (the v1.0.67 behaviour). **Dive in**: while page-locked, navigate deeper, tap 🔒 → נעילה מחדש → רק הדף הזה → the lock narrows to the deeper prefix. Force-close and relaunch → it reopens page-locked. ⚠️ Also confirm re-lock on an ALREADY-locked site shows the release/re-lock choice (feature 3) and never reopens the site on top of the duration dialog. |
| Swipe smoothness (v1.0.75) | Swipe through a multi-page folder: the page must NEVER flash the one you left after the turn completes. ⚠️ Sampling on a timer will not catch this — the window is shorter than a frame. Use a MutationObserver on the grid's `style` (it fires before paint) and assert zero frames where transform is 0, the ghost is gone, and the grid still holds the old first tile. |
| Lock-screen state (v1.0.74) | **DEVICE ONLY.** Play a song, pause it FROM THE SCREEN, then open the lock screen: the widget must show ▶ (play), not ⏸. Same after a track ENDS — the notification should be gone entirely. ⚠️ The bug was that the state was published only when the notification's own buttons were pressed, so any other pause left it claiming the track was still running. |
| Call resume (v1.0.72) | **DEVICE ONLY.** Two cases, and the second is the regression: (a) play a song, take a call → it must pause and RESUME when the call ends; (b) **pause the song yourself**, wait, then take a call → when the call ends it must stay PAUSED. Case (b) was the bug: the lifecycle door checked it, the poll did not, and the poll is the path a modern heads-up call actually takes. |
| Site lock button (v1.0.70) | **DEVICE ONLY, and this is where v1.0.67 shipped dead.** Open a site: a 🔓 must sit in the viewer's bar beside the name. Tap it → code → duration → it becomes 🔒 and the 🏠 close button DISAPPEARS. ⚠️ Verify the ENGAGE path explicitly, not just the release — the original bug was that only release existed. Parent mode must show no padlock at all. |
| Lock-screen icons (v1.0.70) | The lock screen and the car draw the SESSION's actions, not the notification's. Check the ring-with-10 icons appear THERE too, not only in the shade — v1.0.69 fixed the shade alone and the lock screen kept the system triangles. |
| Audio scene freeze (v1.0.70) | Play an mp3, press pause: the radio and the notes must stop **where they are**, not jump back to the start, and resume from that position. Test the pause from the notification too, not only from the screen. |
| Seek icons (v1.0.69) | On a DEVICE, look at the notification: the outer buttons must be a RING WITH "10" in it (like Spotify's ⟲15), not plain triangles, and the two must be mirrored. ⚠️ Check on the LOCK SCREEN and in the car too — those are separate surfaces. If a very old (pre-24) device ever shows a blank action icon, the cause is the vector having no raster fallback; see the note in the drawable. |
| Notification seek (v1.0.68) | On a DEVICE: the notification's outer buttons must be ⏪/⏩ and move the playhead **10 seconds**, not change track. ⚠️ Seek FORWARD repeatedly near the END of a track: it must stop short and never eject the child back to the grid — that is the v1.0.22 bug, and the notification is a third surface for it. A car's own ⏮/⏭ must also jump ten seconds rather than doing nothing. |
| Notification artwork (v1.0.66) | On a DEVICE: the status-bar glyph must be the app's screen-and-play mark, not a generic ▶. Play a song in a folder that HAS a picture → that picture fills the notification's large icon and the lock-screen widget; play one in a folder without → the app icon. ⚠️ An mp3 never has its own thumbnail, and a Drive-imported folder has no picture until a parent sets one, so the app-icon fallback is the COMMON case, not the rare one. Tap play/pause: the picture must not vanish. |
| Car / MediaSession (v1.0.65) | **DEVICE + CAR.** With background playback on, start a song and connect the phone to the car over Bluetooth: the track name and the folder must appear on the head unit, and the steering-wheel play/pause and next/previous must work. On the phone, the lock screen must show the STANDARD media widget (not a plain notification). ⚠️ Android Auto is NOT covered by this — the app serves no content tree, so it will not appear on the Auto launcher, and video on a car screen is impossible by platform design. |
| Background playback (v1.0.63/64) | **DEVICE ONLY.** ⚠️ FIRST: turning the setting on must raise the Android notification prompt — v1.0.63 shipped without ever asking, so the audio played and the control never appeared. Allow it, then: Turn the setting on for one profile, play an mp3, press the POWER button: the audio must continue and a notification must appear with ⏮/⏯/⏭. Test all three buttons with the screen off. Then: a YouTube video must NOT keep playing; HOME must behave like the power button (Android cannot distinguish them — that is the documented cost); a scheduled break must SILENCE it; switching profiles must stop it; and tapping the notification body must do NOTHING (a content intent would be a hole in the containment lock). On Android 13+ deny POST_NOTIFICATIONS once: playback must still work, only the control disappears. |
| Live swipe feedback (v1.0.62) | On a DEVICE: drag slowly — the grid must follow the finger 1:1 and the next page must be visible coming in from the other side. Release past ⅓ of the width → it completes; below → it springs back. On the first/last page it must give a little and bounce (never freeze). A vertical scroll must not move it sideways at all, and a tap must not nudge it. Flip twice fast: BOTH turns must land (a gesture inside the 220ms settle used to eat the first). ⚠️ In a hidden Browser pane timers are throttled ~6× and transitions may not run — poll for the change, never sleep once and conclude. |
| Nested Drive folders (v1.0.61) | Import a tree: ONE tile on the home reading "N תיקיות"; open it → the discs; open a disc → its songs; back → the collection **on the page you left**, with the collection's name in the header (the header used to be painted only in openFolder, which a back-pop never runs). Lock the COLLECTION: its discs must open, 🏠 hidden at the top and visible inside a disc. A disc deleted in-app must NOT be swept — the refresh re-creates it, so sweeping is a loop. Delete the collection: the confirm names the folders, and the songs move rather than vanish. |
| Re-adding removed content (v1.0.61) | Delete a video, then share the same link back. The PIN and the ordinary confirm must come FIRST and the "הוסר בעבר" question only after them — asking earlier would let a child revoke a deletion by sharing the video back, on every device. Verify BOTH answers: "החזרה" adds it and clears the tombstone; "לא, להשאיר מוסר" leaves the tombstone and stores nothing. For a Drive folder, delete 2–3 of its files and re-import: ONE question carrying the honest count, wording that says **בתיקיה** (the plural copy was written for the links file), and on "yes" exactly those files arrive. A background refresh must never raise it. |
| Mobile channel resolve (v1.0.32) | `extractChannelIdFromHtml` against an m.youtube.com page body: decoy `"channelId"`s must lose to the RSS-alternate link / og:url / twitter:url. Probe fixes with a MOBILE UA — a desktop browser cannot reproduce the failure. |

---

## 6. Release verification

See [PUBLISHING.md](../PUBLISHING.md). The two that keep going wrong:

0. **A four-component version reaches nobody.** `parseVersion` reads three, so `1.0.26.1`
   compares EQUAL to an installed `1.0.26` and every app answers "up-to-date". Both release
   scripts now refuse one before building (`update.versionIsDeliverable`) — it had already
   happened four times, most recently to the release carrying the field-reported share fix.
1. **Every release needs BOTH APK names** — `kids-player-v<X.Y.Z>.apk` (humans + the
   updater's exact match) **and** `kids-player.apk` (the stable name the website button
   redirects to). v1.0.24 shipped only the first; v1.0.25 only the second.
   ```bash
   gh release view v<X.Y.Z> --repo devfassaf/kids_player --json assets -q '[.assets[].name]|join(", ")'
   ```
2. **Bump the version in its own PR, before building.** `release.sh` tags at main's HEAD, so
   building first makes the tag and the artifact disagree.

Release notes are parent-facing Hebrew and get de-noised by `update.extractReleaseNotes`
(12 lines, 160 chars, no markdown/URLs/PR refs). Check what a parent will actually see:

```bash
node -e "import('./www/js/update.js').then(m=>console.log(m.extractReleaseNotes(require('fs').readFileSync('/tmp/notes.txt','utf8')).join('\n')))"
```

### Custom folders (v1.0.56 — the browser proves the flow; these need a device or two)
- [ ] **The v2→v3 database upgrade on a REAL install**: update over an existing app (never a
      debug build over the release one) → the app opens, the library is intact. *(An
      unguarded `createObjectStore` aborts the version-change transaction and the app cannot
      open its database at all — a bricked install, not a bug.)*
- [ ] **A folder made on one device appears on the other** (needs two devices, one account):
      create a folder + file a video into it on the phone → the tablet shows the folder after
      its next pull. The PICTURE will show as an emoji there until that device fetches it
      itself — `artThumbId` names a local blob and deliberately never travels.
- [ ] **A folder deleted on one device stays deleted on the other** — the tombstone, not
      absence, is what carries it (every Drive merge is a union).
- [ ] **The image search on a real tablet**: create a folder with a Hebrew name → candidates
      appear and the chosen one renders offline afterwards (it is stored as bytes). No
      network → no candidates and the emoji row still works.
- [ ] TV: the picker's rows, the create form and the emoji row are all reachable with the
      D-pad (they are real `<button>`s), and the folder tile shows its focus ring.

### Folders and order (v1.5.0 — the browser proved the list, the writes and the child's home; these need a device)
- [ ] **Touch drag on a real tablet**: in "תיקיות וסדר", press the ⠿ handle and drag a row →
      the row dims, a line shows where it will land, and the list does NOT scroll while the
      finger is on the handle. Release → the row is there, and the child's home matches.
- [ ] **The list still scrolls**: with 20+ rows, swipe anywhere on a row EXCEPT the handle →
      the list scrolls and nothing starts dragging.
- [ ] **Auto-scroll**: drag a row to the top / bottom edge of the screen and hold → the list
      scrolls under the finger and the drop lands on the row under it.
- [ ] **Drop into a folder**: drag a channel onto the middle of a folder you made → a green
      frame, and after the release the channel is indented under it. On the child's home the
      channel is gone from the home and appears inside the folder.
- [ ] **TV remote**: every row's ↑ ↓ 📂 ✏️ buttons and the tick box are reachable with the
      D-pad and show a focus ring; "📂 העברה" → "📥 לכאן" on a folder moves the row; the handle
      is skipped.
- [ ] **A folder with only a channel survives the sweep**: file a channel in a NEW empty
      folder, wait 15 minutes with the app open (or reopen it) → the folder is still there.
- [ ] **Two devices, both on 1.5.0** (one account): reorder on the phone → after the tablet's
      next pull its home shows the same order.
- [ ] **Two devices, one still on 1.4.x**: make an empty folder in the tab on the new one and
      file a channel in it → after both have synced, wait 15 minutes on the OLD device → the
      folder still exists on both (the `KEEP_FOLDER_BORN` stamp). The old device shows the
      channel on its home — expected.
- [ ] **A delete crosses devices**: tick a folder and a channel on the phone, delete → after a
      pull the tablet has neither, and they do not come back after the tablet's next push.
- [ ] **A folder lock holds a nested channel**: lock the child into a folder that holds a
      channel → the channel opens, its videos play, and no other folder opens.
- [ ] **Update over 1.4.2 on a real install**: the home shows exactly the order it showed
      before the update.

### Drive folders (v1.0.56 — device items; the browser proved the rest)
- [ ] **A real folder of songs on a device**: share a Drive folder holding mp3/mp4 as
      "anyone with the link", paste it in הוספה → a folder appears named after the Drive
      folder, holding the media files in their natural name order, and they PLAY.
- [ ] **Add a file in Drive, come back later** → it appears by itself (the refresh is
      throttled to 30 minutes and runs on entering the home).
- [ ] **Delete a file in Drive** → it must STAY in the app (additive by design). Deleting
      it in the parent screen is what removes it.
- [ ] **A folder that is NOT shared** → the add says so and points at the sharing setting,
      instead of creating an empty folder.
- [ ] **After the operator adds the Drive API to the key's restrictions**, the keyed
      listing should take over (it is faster and paginates); the app must behave the same.
      *(Until then every install uses the public-page path — that is the measured default.)*

### Containment lock (v1.0.56 — the browser proved the chrome; these need a device)
- [ ] **Folder lock on a device**: open a folder → padlock → code → 15 min → the child is
      inside that folder, the OS pinning confirmation appears, HOME and recents are
      contained, and 🏠 / the profile chip / search are gone.
- [ ] **Force-close and relaunch** → the app comes back INSIDE the locked folder, still
      locked. (A child who kills the app must not walk out of it.)
- [ ] **The timer expires by itself** → the lock releases, the tablet unpins, and every
      control returns. On a device with the system "ask PIN before unpinning" option this
      lands on the DEVICE's own lock screen — the same bound the kiosk always had.
- [ ] **Release by hand**: padlock → code → released, and the exit button comes back for a
      family whose kiosk is OFF.
- [ ] **Lock + KIOSK together**: releasing the containment lock must NOT unpin the session
      (the kiosk owns it) and must not raise the keyguard.
- [ ] **A scheduled break during a folder lock** → when the break ends the child returns to
      the LOCKED FOLDER, not the gallery.
- [ ] TV: the padlock is reachable with the D-pad on both the home and a folder, and the
      duration presets are focusable.

### TV kiosk key guard (v1.0.95 — pure java; NOTHING here can be proven off-device, and
### the behaviour varies BY TV MODEL, so this list is the feature's real acceptance test)
- [ ] **The reported hole, on the family's own TV**: exit lock ON → press the remote's
      YouTube/Netflix shortcut button. PASS is either outcome: nothing happens at all
      (layer 1 swallowed the key), or the other app flashes and ours returns to the front
      within ~a second (layer 2 reclaimed). FAIL = the child stays in the other app — then
      the next step is the AccessibilityService escalation (deliberately not shipped yet).
- [ ] **Nothing the child NEEDS went dead under the lock**: D-pad + OK still drive the whole
      UI, BACK still works, VOLUME still changes (it must reach the system), the PIN digits
      still type on a remote with numbers, and a headset's ⏯/⏮/⏭ still work (media keys are
      whitelisted — the MediaSession owns them).
- [ ] **Legitimate departures still leave**: with the lock on, the parent's donate link /
      share / the updater / the Google consent / a file picker must OPEN and STAY open —
      each flags `noteLegitLeave()`, and the watchdog must not yank it back. (On a TV most
      of these live behind the PIN; the updater is the easy one to try.)
- [ ] **The guard follows the SETTING live**: turn exit lock OFF in settings → the shortcut
      buttons work again immediately (no relaunch); ON → blocked again.
- [ ] **A tablet is untouched**: with exit lock ON on a touch tablet with a Bluetooth
      keyboard, typing into the parent's fields still works — the guard is TV-only.

### Remote control (v1.2.0 — node proved the pipeline against an emulator and the browser
### proved the tab; a REAL database, a REAL Drive, a real WebView and everything native are
### proven here)

> ⚠️ **v1.2.0 was released on 2026-12-24 BEFORE this list was run** (the maintainer's
> decision — REMOTE_CONTROL.md §15). Run it on the RELEASED build, tick what a device
> showed with its date, and write down what failed: a fix ships as 1.2.1.
- [x] **`npm run apk` builds.** The new plugin methods were only type-checked with `javac`
      against stubs where they were written (no Android SDK there). This is the compile gate.
      *Passed 2026-12-24 on the release machine. Also read off the packed APK with
      `aapt2 dump badging`: its permission set is v1.1.1's, unchanged — run that diff again
      for the SIGNED build before it is published.*
- [ ] **A real Firebase project** set up by [REMOTE_SETUP.md](REMOTE_SETUP.md), then on a
      DEVICE: שליטה מרחוק → הגדרות מתקדמות → בדיקה עצמית → **every row ✅**. This is the only
      proof of the real endpoint: the rules deny what they must, the server-timestamp probe,
      streaming inside the WebView, and whether the network needed the POST route.
      *Half done, 2026-12-24 — from a desktop browser (the dev server's origin), not a
      device: a real project set up by the guide, two real engines built from the app's own
      modules on a throwaway family key. Every self-check row ✅ (the five denials answered
      `401`, `stream: sse`, `route: native`); the phone saw the tablet in 0.4 s; seven
      commands were answered in ~290 ms each and the four standing requests applied in
      ~135–185 ms; no legitimate write was refused by the deployed rules; and after both
      left and the family was wiped the mailbox read `null`. What a device still owes: the
      same rows from INSIDE the WebView (`https://localhost`, its stream, its route).*
- [ ] **The address field under a real keyboard** (מסד נתונים משלנו): PASTE the address
      (most keyboards add a space after a paste) → saved and "מחובר ✓"; then delete it,
      leave one space behind and save → never "זו לא כתובת". A build that ships its own
      database answers "הכתובת נמחקה — חוזרים למסד הנתונים שמגיע עם האפליקציה" when the
      Drive backup took the change, and "הכתובת נמחקה במכשיר הזה. כדי ששאר המכשירים
      יחזרו גם הם…" when it did not (the other devices were not told); one that
      ships none goes back to the setup box ("לא הוגדרה כתובת למסד הנתונים") — paste the
      address THERE → one answer on screen ("נשמרה", no "נמחקה" beside it), and "מסד
      נתונים משלנו" shows that address. (A typed field keeps its spaces; the browser
      proved the rule, only a device proves what its keyboard really leaves in the field.)
- [ ] **The address follows the family** (two devices, the Drive backup on in both):
      leave "מסד נתונים משלנו" OPEN on the tablet; change the address on the phone; send
      the tablet's app to the background and bring it back (the pull runs on resume, at
      most once a minute) → the open field and its hint show the phone's address
      without leaving the tab, and no older answer ("נשמרה" / "נמחקה") is left on the
      line. Again while TYPING in the tablet's field → the typed text stays and the
      hint beside it follows. (The browser drove the host's own writers; only two
      devices show a real pull landing under an open tab.)
- [ ] **Pairing with no codes**: switch on on the phone → open the app on the tablet → it
      joins by itself (same Google account, Drive backup on both). The phone's list shows it.
- [ ] **A device left on the previous version** (a family's usual state for some hours
      after a release): switch on on the updated phone; use the NOT-yet-updated tablet for
      a while (add or approve something so that it pushes a backup; close and reopen it);
      then update it → it joins by itself, and the phone's pairing was neither reset nor
      asked for again. (v1.1.1 carries the family key without understanding it: settings
      travel whole, are merged by the union of their names, and a merged push is applied
      locally — read off its `drive.js`, never run on a device.)
- [ ] **Seconds, not minutes**: pause / resume / next / stop / home each land within a few
      seconds and the phone reads "בוצע ✓".
- [ ] **Play a chosen video** from the phone's picker; a wrapped 🎁 and a video outside a
      folder lock are REFUSED with their own sentence.
- [ ] **A command to a tablet whose app is in the background** reads "אין תשובה" — and does
      NOT run when the app is opened a minute later.
- [ ] **Rest lock**: "in 2 minutes, for 5" → the countdown chip shows on the tablet (in
      fullscreen too) → the rest screen → it ends by itself. Then again, and release it **on
      the tablet with the parent code** → the phone stops reading "נעול".
- [ ] **The lock survives**: force-close the app while locked → it reopens locked; it holds
      on the profile picker as well.
- [ ] **"Lock the whole tablet"** pins the screen on the family's tablet (best effort — note
      what the device does; a reboot is expected to free it).
- [ ] **Containment** (app / the open folder) from the phone → the padlock chrome on the
      tablet; released from the phone, and from the tablet with the code; a profile switch
      from the phone is refused meanwhile.
- [ ] **The volume is set once, and the child changes it again** (unreleased, 31.12.2026; the
      section "Volume without a ceiling" below has the full list): from the phone, "קביעת העוצמה"
      at 40% → the tablet's media volume reads 40%. Then the hardware volume-up key moves it up
      and down, and the system's own slider moves it too; nothing pulls it back. Repeat with a
      **Bluetooth speaker** connected (absolute volume) and note the result.
- [ ] **The level outside the app**: HOME, change the volume in the system, return → the
      level stays where the child left it; nothing re-applies the parent's setting.
- [ ] **A TV box / fixed-volume device** (Android reports the stream as fixed): a volume
      level sent to it reads "לא בוצע — לא נתמך במכשיר הזה" on the phone — never "בוצע ✓"
      over a volume that did not move. Note whether the box reports `volumeFixed` at all, and
      what its remote's volume keys do (over HDMI-CEC the expectation from AOSP is that the
      level still changes).
- [ ] **Holding VOLUME_UP to the top**: the level climbs to 100% and the next key press
      behaves normally (no stuck long-press, no missing click).
- [ ] **Ring**: with the tablet's volume at 0 → a siren at FULL volume,
      the video held; "מצאנו" stops it and the previous level returns. It ends by itself
      after about 10 seconds. While it rings, "play" / "next" / "home" / a profile switch
      from the phone read "לא בוצע — חלון פתוח במכשיר", and "stop" still obeys.
- [ ] **Ring, then the app dies** (the third review's fix — no browser kills an app):
      volume at 30%. (a) Ring, and while it sounds send "יציאה מהאפליקציה"
      from the phone → the app closes and the system volume is back at 30%. (b) Ring, and
      swipe the app away from recents (or force-stop it) → the volume stays at 100 until
      the app is opened, and returns to 30% as it opens. (c) The same, but turn the volume
      DOWN to 10% by hand before reopening → it stays at 10%: a leftover never raises it.
- [ ] **Ring, the hard cases**: with wired headphones in an EU/safe-volume region (does the
      safe-volume dialog appear over the app?); kill the app mid-siren → the level owed is put
      back after relaunch, and only downward; screen off mid-siren and wake after more than two
      minutes → when is the level restored? A second ring sent while the first is ending keeps its card and
      its volume.
- [ ] **Message**: the card covers the video, which waits; with "read aloud" it is SPOKEN in
      Hebrew (needs a Hebrew voice installed — without one the card still shows).
- [ ] **Speech, the hard cases**: Google TTS with no Hebrew voice (`no-voice`); airplane
      mode with a network-only voice (accepted, then silent); a device with no engine on
      Android 11+ (`no-engine`, not a hang); the first message right after a cold start; two
      messages sent quickly; dismissing during speech stops it; at a media level of 30% the
      voice is that quiet too; after the TTS engine app was updated while the app runs. Watch
      for a stutter in the video when a message arrives (the voice is selected on the main
      thread).
- [ ] **A recorded message, end to end**: both devices connected to the Drive backup, on
      the same account. On the phone "🎥 צילום סרטון" → the phone's OWN camera app opens
      (not a viewfinder inside this app) → record ~10 seconds → back in the app the line
      reads "סרטון · … — מוכן לשליחה" → "שליחת ההקלטה" → the tablet shows the card
      seconds after the upload ends, ▶ plays it WITH SOUND, "🔁 שוב" after it ended, and
      the video under the card waits and carries on when the card is closed. Again with
      "play at once" (it must start by itself, with sound — whether the WebView lets a
      sound start with no touch is a device fact), and with "📂 בחירת קובץ" and a voice
      note recorded in another app.
- [ ] **No permission is asked for, anywhere (builds 1.2.x only; v1.3.0 asks, see its section)**: neither device ever shows a camera or a
      microphone prompt, and Settings → Apps → the app → Permissions lists neither.
- [ ] **The WebView reaches Drive by itself** — the one thing about the recorded message
      no test here could prove. The upload and the download are the WebView's own `fetch`
      from `https://localhost` with a bearer token. If Drive refused that cross-origin,
      EVERY send would read "אין חיבור — ההקלטה לא עלתה" on the phone, or "המכשיר
      לא הצליח לקרוא מ-Drive — נסו שוב" from the tablet.
- [ ] **A recording over 5 MB** (any clip longer than a few seconds): it goes up through
      an upload session. Note whether the session's `Location` header was readable (if
      not, the one-request fallback ran — slower, still correct), and that the tablet's
      download followed the redirect behind `alt=media`.
- [ ] **A full-size recording on a slow line**: close to 64 MB over a weak mobile uplink →
      it arrives (the wait grows with the size, about 19 minutes at the limit), and the
      phone's screen may sleep meanwhile — note whether the upload survives that. Over
      64 MB is refused before anything is uploaded.
- [ ] **Retention**: send a recording, wait more than a day, send another → the first is
      gone from Drive (and not in its trash), the second is there, and
      `kids-player-db.json` is untouched. Drive must have answered the removal `204`.
- [ ] **The phone's codec**: a clip from the phone's default camera settings (often
      HEVC) on the OLDEST tablet → it plays with its picture, or — where the tablet
      cannot decode the picture — as a voice message with its sound, never a black
      frame and never "cannot play" for a clip whose sound it can play.
- [ ] **The camera, the hard cases**: on a phone low on memory record a long clip → if
      Android reclaimed the app while the camera was in front, the app starts again and
      the clip is in the gallery ("📂 בחירת קובץ" picks it). Cancel the camera, and cancel
      the picker → both buttons still work. On a PINNED device (kiosk on) — does the
      camera app or the picker open at all? Record what the device does.
- [ ] **A tablet with no Drive sign-in** → "לא בוצע — המכשיר לא מחובר ל-Drive של המשפחה"
      on the phone, and NO Google screen on the tablet. A tablet on another Google
      account → "ההקלטה לא נמצאה ב-Drive של המשפחה".
- [ ] **The cards together**: a recorded message, then a written one, then the siren →
      the siren is on top and nothing else sounds; "מצאנו" → the written message; close
      it → the recording, which waits for ▶; close it → the video carries on. With a TV
      remote: OK always lands on a button of the TOP card, BACK closes the top card.
- [ ] **Nothing plays under the siren**: with a video waiting under a message card, press
      a Bluetooth headset's ⏯ (the video starts), then ring → the video is silent under
      the siren and carries on after "מצאנו". Then start a video with the headset key
      WHILE the siren sounds → how much of it is heard at full volume before it is
      paused again? (The backstop acts when the player reports "playing"; YouTube
      reports it a moment late.)
- [ ] **The count to the next video under a card**: let a video end with autoplay on and
      send a message during the countdown → the count stands still, in fullscreen too,
      and goes on when the card is closed.
- [ ] **The background and the floating window**: with a recorded message playing, HOME →
      it goes silent, and back in the app it waits for ▶. With the app floating (a video
      in PiP), send a recording with "play at once" → nothing of it is heard while the
      window floats (note what the floating video does); back in the app the card is up
      and waits for ▶.
- [ ] **Over a rest lock**: a recorded message sent to a resting tablet shows — and with
      "play at once" plays — over the rest screen, and closing it leaves the rest screen
      exactly as it was.
- [ ] **A parent's pause under a message card**: send a message (the video waits), then
      "pause", then dismiss the card on the tablet → the video stays paused. Send "resume"
      while a card is up → the video carries on only when the card is dismissed.
- [ ] **A card over a website**: with a site open in the kids' viewer, send a message and
      then the siren → each card is VISIBLE (the site closes under it) and the same site
      comes back, on the page the child was on, when the card is dismissed (go to a second
      page first, to see it); under a single-site lock it comes back locked.
      With a site a PARENT opened from the parent screen, the site is not closed.
- [ ] **A lock from the phone in the middle of a fullscreen video**: the rest screen shows
      at once, upright, with nothing of the video's fullscreen left over it. The same for
      "home", a profile switch and a folder lock sent during a fullscreen video.
- [ ] **The tablet rested**: with the profile's own screen-time break configured, lock from
      the phone in the middle of its countdown and let the lock end (and, separately,
      release it from the phone) → the tablet is really usable, and the profile's break
      counts from the next video — not straight into a second rest.
- [ ] **The code on the break screen with a remote lock still counting**: the profile's own
      break is on, a lock from the phone is set for ten minutes ahead → typing the code
      opens the break, and the phone's lock still starts on time.
- [ ] **Launching into a lock**: force-close while locked, on a profile held in a folder or
      websites lock → the rest screen is on top at once (no five seconds of the folder),
      and when it ends the child is in the locked folder / site. A break that ends under a
      websites lock returns to the websites screen, never to the videos.
- [ ] **Play after the tablet changed hands**: pick a video on the phone, switch the
      tablet to another child, then send → "לא בוצע — הסרטון לא נמצא בפרופיל הפעיל".
- [ ] **Dimming**: applies to the app window, in fullscreen video too; 100% = off; leaving
      the app returns the system's own brightness. At the 5% floor the parent-code screen
      is still readable, indoors and outdoors (on an OLED too). In PiP: does the launcher
      stay dimmed under the floating window?
- [ ] **Battery** on a TV box or an emulator reads "unknown" (never 0%), and the charging
      flag is right on a device that is plugged in and full.
- [ ] **Everything set from afar is released on the tablet**: with dimming on and a rest lock,
      parent screen → שליטה מרחוק → "שחרור כל ההגבלות במכשיר הזה" (behind the code) clears
      both, and the phone shows them gone.
- [ ] **Background and back**: HOME on the tablet → the phone shows it left; reopen → it is
      "connected" again within seconds.
- [ ] **A dropped network**: airplane mode on the tablet for two minutes, then back → it
      reconnects by itself, within seconds (the WebView's `online` event is a shortcut, not
      a dependency — note whether the device fires it). A lock set on a phone with no
      network is sent when it returns — unless its time has already passed, or a newer
      request for the same thing was sent meanwhile from another phone ("הוחלף בבקשה חדשה
      יותר").
- [ ] **A command that ran while the network died**: "pause" lands, the tablet goes to
      airplane mode before it answers → after the network returns the phone still gets its
      "בוצע ✓" (or "אין תשובה" if its time has passed), and the command does not run twice.
- [ ] **Launching before the Wi-Fi is up**: cold-start the app straight after waking the
      tablet → the phone shows the device within seconds of the network arriving, and the
      tab on the tablet reads "ממתין לשעון השרת" only briefly.
- [ ] **A network that blocks streaming** (a guest / filtered Wi-Fi if you have one): the
      self-check reads "מצב גיבוי" and commands still land within ~5s.
- [ ] **A wrong clock**: set the tablet's clock an hour ahead, then an hour back → commands
      still run (everything is judged on the server's clock). Do it once with the app OPEN
      and once with it in the background: after a clock set BACK the tablet must keep
      answering — polls, leases and the clock check are timed on a clock nobody can set.
      (A lock already applied follows the device's own clock: forward ends it early, back
      stretches it — the code opens it either way.)
- [ ] **Reset pairing**: the other devices reconnect after their next launch; a device
      signed out of the Google account stays out. **Switch off**: every device goes quiet,
      and a lock already applied stays until released with the code.
- [ ] **The parent's device**: with "זה מכשיר של הורה" on, no command can be sent to it and
      it reports nothing about what it plays.
- [ ] **Exit**: the tablet says goodbye and closes (and unpins first under a kiosk); a lock
      that was on is still on at the next launch.
- [ ] TV: the tab and every control in a device card are reachable with the D-pad.

### Peek feedback (31.12.2026, unreleased) — device items (not run yet)

The parent's feedback on a peek (REMOTE_CONTROL.md §14.2, "Feedback to the parent"): the entry
line, the mark, the wait and the bubble. The node suite pins the rules and the wiring
(`peekwait.test.mjs`, `peekbubble.test.mjs`, `peeklogic.test.mjs`, `peek.test.mjs`,
`peek-feedback-wiring.test.mjs`); a device shows what they cannot.

- [ ] **The entry line**: arm the peek on the tablet, then start one from the phone. As soon as
      the tablet answers, the phone's live box says "הטאבלט נכנס להצצה. הסרטון יהיה מוכן בעוד מספר
      דקות." A refused start (for example, the tablet's switch is off) shows its refusal instead,
      and no such line.
- [ ] **The bubble**: when the clip is in Drive, a note appears at the bottom of the phone's screen
      with "ההצצה מוכנה — אפשר לצפות בה ברשימה". It stays while nothing touches it, a tap clears
      it, and the new clip shows in the clip list without a reload.
- [ ] **The wait survives a closed app**: start a peek and close the parent's app before the clip is
      ready. Open the app once the clip is in Drive: the note shows at the first open, the live box
      shows the outcome, and the clip is in the list.
- [ ] **The expiry**: start a peek, then switch the tablet's network off before the peek stops, so
      that its mark cannot be written. The phone must stay online. With the phone's app open, after
      fifteen minutes of the phone's live time the live box shows "ההצצה לא הגיעה אחרי 15 דקות. בדקו
      ברשימה, ואם אין — נסו שוב." as an error, and the note says "ההצצה לא הגיעה אחרי 15 דקות — בדקו
      ברשימה". A tap clears the note.
- [ ] **The note after a restart**: a note the parent did not tap stays after the app is closed and
      shows again at the next start, oldest first; a tap clears it, and it does not come back. A tap made
      right before the app closes may leave the note for the next start (a known bound,
      REMOTE_CONTROL.md §14.2). The clip is in the list either way. A wait still open at the close shows
      its line at the next start, and
      its outcome about five seconds after the start, once its mark is read.
- [ ] **A sleeping phone**: lock the phone for twenty minutes during a wait, then unlock it. The wait
      does not expire at once: it expires only after fifteen minutes of the app's own running time.
- [ ] **The clock**: set the phone's date and time back by an hour during a wait. The wait's expiry
      does not move.
- [ ] **A failed clip**: a clip that cannot be saved is never announced as ready. The live box shows
      "ההצצה לא נשמרה. אפשר לנסות שוב." as an error, and the note shows "ההצצה לא נשמרה — אפשר לנסות
      שוב". Hard to force on a device; `peek.test.mjs` pins the mark. Note what the device shows.

### Overt peek (v1.3.0) — device items (not run yet)

Nothing in this section has been run on a device. The node tests cover the rules and the stubbed
devices (`peek.test.mjs`, `peeklogic.test.mjs`, the two-engine signalling in `remote.test.mjs`, the
clip's Drive door in `drivemedia.test.mjs`). They cannot press a button, see a banner, hear a chime,
or carry a picture between two real devices.

- [ ] **Version**: a tablet reporting a version below 1.3.0 never offers the peek; the parent's card
      says from which version it is available. The version is raised on purpose before this section
      can be run.
- [ ] **Rules**: paste `firebase/database.rules.json` into the live database again (REMOTE_SETUP.md).
      Before that, the live view fails with a stated reason, and the clip still records and uploads.
- [ ] **Build and permissions**: `npm run apk` succeeds; `aapt2 dump badging` on the debug APK lists
      the THIRTEEN declared in the manifest (INTERNET, REQUEST_INSTALL_PACKAGES, FOREGROUND_SERVICE,
      FOREGROUND_SERVICE_MEDIA_PLAYBACK, POST_NOTIFICATIONS, REORDER_TASKS, CAMERA, RECORD_AUDIO,
      MODIFY_AUDIO_SETTINGS, and since Phase 2 ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION,
      USE_FULL_SCREEN_INTENT, FOREGROUND_SERVICE_SPECIAL_USE), plus the ones the libraries merge in (the manifest's own note names
      them — `firebase-messaging` adds WAKE_LOCK, `c2dm.permission.RECEIVE` and
      ACCESS_NETWORK_STATE), and no ACCESS_BACKGROUND_LOCATION; the two `<queries>` actions are
      unchanged.
- [ ] **Arming**: on the tablet's remote tab, behind the parent code, arming asks for the camera and
      the microphone. Refuse one: it stays off. Grant both: it is armed, and the phone's peek button is enabled. Restart the tablet's
      app: it is still armed, with no new approval asked. Take it away, then restart the app: it stays
      off. A new install, or cleared app data, starts off.
- [ ] **The approval follows the family key**: arm the peek, then close the tablet's app completely. From the parent's phone, switch remote control off; open the tablet's app and let it sync: a start from the phone is refused as `not-armed`, and the remote tab no longer shows the peek as armed. Repeat with remote control on and the family key rotated instead of switched off: the same refusal.
- [ ] **Refusals**: with the switch off, a start from the phone is refused as `not-armed`, and no camera light comes
      on. With the app in the background, a start is refused as `not-foreground`. A second
      start while a peek runs is refused as `peeking`. A website or a full-screen video
      opened over the banner ends the clip (`covered`). Record the sentence the phone shows for each refusal.
- [ ] **Banner and chime**: a red banner across the top appears when recording starts, shows the
      time left, and goes only when the clip ends. A chime sounds at the start and again every 30 s.
- [ ] **Two-minute cap**: a clip left alone ends by itself at 2:00, and the phone says it ended by
      the time limit.
- [ ] **Parent's stop**: the phone's stop ends the clip at once; the banner goes; the phone says the
      parent stopped it.
- [ ] **Background**: HOME during a clip ends it at once (`background`), and the recorded part still
      reaches Drive.
- [ ] **The clip in Drive**: the folder "הצצות KidsPlayer" appears in the family's Drive with the clip
      in it, named `kids-player-peek-…kpclip`. The file is sealed: it does not play when opened outside
      the app. A two-minute clip is about 7 MB at the stated bitrates, so it goes through an upload
      session.
- [ ] **Playback on the phone**: the phone lists the clip, plays it with picture and sound, and shows
      what happened when a download fails.
- [ ] **Live view on the home network**: both devices on the same Wi-Fi; the picture appears within
      15 seconds. A guest network with client isolation may refuse it: record what the phone shows.
- [ ] **Live view away from home (mobile data)**: the card says "no link", and the clip still comes.
- [ ] **Retention**: on a device that opens the app, a clip older than 30 days (or a test clip with an
      old Drive stamp) is removed. The backup and the recordings are untouched.
- [ ] **The recorded message's camera button**: on the parent's phone, the first press of "🎥 צילום סרטון"
      after this build may ask for the camera permission.
      Record what the phone shows after a grant and after a refusal.
- [ ] **A force-stop mid-clip**: record what remains afterwards (a banner, a file in Drive, an audit
      line), so the next launch can be judged from the device.

### v1.3.0 device checklist (Phase 2, the PiP X, and what carries over — not run yet)

Nothing here has been run on a device, and nothing here is ticked. The node tests cover the rules
(`wakelogic`, `wakeclient`, `wakesettings`, `wake-relay`, `locationlogic`, `locationsession` and
their wiring tests) and the native half as text (`remote-native`); they cannot deliver an FCM
message, show a notification, activate a device admin or read a GPS fix. Setup steps:
REMOTE_SETUP.md, "v1.3.0 setup: wake, location, device admin". Record what each device shows,
with its Android version and maker.

- [ ] **PiP X closes the app**: play a video, HOME into the floating window, press its X → the app
      closes (`KidsNativePlugin.closeDismissedPip`), the media notification goes with it, and the
      next launch is a cold start with no leftover floating layer. Repeat ×3. EXPAND (not X) must
      still return to the video.
- [ ] **FCM token on the card**: a build with `google-services.json`; open the app on the tablet →
      the phone's remote tab can offer a wake for it (the card carries a token). A build without
      the file: no wake is ever attempted for that tablet.
- [ ] **Wake with the app closed (cold)**: close the tablet's app normally (not force-stop); from the
      phone, send a command → the phone's log says the wake was sent, the tablet shows the
      "KidsPlayer — ההורה מחכה לחיבור" notification, opening it brings the app up, and the command
      then runs (or is refused) by the usual rules. Measure the delay.
- [ ] **The notification after a wake**: with the screen ON and the tablet in use, the wake is a
      heads-up notification that opens the app on a tap; it disappears after the tap.
- [ ] **Force stop**: force-stop the app in Android's settings, then send a command → Android
      delivers no FCM message to a force-stopped app until it is opened again, so NO notification is
      expected. Record what the phone's log says.
- [ ] **Full-screen intent on Android 14+**: with the screen off and "Full screen notifications"
      NOT allowed, a wake → an ordinary notification only. Allow it (Settings → Apps → Special app
      access → Full screen notifications) and repeat → the app comes up over the lock screen.
- [ ] **Wake failures**: a wrong secret in the app → "קוד ההשכמה לא תואם"; a second wake inside a
      minute → none sent; a fifth wake to one tablet within 10 minutes
      (one a minute, the tablet kept offline) → `rate` from the relay. A command still goes out each time.
- [ ] **Device admin activation**: on the tablet's remote tab, "הפעלת מנהל המכשיר" → Android's own
      activation screen, with the app's explanation. Confirm → the tab says it is active. Under a
      pinned screen the screen does not open and the tab says so. While active, try to uninstall
      the app → Android refuses until the admin is deactivated; deactivate → uninstall works.
- [ ] **Screen off**: from the phone, "screen off" → the tablet's screen locks at once; the tablet
      wakes and works normally after it (nothing re-locks it). Without the admin → the phone shows
      the `noadmin` sentence.
- [ ] **Location prompt**: arming "איתור מיקום במכשיר הזה" asks for the location grant (`locationRequest`,
      Android's own dialog). Refusing it leaves the switch OFF; allowing it turns the switch ON. Write
      down which precision the dialog offered. Without
      the grant, a read → "אין הרשאת מיקום במכשיר שהתבקש". Grant it in Android's settings, approximate
      and then precise.
- [ ] **Location banner and read**: armed, granted, app on screen → the banner appears before the
      read and says "saved" after; the phone's history gains one point with a sensible accuracy.
      With the app in the background → `not-foreground`; switch off → `not-armed`; location
      services off → `disabled`; indoors with no fix for 20 s → `timeout`. Restart the app → the
      switch is still on (it is kept on the device).
- [ ] **Location history**: the phone lists the points newest first; the map link opens Google Maps
      at the point; the point files are in the family's Drive (`kids-player-loc-…kploc`) and are
      unreadable outside the app. A point older than 30 days (or a planted one) is removed at the
      next launch; the backup, the recordings and the peek clips are untouched.
- [ ] **Camera and microphone prompts**: arming the overt peek on the tablet asks for both; a refusal
      leaves it off (the "Overt peek (v1.3.0)" section above has the rest).
- [ ] **Live view over the home Wi-Fi**: both devices on one Wi-Fi → a picture within 15 s; on mobile
      data → no link, the clip still comes (details in the section above).
- [ ] **Cold-start sound** (carried over from Playback → Boot resume): with "המשך ניגון בעת כניסה"
      on, ~5 cold opens per engine; each must be PLAYING with sound within ~2–3 s. Repeat once after
      a PiP-X close, which now ends in a cold start.
- [ ] **Kiosk**: the items in "TV kiosk key guard (v1.0.95)" stay as listed; in addition, with the
      kiosk on, the device-admin button and the wake's notification must not open a way out.

### Permanent service and the screen rule (v1.3.0) — device items (not run yet)

Nothing here has run on a device. The pure rules, the two-engine flows and the native declarations are
proven in node (REMOTE_CONTROL.md §8.2). Run these on the family's own tablet.

- [ ] **Start**: with remote control on and the app open, the notification "שליטה מרחוק פעילה" appears.
      It is silent, low-importance and collapsed in the shade, and tapping it opens nothing.
- [ ] **Screen off, app in the background**: lock the screen, leave the app in the background for ten
      minutes, then send a volume command and a ping from a phone. The volume command runs at once; the
      ping waits for the screen, and the phone shows it as sent and not yet answered until the screen
      comes on. Record the seconds for each.
- [ ] **The beat**: with the screen off, the parent's card shows a status that moves about every 25
      seconds. Record the battery use for one hour with the screen off, with the permanent service and
      with remote control switched off.
- [ ] **Doze**: leave the tablet off-screen and unplugged overnight. A foreground service should keep
      listening through Doze; record whether a command at the end of the night arrives, and whether the
      notification is still there.
- [ ] **The wake**: with the screen off, a waiting command raises one wake for it (not one per re-check).
      Two waiting commands update the same notification. A second press while the first wake is still up
      does not sound again (`setOnlyAlertOnce`). Tapping it opens the app. On Android 14+ the
      first full-screen launch needs "Full screen notifications" under Special app access; record what the
      prompt says and where it is.
- [ ] **Swipe away**: remove the app from recents. The notification must disappear and the tablet must stop
      listening, because the activity's `onDestroy` stops the service. A command sent now waits for the next
      opening of the app; that is the intended behaviour. Record it.
- [ ] **A start the device refuses** (a known bound, REMOTE_CONTROL.md §8.2): the foreground service can be
      refused at its promotion (for example a missing grant or an OEM policy). Then the phone's card keeps
      showing the tablet as connected with the screen off, although no service runs. Record what the card
      shows, and whether the screen coming on asks for the service again.
- [ ] **The wake's words** (review F7, an open copy question): read "ההורה מחכה לחיבור" on a waiting lock as
      well as on a waiting message, and record whether the lock's wake reads wrongly. The wording is still a
      product decision.
- [ ] **Reboot**: restart the tablet without opening the app. It must not listen (there is no boot receiver).
      After one opening of the app with the screen on, the service starts again.
- [ ] **Exit**: the remote "exit" removes the notification and ends the listening.
- [ ] **Timer throttling**: with the screen off for thirty minutes, the WebView may slow the engine's
      two-second tick. Check that the status beat still arrives about every 25 seconds, and that a volume
      command still arrives within a few seconds.
- [ ] **The website viewer**: the child's website viewer still goes blank when the app is backgrounded (the
      v1.0.x rule). Check that the remote engine keeps answering while the viewer is blank.

### Calls outside the home network — the family's STUN switch (v1.3.0) — device items (not run yet)

Nothing here is ticked by a build. Each item says what to do and what to write down.

- [ ] **Switch OFF (the default), two networks**: the phone on mobile data and the tablet on home Wi-Fi (or two different Wi-Fi networks) → a call does not connect and ends with its connect timeout. That is the expected result; write it down.
- [ ] **Switch ON on one device, the other reads it by sync**: turn "שיחות מחוץ לבית (ניסוי)" on in the phone's remote tab → the tablet shows "דולק במשפחה" after its next sync or pull, and the switch reads the same on both. Write down how long the tablet took to show it.
- [ ] **Switch ON, two networks**: the phone on mobile data, the tablet on home Wi-Fi → the call connects, picture and sound both ways. Write down the seconds from accept to the first picture, and the network type on each side.
- [ ] **Switch ON, a network that blocks UDP 3478**: the call does not connect and ends with its timeout. Write down how long it took to give up, and whether the setup felt slower than with the switch OFF (ICE gathering waits for the STUN answer, bounded by `CALL_GATHER_MAX_MS`).
- [ ] **The switch changed during a call**: change it while a call is live → the call keeps its own peer link, and the next call follows the new value.
- [ ] **Privacy page**: the Hebrew and English calls paragraphs say what the switch discloses (the public address to the STUN server and to the other device). Check that the page reads correctly on the phone.

### Calls, key ownership, PIN and idle cadence (v1.3.0) — device items (not run yet)

Nothing here is ticked by a build. Each item says what to do and what to write down.

- [ ] **The home call button**: a phone and a tablet with a camera show the call button on the home screen only while another family device can be called; a TV box never shows it. Turn calls off in the device's own remote-tab card → the button goes, and a call to that device is refused with the sentence "השיחות כבויות במכשיר שהתבקש". Turn them on again → it returns (the default is on).
- [ ] **A call on the home Wi-Fi, phone → tablet**: the tablet rings only while its app is on the screen; the phone shows "מתקשר…" and the tablet "שיחה נכנסת…". Tap "✅ לענות" on the tablet → picture and sound both ways; write down the seconds from accept to the first picture. Hang up from either side → both screens end with a sentence that names the reason.
- [ ] **Tablet → phone and phone → phone**: the same. With two phones in one room, write down whether there is an echo.
- [ ] **A device that cannot take the call**: with the tablet's app in the background, or a fullscreen video or the website viewer open on it, a call to it is refused (`not-foreground`, or the covered end); a call already running ends with `background` or `covered` on both screens.
- [ ] **Two networks**: a phone on mobile data and a tablet on the home Wi-Fi → no picture; the app says so; nothing stays stuck (the database console shows no `sig/…` values left behind).
- [ ] **Camera and microphone prompts**: the first call (or the calls switch turned on) asks for both. A refusal leaves the calls switch off (the first turn-on); a call to a device without the grants is refused with its own sentence. The remote tab's button "בקשת הרשאות מצלמה ומיקרופון" asks again.
- [ ] **Nothing recorded**: while a call is live, the "הצצות KidsPlayer" folder in the family's Drive gains no file (compare before and after).
- [ ] **Another Google account**: a tablet signed in to a different account must not use the family's key. The remote tab shows no reason (a known gap, REMOTE_CONTROL.md §4.1). Switching it off there ("⏻ כיבוי השליטה מרחוק", then "כיבוי") should answer: "השליטה מרחוק במכשיר הזה קשורה לחשבון Google אחר, ולכן לא כובתה מכאן. שום דבר לא השתנה במכשירי המשפחה הנוכחית." Write down what the screen really shows. The family's own devices are unaffected.
- [ ] **Switching ON from another Google account** (v1.3.2, REMOTE_CONTROL.md §4.1): on a tablet signed in to a different account, "הפעלת שליטה מרחוק" should answer "השליטה מרחוק במכשיר הזה קשורה לחשבון Google אחר, ולכן לא הופעלה מכאן. שום דבר לא השתנה במכשירי המשפחה הנוכחית." Nothing on the family's devices changes: their remote tab keeps working, and the family key in the Drive document is the same before and after. Write down what the screen really shows.
- [ ] **An existing key after the update**: the first start of 1.3.0 on a device that already has the key claims it (the `remoteOwner` setting appears in the Drive document); a second device on the same account adopts it and keeps working. A device still on 1.2.x keeps working, because the key did not change.
- [ ] **PIN**: set a new PIN on an updated device, close and reopen the parent gate → it accepts the PIN, and the synced setting holds a `p2:` record. A legacy (unsalted) PIN from an older build is accepted once and rewritten as `p2:`. A device on an older build cannot check a `p2:` record: update every device before a PIN is set.
- [ ] **PIN timing**: the first check on the family's oldest tablet takes about one second or less (`PIN_ITERATIONS` = 200 000 in `pin.js`). If it is slower, write down the time. Each record stores its own iteration count, so a lower default would apply to new records only.
- [ ] **Idle cadence** (only when the remote tab's "🔍 הרצת הבדיקה" shows "ערוץ עדכונים חי — פועל במצב גיבוי"): with the tablet untouched on the home screen for two minutes, a command from the phone is answered within about 12 s; after a touch on the tablet, within about 5 s. Write down both times. The battery saving is measured over an hour with the screen on and no touch (battery statistics before and after).

### v1.3.1 review fixes — device items (not run yet)

Nothing here is ticked by a build. Each item says what to do and what to write down.

- [ ] **Notification permission on enable**: turn remote control on in the remote tab. Android asks for the notification permission in the same press. Deny it → the service still runs, and the notifications row says "התראות כבויות" and offers the button again. Grant it → the row changes, and the service's notification appears in the shade.
- [ ] **Wake notification without the permission**: with the permission denied, a wake from a parent's phone shows no notification, and the row says so. After the grant, the next wake shows one. Write down which one you saw.
- [ ] **Upgrade from 1.3.0**: a tablet that already holds the key from 1.3.0 keeps working after the update. Its first push re-claims the key under the key-bound form (`keyOwnerBinding`); the `remoteOwner` value in the family's Drive document then equals the value every device of the account writes.
- [ ] **Key reset order**: remote tab → reset the pairing (with a backup read). In the database console the new key's mailbox is written and the old family's `f/<fid>` is gone. A reset that fails before the new key is stored leaves the old mailbox as it was (the node test covers it; a device cannot force that failure).
- [ ] **Signalling cleanup**: after a call, the `sig/<session>` nodes are gone in the database console on both sides. If the other side never reads the hang-up, the side that wrote it removes its own `callhangup` by itself about two slow poll cycles later. Write down the time. Leftovers from a killed app are removed at the next start (`remote:sigjournal`), when that can be made to happen.
- [ ] **Calls under the rest lock**: lock the tablet with the rest lock. Call it from a parent's phone (the phone's remote tab: "זה מכשיר של הורה" ticked) → it rings; its camera and microphone open only after the child accepts. Call it from a second family device that is NOT ticked as a parent → nothing rings, and the caller's answer is the refusal `locked`. Write down what each one showed.
- [ ] **Call refused during a peek**: start a peek on the tablet, then tap call on a phone for it. The phone shows "אי אפשר להתקשר בזמן שההצצה פעילה", and no ring reaches the tablet.
- [ ] **Clip sweep with no measured clock**: on a fresh install (or a device that has never reached the database), start the app: no clip in the "הצצות KidsPlayer" folder is deleted.
- [ ] **Privacy page**: the 1.3.1 paragraph in the "שינויים לאורך הזמן" list, in Hebrew and in English, reads correctly on a phone, and the deletion sentence matches what the device does.
- [ ] **Stream close (item 13)**: not reproducible on demand on a device; the node test covers it. Write a note only if a command is seen to wait for a stream's backoff.
- [ ] **PiP buttons (item 13c)**: the three buttons now name a non-exported receiver of this app. On a phone below Android 13 and on one at or above it, check that ⏮ ⏯ ⏭ in the PiP window still change the track or pause, and that the window still closes and reopens as before. Whether another app can reach the buttons is not checkable without adb: write down "not run" if that was not done.
- [ ] **PiP X (item 11)**: unchanged in code; the v1.3.0 checklist above covers it.

### Call end: the banner and the sound (29.12.2026, after v1.3.2) — device items (not run yet)

The suite proves the JS model: after every end path the room is idle, the banner is cleared, every track is
stopped and every peer link is closed; `sound.js` suspends its shared audio context once nothing sounds. Whether the
device's own indicator goes off is NOT proven by any test — these items decide it. Write down which end path ran,
whether the app was open or closed, and how long the indicator stayed on.

- [ ] **No tablet answers** (the note "השיחה בוטלה" appears): the green top banner ("מתקשר…") disappears with the note.
- [ ] **Same call:** the Android privacy indicator (the top-left pill with the camera and microphone icons) goes off within a few seconds. If it stays on, close the app and check again: still on → the cause is outside the app (write it down).
- [ ] **A connected call ends by the caller's hang-up, then by the callee's:** both banners clear, and the indicator goes off on both tablets.
- [ ] **After any call end:** a video played at once is heard (the output was released; the next sound resumes it).
- [ ] **A "find the tablet" siren that ends by itself, then a video:** the video is heard.

### Call ring while the app is closed (v1.3.2) — device items (not run yet)

Most items need the relay redeployed first (REMOTE_SETUP.md, "Updating an existing relay (v1.3.2)"). Write down
what each one showed; a failure is written here, not fixed on the spot.

- [ ] **Relay not redeployed**: with the old `wake-relay.gs`, call a closed tablet from a parent's phone. The phone
  shows the plain line ("נשלחה השכמה רגילה, בלי צליל שיחה…", which asks for the relay to be redeployed); the tablet
  shows its ordinary notification and no tune; the call is judged when the app opens, as before.
- [ ] **Closed app, screen off**: swipe the app away (or lock the screen with the app closed) and call from a parent's
  phone. The tablet rings with the tune within a few seconds, the notification "שיחה נכנסת" appears, and the sound
  stops by itself after 40 seconds.
- [ ] **Notifications refused (N1)**: on the tablet, switch the app's notifications off (Settings → Apps → KidsPlayer →
  Notifications), then call while the app is closed. The tune still plays at the tablet's own level (the ring does not check the
  permission), but no "שיחה נכנסת" notification and no full-screen call screen should appear. Write down what showed
  (REMOTE_CONTROL.md §14.5).
- [ ] **Hang-up while closed (N2, a known bound)**: call a closed tablet and hang up on the phone before the tablet's 40
  seconds are over. The wake carries no call id, so the tablet cannot know the call ended and the tune keeps sounding
  until its 40 seconds run out. Write down how long it sounded (REMOTE_CONTROL.md §14.5, "Known bound").
- [ ] **The level**: set the tablet's media volume to 30%, then call while it is closed. The ring is quieter than
  at 100%, and the tablet's own media volume is not changed afterwards.
- [ ] **Full-screen launch**: on Android 14 and later, with "Full screen notifications" allowed, the call opens the
  app over the lock screen. Without it, the notification appears as a heads-up notification and tapping it opens the
  app. Write down which one happened.
- [ ] **The app on the screen**: call while the app is open on the tablet. Only the app's own ring plays: no second,
  native melody.
- [ ] **The app takes the call**: while the native ring plays, the child taps the app's answer. The native ring stops
  at once, and the in-app ring does not double it.
- [ ] **Cancel**: the parent cancels while the tablet rings. Both melodies stop and the notification goes away.
- [ ] **Swipe during a ring**: swipe the app away during a ring. The melody stops and the notification goes away.
- [ ] **Calls switched off**: on the tablet, switch calls off (its remote tab, behind the parent code), then close the
  app and call the tablet from a parent's phone. Expected: no ring and no notification; the phone sends no wake (its
  last status said off); the call waits in the mailbox and ends without an answer. Write down what each side showed.
- [ ] **Lock, called from a device that is not a parent's (REMOTE_CONTROL.md §14.5, the lock windows)**: set a rest lock
  on the tablet (a short break is enough: the app enters it), swipe the app away while it is locked, and call the tablet
  from a second family device that is not ticked as a parent. Expected: nothing rings and no notification appears; the
  caller hears the `no-ack` line about 12 seconds after dialling (`background` when the caller's own app is hidden), and the call does not start. Write down what each side showed, and whether the tablet
  made any sound at all.
- [ ] **Lock, called from a parent's device**: the same lock, and this time the parent's phone calls. Expected: the
  tablet rings with the tune, under the lock, and the child can answer. Write down what the child saw.
- [ ] **A rest break that matures while the app is closed**: a rest break armed by a first video, the app closed before
  its deadline, then a call from a non-parent device after the deadline. Expected: the call is refused during the break's
  window (its deadline for its length) and rings once that window is over. Write down the times, and whether the app
  had pushed the break's window before it closed.
- [ ] **A folder or site lock set from the phone, app closed**: a lock until released, then a call from a non-parent
  device. Expected: refused until the parent releases the lock on the tablet. Write down when the call rang, if it did.
- [ ] **A parent's device**: call a closed parent's phone (or a second device marked as a parent). The phone is woken,
  and the call rings there. Write down what the phone showed.
- [ ] **A child's call to a closed tablet, with no lock (REMOTE_CONTROL.md §14.5, review B2)**: swipe the app away, make
  sure no lock is set, and call the tablet from a second family device that is not ticked as a parent. Expected: nothing
  rings, no notification appears, and no wake reaches the tablet. The caller hears the `no-ack` line about 12 seconds after
  dialling (the receipt wait; `background` when the caller's own app is hidden), and the call does not start. Write down what each side showed and how long the caller waited.
- [ ] **A child's call to a parent's phone (REMOTE_CONTROL.md §14.5, review B2)**: with the phone's app closed, call the
  ticked parent's phone from a second family device that is not ticked as a parent. Expected: the phone gets an ordinary
  notification, and no call tune plays on it. Write down what the phone showed.
- [ ] **Mute**: at media volume 0 the tablet is silent. This is a stated bound (REMOTE_CONTROL.md §14.5), not a
  defect; write down what the child saw.

- [ ] **A locked tablet places no call (REMOTE_CONTROL.md §14.5, the dial lock)**: with a rest break entered on the tablet
  (or a folder lock set), press a sibling's name in the call picker, if the call button can be reached under the lock (if it cannot, write that down: the rule is then checked by the test alone). Expected: a toast "לא בוצע — המכשיר נעול כרגע", and nothing
  rings on the sibling. Release the lock and call again: the call rings. Write down what each side showed.
- [ ] **The rest edge while a countdown runs (REMOTE_CONTROL.md §14.5, the rest edge)**: a call up before a rest break is
  armed stays up at the arming; a call started during the countdown stays up while it counts down, and the tablet leaves it at the
  break's own start (within about 5 seconds, the lock ticker's interval), and the other device sees the tablet leave. Write down the times and what each side showed; the sentence the tablet should show, if it shows one, is "השיחה נסגרה — המכשיר במנוחה".

### Per-profile video-calls switch (v1.3.2) — device items (not run yet)

REMOTE_CONTROL.md §14.4 ("The profile's own switch"). Write down what each side showed; a failure is written here, not
fixed on the spot.

- [ ] **The switch on the parent screen**: open the parent screen on a profile that existed before v1.3.2. The row
  "לאפשר שיחות וידאו" is ON, the owner line names the profile, and the hint names "שיחות וידאו במכשיר הזה".
- [ ] **OFF hides the button**: switch the profile OFF, then leave and enter its home screen. The call button is gone.
  Switch it ON again: the button returns.
- [ ] **A ring to an OFF profile**: the tablet's profile OFF, the app on the screen with that profile, a call from a
  parent's phone. Expected: the tablet does not ring; the caller reads "השיחה נדחתה".
- [ ] **A call that is up when the switch goes OFF**: call between the tablet and a parent's phone, and while the call is
  live switch the tablet's profile OFF (parent code). Expected: the tablet's call ends at once with "השיחות כבויות לפרופיל
  הזה כרגע"; the phone reads the end as "הצד השני יצא מהשיחה".
- [ ] **The picker**: two profiles on the tablet, one OFF, no profile open (the picker on the screen). A call from a
  parent's phone is refused ("השיחה נדחתה") although the other profile is ON. Open the ON profile: the call is accepted.
- [ ] **The closed app**: one profile OFF, the app closed, a call from a parent's phone. Expected: no tune and no
  notification (the switch was pushed as OFF). Switch every profile ON (open the app once) and call again: it rings.
- [ ] **Sync**: switch the profile OFF on a parent's phone. The tablet follows after a Drive sync: its row shows OFF and
  its home button goes. Write down how long that took.
- [ ] **A deleted profile**: delete the OFF profile on the tablet. The other profile's calls work again at once, and a
  closed app rings again after its next start.
- [ ] **Not a device item**: an unreadable settings store, which reads as OFF (the code path is pinned by
  `call-app-wiring.test.mjs`; no device can show it without a broken store). A write that the store refuses (the box goes back and the line says so, B6)
  needs the same kind of failure and is pinned the same way.
- [ ] **The switch follows a change from another device (B5)**: the parent screen of a profile is open on the tablet, and
  the same profile's switch is turned OFF on a parent's phone. After the next Drive sync the open box goes OFF by itself,
  without leaving and entering the screen (REMOTE_CONTROL.md §14.4). Write down how long that took.

### Group call, the tray and the look (v1.3.2) — device items (not run yet)

Needs three or four devices with the app installed and the call switch on (REMOTE_CONTROL.md §14.4a).

- [ ] **Three devices**: A calls B (the 1:1 call as before). Inside the call, "הוספת מכשיר" opens the picker without the
  two members; pick C. C rings and C's child taps the answer; then C rings B (the roster) and B's child taps too; A and B see C's picture after the taps. Each
  picture shows its device name, and the layout is a side-by-side pair with two pictures and a 2×2 grid with three.
- [ ] **Four devices**: with four in the call the "הוספת מכשיר" button is gone from the tray; a fifth device's dial, if it
  is made from another device, says "החדר מלא — בשיחה יכולים להיות עד 4 מכשירים".
- [ ] **A parent mutes a member**: on the parent's device, the picture of member B shows "השתקה" on a live, unmuted
  tile only. Tap it: B's tray reads "מושתק", B's tile carries "מושתק" for everyone, and B's microphone is off.
  The parent cannot unmute B from the parent's side: the tile has no unmute button, and nothing is sent.
- [ ] **A muted child asks**: on B, "לבקש לדבר" shows only while muted. Tap it: the word "מבקש לדבר" shows on B's tile for
  every member; it clears by itself after about a minute or when B unmutes with its own tap.
- [ ] **Only the device's own tap unmutes**: B taps the microphone button and its microphone is back on for everyone.
- [ ] **The tray**: it is up when the call's screen opens and hides about 5 seconds after the last touch; a tap on a
  picture brings it back. It never shrinks the pictures.
- [ ] **The look sheet**: "מראה" opens "המראה בשיחה" with the tint, the corner emoji and the avatar groups (none, boys,
  girls). A symbol avatar replaces the camera picture on every member's screen; "אישה צנועה" is a drawing with no face.
  The look survives a restart of the app on that device.
- [ ] **BACK on the sheets**: with the look sheet or the add-a-device picker open, BACK closes the sheet and the call
  stays up; a second BACK hangs up.
- [ ] **A parent changes a child's look**: on the parent's phone, the child's card shows "המראה בשיחה". A filter or a symbol
  sent from it changes the child's picture at once, also inside a call that is up. Under a lock the phone says
  "המכשיר נעול כרגע" and the picture does not change. On a tablet older than 1.3.2 the card says "הגרסה במכשיר לא מכירה את הפקודה" (the answer `unsupported`, REMOTE_CONTROL.md §14.4a).
- [ ] **A rest break in a group call**: when one tablet's rest begins, only that tablet leaves; the others keep talking.
- [ ] **The quality sentence**: on a throttled line the child's bubble shows "הפיצ'ר לא זמין עכשיו, כי השיחה ירדה באיכות.
  כשהיא תתייצב, הוא יחזור." and the feature comes back when the line steadies. Write down what was shed first.
- [ ] **Not a device item (B7)**: the roster dial's gate answers only in the short moment between a ring and the roster it
  carries. It is covered by `callroom.test.mjs` (REMOTE_CONTROL.md §14.4a); no device check holds a switch in that moment
  on demand.
- [ ] **A parent's phone joins a call** (V5, REMOTE_CONTROL.md §14.4a): with a tablet and a child's second device in a call, add the parent's phone from the tray. Nothing opens on the tablet until its child taps the answer button: the card comes up first, and the camera and microphone open only after that tap. Write down whether the card came up before any picture, and the seconds from the child's tap to the first picture.
- [ ] **A child's device joins a call**: the joining device's child taps the answer button, and each member's child taps too (a child's ring is never accepted automatically). A parent's ring to a tablet that is not in the call also waits for its child's tap. Write down any member that showed no card.
- [ ] **A parent's ring into a full room** (four devices in the call): the dialing phone says "החדר מלא — בשיחה יכולים להיות עד 4 מכשירים", and no card or tap appears on the tablets.
- [ ] **Measure**: the CPU and battery of a four-device call for ten minutes on the weakest tablet (the encoders grow with
  the members; §14.4a's known bounds). Not measured: the face stickers and background blur are not built.

### Call quality (v1.3.2) — device items (not run yet)

The picture's quality policy (`callquality.js`, REMOTE_CONTROL.md §14.4a) was written from estimates: every threshold is
marked TUNE, and nothing has run on a device. Needs two devices on a call, and a way to make one line worse (a hotspot
moved away from the router, or a throttled connection).

- [ ] **The thresholds**: during a call on a home line, note the round-trip time and the packet loss the call reports
  (about every 2 seconds). A line at or below 250 ms and 2 % must hold full quality; one above 400 ms or 5 % must step
  down; one between the two holds its level. Change a TUNE constant only from these numbers, and name them in the change.
- [ ] **The steps on a real line**: a bad line steps the picture down one level after about 4 seconds (two bad samples),
  and up one level only after about 20 seconds of good ones (ten samples). A line that alternates between the bands must
  not make the picture flicker.
- [ ] **The shed order and the voice**: on a line made bad, the stickers go first, then the filter's drawing (the raw
  camera is sent), then the resolution and frame rate, then the bitrate. The voice is never shed: at the most shed level
  it is as clear as at full quality.
- [ ] **Not a device item**: the table of levels is a frozen product decision, pinned by `callquality.test.mjs` and
  `callquality-bounds.test.mjs`; no device check is needed for it.

### Profile add-ons switch and the device block (v1.4.0) — device items (not run yet)

Built and tested in node (REMOTE_CONTROL.md §14.4c); not run on a device. Check on the family's phone and on a tablet at 1.4.0 unless a step says otherwise.

1. **The switch in the parent settings.** Open the settings with the parent code. "תוספות לשיחות וידאו" sits right under "שיחות וידאו" and shows its owner. A profile that never wrote it shows it ON. Switch it OFF: the sentence under it says that this profile's video calls are plain calls. Switch it ON: the sentence says the add-ons work while "אפקטים בשיחות" on this device is on too.
2. **The room follows both switches.** With the device's "אפקטים בשיחות" ON and the profile's add-ons ON, a call shows the filters, the reactions and the quality bubble. Switch the profile's add-ons OFF (from the settings of this device, before the call), then call: the call is a plain call, the line "האפקטים כבויים לפי בחירת ההורה" appears where the effects controls were, and no reaction is sent. Switch the device's "אפקטים בשיחות" OFF on the phone's remote tab: the same result. Switch both back ON and the controls come back at the next call.
3. **The device block "מכשירים ושיחות" in the settings.** The selector's first choice is "המכשיר הזה", and the family's tablets appear by name once the remote engine is connected. For this device: the calls switch, the effects switch, and the location switch. Arming the location switch asks for the location permission once (Android's own dialog); refusing it leaves the switch OFF and says "לא הופעל: חסרה הרשאת מיקום במכשיר…".
4. **Another tablet's effects switch.** Select the other tablet: its effects switch shows the state that tablet reports. Pressing it sends the request; the box stays disabled until the tablet reports, and after 15 seconds without an answer it says "נשלח, אבל המכשיר לא אישר — שלחו שוב". The other tablet's calls and location switches are NOT changed from this phone, and the block says so in words.
5. **A tablet below 1.4.0.** The block names it in its version note, and its room does not read the profile's switch: check on a 1.3.3 tablet that the note names it and that its calls keep the effects of its own device switch.
6. **The family's STUN switch.** "שיחות מחוץ לבית (ניסיוני)" is in the block with its hint. Setting it saves and says "נשמר: שיחות מחוץ לבית דולקות במשפחה" (or "כבויות").

7. **The hints sit under their labels.** In the device block each row's label is on one line and its hint on the line under it, the add-ons switch included. (Before the v1.4.0 review the two ran together: "…במכשיר הזההפועלות…".)
8. **Release-all keeps this device's own OFF.** Switch "אפקטים בשיחות במכשיר הזה" OFF in the device block. Press "שחרור כל ההגבלות במכשיר הזה" on the tablet's remote tab (behind the parent code): the switch stays OFF and the picture stays plain. A phone's OFF (another phone's standing request) is released by the same press: the tablet's effects come back ON.
9. **A refusal names the switch that is OFF.** During a call on the tablet, with the profile's "תוספות לשיחות וידאו" OFF and this device's switch ON, a look sent from the phone is refused with "האפקטים כבויים לפרופיל הזה לפי בחירת ההורה", never with "במכשיר הזה".

### Collapsed device list (v1.4.3) — device items (first device run 01.01.2027; items not ticked one by one)

**Device run, 01.01.2027**: the maintainer updated the family's phone to v1.5.0 and reported that the collapsed list works. The report was general: it did not say which of the items below were tried, so none is ticked.

On the parent's phone, tab "שליטה מרחוק", with at least two children's devices in the family:

- [ ] Every device is one row: dot, name, one status line and "מחובר" / "לא מחובר" / "הורה". Connected devices are first, the parents' devices last.
- [ ] A press on a row opens that device's controls under the list; a press on another row closes the first; a second press on the open row closes it.
- [ ] Close a tablet's app while the tab is open: its dot and word change within about a minute, and NO row moves.
- [ ] Leave the tab and come back: the list is collapsed, and the tablet that went offline is now below the connected ones.
- [ ] Open a device, record a message with the camera button, come back from the camera app: the same device is still open and the recording is still chosen.
- [ ] Choose a recording, open another device: the first row says "📎 הקלטה ממתינה"; open it again and the recording is still chosen.
- [ ] A long device name is cut with "…" and the status word stays on the row (portrait, a narrow phone).
- [ ] With ONE child's device in the family, it is open when the tab comes on screen; after closing it by hand it stays closed for that visit.
- [ ] TV remote / keyboard: a row takes the focus and OK opens it.

### Call-effects switch (v1.3.2) — browser run (28.12.2026), then the device items (not run yet)

Needs the parent's phone and the child's tablet on the same family, the tablet on app 1.3.2 (a 1.3.1 tablet shows no
switch: REMOTE_CONTROL.md §14.4b), and the NEW database rules deployed (REMOTE_SETUP.md). Without the rules the phone's
write is refused and the card says so. A call is needed for the first items (REMOTE_CONTROL.md §14.4b).

**Browser run, 28.12.2026** — the two-origin rig on the dev server: a keyless copy of `www` taken before the B6 fix (below), the emulator under `/__rtdb`, a stubbed native bridge and a stubbed Drive. The family key was written into both devices' stores, so the backup's pairing was not run. What it showed:

- **Release on the tablet**: the stored value went from `'1'` to `'0'`, the phone's switch came back on, and a reload did not apply the released request again.
- **An OFF from the phone**: applied on the tablet (`want:fx`, `applied`), and the phone's receipt read "בוצע ✓✓".
- **A look while OFF**: refused on the tablet with `fx-off`; the phone's receipt read "מראה השיחה — לא בוצע — האפקטים כבויים במכשיר הזה לפי בחירת ההורה".
- **The screen dark** (simulated through the engine's screen flag, not a real screen): the request was held and not applied. The phone showed "נשלח ✓" with its switch disabled, and after 15 seconds "נשלח, אבל המכשיר לא אישר — שלחו שוב". Once the screen was back the request was applied once. The card should have said that the tablet waits for its screen, but it could not: the status carried no screen word. This is defect B6. It is fixed on the same day (REMOTE_CONTROL.md §14.4b) and pinned by the node test "after 15 s with the screen dark".
- **The line on the child's call screen**: `ui/callpanel.js` with the switch off shows "האפקטים כבויים לפי בחירת ההורה" in place of the effects, hides the chips, the reactions and the look button, and keeps the mute. With the switch on, the line is gone. The unread sentence renders too. This was a module-level render with a stub call, not a real call.

Not run in the browser: the self-check press, the group call's tray and look, a real call, any device, the live database, the native service.

- [ ] **The switch shows on a 1.3.2 tablet only**: the child's card, in the section "✨ המראה בשיחה", shows "אפקטים בשיחות"
  with the TABLET's state. On a 1.3.1 tablet the row is absent, and the note under the section says the tablet must be
  updated to 1.3.2 before it can be switched from here.
- [ ] **Off hides the tray, it does not grey it**: during a call on the tablet, the parent turns the switch off. Once the
  tablet reports it, the filter chips, the reactions, "מראה" and "בלי פילטר" are gone; an open look sheet closes; the
  microphone and "הוספת מכשיר" stay. The picture goes plain, and the call goes on.
- [ ] **No reaction is sent or shown while OFF**: a reaction tapped on the tablet does nothing, and nothing shows on the
  other device. A reaction tapped on the other device does not show on the tablet either (v1.4.0; before v1.4.0 it still showed). Check both ways: with the switch OFF, a tap on the other device shows nothing on the tablet; with it ON, it shows.
- [ ] **No quality line while OFF**: on a throttled line the tablet's bubble stays empty. No feature sentence appears on the child's tablet, and the switch speaks on its screen only in the line of the next item.
  Write down what the bubble showed if it did.
- [ ] **The line says why, while OFF**: during a call with the switch OFF, the child's screen shows "האפקטים כבויים לפי בחירת ההורה"
  in one line, where the filter chips and the reactions were. It stays up while the tray hides itself, reads well over the
  picture, and wraps rather than gets cut off on a narrow landscape tablet. With the switch ON the line is gone and the
  controls are back. The sentence for an OFF that no parent chose ("האפקטים כבויים כרגע, כי לא הצלחנו לקרוא את ההגדרה במכשיר") is
  longer and is not a device item: it appears only when the boot read of the switch fails, which cannot be caused on demand, and
  its rule is covered by the unit and wiring tests. If it is ever seen on the child's screen, check that it wraps like the other. The phone's refusal of a look under that OFF (`fx-unread`) needs the same failed read, so it is not a device item either.
- [ ] **A look sent while OFF is refused**: a filter sent from the phone answers "לא בוצע — האפקטים כבויים במכשיר הזה לפי
  בחירת ההורה", and the picture does not change. When the switch is on again the child's own look is back.
- [ ] **The phone shows the tablet's state, never its own request**: press the switch. The box stays where it was and the
  line reads "שולח…" until the tablet reports. Then the box shows the state the tablet reports, which may differ from what
  was pressed.
- [ ] **A tablet that is offline**: the switch is disabled, with "המכשיר לא מחובר — אי אפשר לשנות את האפקטים כרגע."
- [ ] **Survives a restart**: with the switch OFF, restart the tablet's app. The effects stay off, and the phone still
  shows OFF.
- [ ] **Screen off**: with the tablet's screen off (the permanent service on), a request waits and the tablet is woken
  once. After the screen comes on the switch changes and the phone shows the new state. Write down how long it took.
- [ ] **Release on the tablet**: in the tablet's parent tab, behind the code, press "שחרור כל ההגבלות במכשיר הזה". The
  effects are back on, the phone's line reads "שוחרר במכשיר עצמו, עם קוד ההורים", and after an app restart the released
  request is not applied again (the switch stays on). A release whose stored value cannot be written (B4,
  REMOTE_CONTROL.md §14.4b) is not a device item: no device check makes a write fail on demand, and its rule is covered by
  the unit and wiring tests.
- [ ] **A new request after a release**: the parent turns the switch off again from the phone. It is applied.
- [ ] **The 15-second line**: when the tablet is online but does not act on a request for more than 15 seconds, the card
  shows "נשלח, אבל המכשיר לא אישר — שלחו שוב". This is hard to produce on purpose; write down what the tablet did
  instead if the line never appears.
- [ ] **The line for a request held by a dark screen (B6)**: with the tablet's screen off (the permanent service on), send
  the switch's request from the phone and wait more than 15 seconds without waking the tablet. The card says "נשלח — המכשיר
  ימתין להדלקת המסך", not "נשלח, אבל המכשיר לא אישר — שלחו שוב". When the screen comes on, the switch changes. Write down
  what the card showed. Before 28.12.2026 the card said "send again" here (the browser run above): the status carried no screen word.
- [ ] **Calls are not affected**: with the switch OFF a call from the phone still rings, connects, and the mute still works.

### Self-check: sound, links and the copied report (v1.3.2) — device items (not run yet)

The remote tab's self-check (REMOTE_CONTROL.md §10.1) has one press for the database, device and link checks, which makes no sound and no wake, and two sound buttons behind a warning.
Write down what each one showed; a failure is written here, not fixed on the spot.

- [ ] **The press makes no sound**: with the volume audible, press "🔍 הרצת הבדיקה" on the tablet. Expected: no
  tune and no wake; the rows come in three groups, "מסד הנתונים", "המכשיר", "חיבורים", in that order, and the sound
  group is not run by this press.
- [ ] **The device rows match the tablet**: notifications, camera and microphone, device admin (off is ⚠️, not ❌),
  location (off is ➖ "אופציונלי"), the wake token, the battery (⚠️ below 15% and not charging), the app version.
- [ ] **The device check only reads**: set the media volume to 40% with the system's own slider, press the press, and
  the media volume stays at 40%. Write down both volumes; a change is a finding, not a pass.
- [ ] **The link rows**: Google Drive is ✅ when signed in and ⚠️ when not, with no sign-in prompt; the YouTube key is
  ✅ (➖ "אין מפתח" is normal in a build without one); the relay is ✅ "מוגדר" when its address and secret are saved.
  The YouTube line costs one unit per press, and a 403 is recorded in the app's key state as a real call would be.
- [ ] **Test ring**: press "🔔 צלצול ניסיון". Expected: the app's call tune for about four seconds, at the tablet's own media level,
  and the row "הצליל הופעל, האם נשמע?". Write down whether the child heard it.
- [ ] **Self-wake**: press "📳 העירה למכשיר עצמו", then leave the app with the home button. Expected: a notification appears
  within seconds. The row says "נשלחה, האם הופיעה התראה?" once the relay and Google accepted the request, so an accepted
  wake with no notification is a finding, not a pass. Write down when the notification came, if it did.
- [ ] **A refused wake names its reason**: when the relay refuses (the address or secret is wrong, or the wakes are too
  many), the row carries its own line, never the generic one. Write down which line was shown.
- [ ] **Copy and share**: before any press, "📋 העתקת הדוח" says "עדיין אין דוח" and sends nothing. After a press, copy the
  report and paste it into a note: it starts "KidsPlayer — בדיקה עצמית", has the time and the groups in order, and carries
  no address, secret, key, token or other address-like text. "📤 שיתוף הדוח" opens the share sheet with the same text.

### Volume without a ceiling (31.12.2026, unreleased) — device items (not run yet)

The parent sets the tablet's media volume once, from the phone ("קביעת העוצמה"); nothing holds it
afterwards, and the child changes it again with the tablet's own buttons. Each item is what the code
predicts; none has been seen on a device.

- [ ] **The buttons during a video call**: a call is up with a second device. Press the hardware
      volume-up and volume-down keys. Write down which level moved (the call's or the media's) and
      whether the system's volume bar showed.
- [ ] **The buttons outside a call**: with a video playing, press the keys. The media level moves
      up and down, the bar shows, and nothing pulls the level back.
- [ ] **A set from the phone, then the child's change**: from the phone's remote tab, "קביעת העוצמה"
      at 40%. The tablet reads 40%. Press the volume-up key: the level rises above 40%, and nothing
      returns it to 40% (the phone's status follows with its next report).
- [ ] **A low media level and the call ring**: set the tablet's media volume to 10%, then call the
      tablet while it is closed. The tune is quiet, and the tablet's media volume is not changed
      afterwards.
- [ ] **"מצא את הטאבלט" at a low level**: at 30%, press "find the tablet" on the phone. The siren
      sounds at full volume, and "מצאנו" puts 30% back.
- [ ] **Release on the tablet**: with dimming on and a rest lock set from the phone, parent screen →
      שליטה מרחוק → "שחרור כל ההגבלות במכשיר הזה" (behind the code). The rest lock and the dimming
      go; the volume stays where the child left it.

## Call bubble (device items, not run on a device)
Browser-checked on the dev server (the panel shown over the app, the app's own mount): the live screen shows the self-view,
the bubble and the red hang-up only; the status line is empty once live; the bubble opens the menu; the menu closes 5 s after
its last touch; a tap on the self-view closes it; a drag moves the self-view and keeps the menu open; typing keeps the menu up
and it closes within 5 s of leaving the input. A device must still show:
- [ ] **The corner and the drag**: the bubble and the red hang-up sit at the bottom-right on the tablet and on the phone, clear of
  the system gesture bar; the self-view can be dragged to every corner and stays whole on the screen.
- [ ] **The menu's timing**: a tap on the bubble opens the menu; it closes 5 s after the last touch, and a tap on a picture
  closes it at once.
- [ ] **The chat**: a line that arrives while the menu is closed puts the red dot on the bubble; opening the menu clears it.
- [ ] **Typing keeps the menu up**: the menu stays up while the chat line has the focus, however long the typing takes; once the line loses the focus, the menu closes within 5 s. Check the close with the keyboard shut by the Back key as well.
- [ ] **Hang-up from the bubble**: the red button ends the call from the closed screen, and the same call ends from the menu.
