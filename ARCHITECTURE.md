# ARCHITECTURE.md — module map, data model, and flows

> Testing: [docs/TESTING.md](docs/TESTING.md). Remote control: [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md) (design, as built) + [docs/REMOTE_SETUP.md](docs/REMOTE_SETUP.md). Release records: [docs/V1032.md](docs/V1032.md), [docs/V1026.md](docs/V1026.md), [docs/V1025.md](docs/V1025.md).

Companion to [CLAUDE.md](CLAUDE.md) (invariants) and [DEVELOPMENT.md](DEVELOPMENT.md)
(original architecture + overhaul addendum §14-§18). This file answers "where does X
live and how does data flow".

## Module map (www/js/)

| Module | Role | Depends on |
|---|---|---|
| `platform.js` | Capacitor shim: Preferences, HTTP (`httpRequest` never throws on status), Filesystem (DATA + EXTERNAL; `fileUriToPath` decodes the percent-encoded URI `writeFile` answers, v1.0.93), app lifecycle, back button, exitApp, share (`shareText`/`shareFile` answer `'locked'`/copy under the kiosk lock) and `copyText` (native ClipboardManager → async Clipboard API → execCommand, v1.0.93) | — |
| `util.js` | fnv1a, canonicalSheetKey/libraryIdFor, mapWithConcurrency | — |
| `csv.js` | RFC4180 parser (quoted Hebrew titles with commas survive) | — |
| `classify.js` | **THE safety boundary**: classifyLink, parseChannelRef, classifySourceRow (watch-link-wins; kind 'removed' for `# הוסר` rows), parseRemovalRow, stripTimeHints, classifyFromSharedText/classifyShared | — |
| `order.js` | sortKeyFor domains (channel=publishedAt / sheet=BASE+rowIndex / manual=above-all), compareForDisplay | — |
| `normalize.js` | normalizeTitle (Hebrew: niqqud/bidi/emoji), mergeVideoRecord (survivor policy); v1.0.94 `homeOf` (where a parked record lives), `settlePlacement` + `mergeVideoCopies` (which FOLDER a video lives in is last-deliberate-placement-wins by `placedAt` — the merge every cross-device path uses; legacy records without the stamp are untouched, and an unstamped copy competes as zero), `placeInto` (THE parking rule for a move — a parked record moves only `homeFolderId`) | — |
| `store.js` | legacy Preferences layer (profiles, oEmbed title, thumb candidates hq-first); re-exports classify. v1.0.25: the PIN moved OUT to settings.js. v1.0.25 also added the grow-only DELETED-PROFILE tombstones (`markProfileDeleted`, pure `mergeDeletedProfiles`) — without them a Drive pull unions a deleted profile straight back in | platform, classify |
| `recovery.js` | **the way back in when the parent forgets the PIN** (v1.0.26): request -> 24h wait -> new code. Needed because v1.0.25 put the PIN hash in the synced settings channel, so reinstalling now RESTORES a forgotten code. The timestamp is DEVICE-LOCAL (a test allows the key in this module only) and a live request is never restamped. The countdown banner on the CHILD'S HOME is the actual safeguard, not the delay. v1.0.26 also adds the DEVICE-CREDENTIAL fast path (`KidsNative.canDeviceAuth`/`deviceAuth`, androidx.biometric) chosen by pure `plan.planRecoveryRoute` — an existing request outranks it, and every native failure falls back to the wait | platform, plan, config |
| `settings.js` | **the SYNCED settings channel** (v1.0.25): `{account:{name:{v,at}}, profiles:{pid:{name:{v,at}}}}` in Preferences — the parent PIN (account-wide) plus per-child exit lock / share approval / continuous play. `at` is stamped INSIDE `putSetting`, never by callers. Pure `mergeSettingEntry`/`mergeSettings`: per-key LWW, exact ties resolve the SAFE way. Before it, the only value that crossed devices was `libraryChannels.autoApprove` | platform |
| `db.js` | IndexedDB I/O ONLY (no business logic) — see schema below; `dataVersion()` is a committed-write counter bumped inside `tx()` (v1.0.20 derived-state cache key); v1.0.94 `customFolderUsage` (key-only scan of the `cf:` slice — which folders videos are filed under), `recordsFiledUnder`, `listAllCustomFolders`; `placeVideos` (every move: `placeInto` applied to the record AS IT IS inside the write transaction, with an `accept` precondition re-check — never a snapshot written back), `updateCustomFolder` (a folder row changed as a patch on the live row; `touch:false` = housekeeping, e.g. the Drive refresh stamp, which must not bump `updatedAt`) | normalize |
| `migrate.js` | one-time resumable Preferences→IDB migration (never deletes the legacy blob) | platform, db, order, util |
| `plan.js` | PURE decisions — mostly sync, some home: planMutations (merge/dedupe/deny/route/caps), planGifts (baseline-12 / incremental), groupSinglesByChannel, `isLooseRecord` (the ⭐ loose-list boundary; renamed from isSheetBacked in v1.0.38), shouldRecordGiftBaseline, planGiftRunawayRepair, shouldFlattenHome (home-render rule), and the v1.0.24 parent-attention rules: attentionDot (blue=content / red=update), parentLandingTab + PARENT_TAB_IDS, pendingBulkAction (what a bulk button acts on), planChannelLogo (when to (re)fetch a channel avatar, API vs scrape); v1.0.25 `planSyncDispatch` (start/join/queue a sync — a forced caller may never ride a run that already read), `planEntryRefresh` (pull+force gates on home entry), `channelAddOutcome`, `planProfilePurge` (which scopes a deleted profile may erase — never a SHARED library); v1.0.26 `playlistVideoFolder` (a playlist video whose channel is subscribed unifies into the channel folder) and `planRejectedPurge` (the 30-day archive expiry); v1.0.38 `orphanSweepValve`, `coveredBySubscription`, `channelRowSubscription` + `manualVideoRecord` (ONE record shape for every add path), `deniedReAddPrompt`/`deniedRestorePrompt`, `linksImportConfirm`/`linksImportOutcome`/`linksExportOutcome`, `hebCount`, and the migration's `planSheetSunset`/`planSheetFold`/`SUNSET_DEADLINE` (⏳ delete with sunset.js) | normalize, order |
| `sync2.js` | the staged pipeline (below); `gcOrphans` / `removeSubscription` (v1.0.38 — the orphan sweep and the channel-removal path that replaced applySheetMirror) | linksfile, plan, yt, db, quota |
| `linksfile.js` | **the links file** (v1.0.38): the row grammar (`parseSourceRows`, moved here from sync2 — the sheet stage died, the grammar did not), `parseLinksFile` (parseCsv → parseSourceRows → classifySourceRow, so there is no second parser and no second safety boundary), `serializeLinksFile`/`canonicalLinkFor`/`linksFileHeader`/`linksFileName`; v1.0.93: `serializeLinksExport` (one profile = the single-profile file byte-for-byte, several = one `# ===== פרופיל: X =====` section each — a marker an older app's `# פרופיל:` regex never matches), `sectionNameOf`, sections in `parseLinksFile` (+ the deduplicated union), `matchSectionTargets` (section → profile by NAME), and a link always followed by ` ,` so it stays clickable in a chat; v1.3.0: `driveFolderExportPlan` — an imported Drive folder tree exports as ONE `drive/folders/<id>` line (re-imported by walking the folder again), unless the tree is HELD by a parked or deleted Drive file, and `parseSourceRows` reads folder lines into `folderRows`; plus the IDB glue `collectLinksExport`/`applyLinksPlan`. Pure half imports csv+classify only; consumed by app.js and (until the sunset) sunset.js | csv, classify, order, store, plan |
| `yt.js` | Data API client: handle resolution (cached forever + HTML-scrape fallback), channels.list batched, playlistItems backfill, videos.list titles, RSS fetch, quota ledger | platform, keys, db, quota |
| `quota.js` | batchIds, quotaCostFor, planChannelFetch truth table, playlist-id derivation: `UU` uploads / `UULF` long-form ("Videos" tab) / `UUSH` Shorts | — |
| `ytrss.js` | pure keyless parsers (never throw): Atom feed (incl. Short/live detection from the entry's alternate-link form) + channel-page logo extractor | — |
| `ytsearch.js` | **the parent's KEYLESS YouTube search + in-result browsing** (v1.0.33): pure parsers over the youtubei search AND browse endpoints (0 quota, no API key — ANY youtubei literal is guard-pinned to this one module) — videoRenderer/channelRenderer/lockup/officialCard (header-anchored), a channel's Videos tab / a playlist's contents, Shorts + RD-mix filtered, continuation shapes for both (an unparsable CONTINUATION = end-of-list, never the 'parse' alarm); suggestion parser (`oe=utf-8` load-bearing for Hebrew); pinned `searchMessage` texts; thin POST via `platform.httpPostJson` | platform |
| `keys.js` / `keys.local.js` | API-key resolution; keys.local is GITIGNORED, ships in APK via cap copy | — |
| `gauth.js` | KidsGoogleAuth JS side; access token in memory only (~55min) | — |
| `plan.js` (v1.0.56 additions) | the containment lock's pure half: `evalContainment` (device-local mode/folder/until → active|expired, and a corrupted value fails OPEN), `containmentChrome` (what the child loses, per mode — containment's half ONLY, OR-ed with the kiosk by the caller), `normalizeLockMinutes` (0 = until released, so the unset check precedes the coercion), `containConfirmText`, `containCountdownLabel` | normalize, order |
| `folderart.js` | **candidate PICTURES for a parent-created folder** (v1.0.56), searched by its name. Pure URL builders + TOTAL parsers, imports platform alone, and an invariant bans it from writing anything: it may only PROPOSE — the parent chooses, which is the whole safety model for an image search on a child's tablet. Wikimedia Commons leads and Openverse tops up, on a MEASUREMENT (Commons resolves Hebrew concepts; Openverse matched only Hebrew archive metadata) | platform |
| `gdrivepub.js` | **PUBLIC Drive metadata + folder listing** (v1.0.56) — the name/mimeType/size of a file a parent shared "anyone with the link", so a Drive mp3 gets a real caption and is known to be AUDIO. ONE module by rule (the ytsearch precedent): every keyed `drive/v3` call lives here, it never imports gauth, and it never sends an Authorization header — the app's only OAuth scope is `drive.file`, which cannot read a parent's own files and must never grow. Keyed `files.get`/`files.list` first, the public `/view` and `embeddedfolderview` pages scraped second; every parser TOTAL — an error envelope or a sign-in page answers null, never a caption and never an "empty folder". ⚠️ MEASURED: both keyed methods answer 403 `API_KEY_SERVICE_BLOCKED` with a YouTube-restricted key, so the keyless door is the live path until an operator widens the key; one refusal sets a session memo that skips the dead attempt | platform, keys |
| `sunset.js` | ⏳ **DELETE AFTER 2026-09-10** (`test/sunset.test.mjs` fails on that date and carries the checklist). The one-time migration off the Google-Sheets sources list: `runSheetSunset` (every profile, silent, 3 attempts across launches), `readFinalSheet` + `interpretSheetResponse` + the id/gid extractors (lifted out of the deleted sheetwrite.js), and exactly ONE Drive `files.delete` — a FILE id, never the folder | platform, gauth, csv, linksfile, plan, store, yt, db |
| `drive.js` | Drive DB per-LIBRARY: serializeDb/parseDb/mergeDbFiles (pure CRDT), `interpretDriveDoc`/`interpretDriveList`/`decidePush` (an unreadable remote NEVER writes), `stripPerDeviceChannel`/`mergeChannelForApply`, `mergeLibraryChannel` (autoApprove converges; tie → still-requires-approval) + push/pull I/O; v1.0.94: `serializeDb` CARRIES `customFolders`/`deletedCustomFolders` (it never did — the root cause of folders that existed on one device only) and strips `localUsedAt`; `newerRemoteRows` (a pull writes a remote row only if it wins the collection's own merge — subscriptions, websites, folders); `mergeCustomFolder` lets a real row beat a rebuilt placeholder; `travellingFolderRows` (a rebuilt placeholder and the per-device `driveSyncedAt` never leave the device) + `customFolderForApply` (the apply keeps this device's stamp and never inherits `placeholder`) | platform, gauth, normalize, db, csv |
| `snapshot.js` | full-state export/import (import re-classifies EVERYTHING) | classify, normalize, order, db |
| `share.js` | share-intent JS side: listener→drain→queue; v1.0.7 interactive PIN+confirm flow (videos AND channels) with silent-pending fallback; v1.0.23 optional profileChooser (asked only when profiles have DIFFERENT scopes; the drain path passes alreadyRouted and never asks) | classify, normalize, order, platform, db |
| `search.js` | PURE home-search ranking: normalized exact/starts/word/substring tiers | normalize |
| `dataver.js` | one-shot data migrations after an app update (meta dataVersion; pure pendingSteps) | db, store, plan (dynamic) |
| `links.js` | CONFIG ONLY (v1.0.15): every external address — donation links, contact mail, public site, update repo. Consumers: donate.js, update.js, app.js | — |
| `spatial.js` | PURE TV D-pad geometry: pickNextIndex / pickFirstIndex (no wrap, drift penalty) | — |
| `playerlogic.js` | PURE player decisions (player.js is untestable DOM): clampSeek, fractionFromX, progressPct, shouldFinishNearEnd, tvKeyIntent; v1.0.25 `planAutoplay` (continuous play: next/retry/stop, never in 🎁, never into a wrapped gift) + `nextInOrder`; v1.0.26 `previewEmbedUrl` (the parent's preview bubble — controls=1, mute=1, rel=0) | config |
| `ui/dpad.js` | Android TV focus manager (v1.0.9): spatial nav over the active view, watch-view player mode via player.handleTvKey | spatial, nav, modal, player |
| `update.js` | GitHub-releases updater: compareVersions, checkForUpdate (throttled; honors `update.skip` on silent checks), downloadAndInstall (size-verified) | platform |
| `wake.js` | ref-counted keep-screen-on (KidsNative → KeepAwake → wakeLock → noop) | — |
| `player.js` | YT IFrame + `<video>` engines, shared HUD state machine, loadVideoById reuse path | media, classify, config, wake |
| `media.js` | Drive URL normalize, stream→download-cache, captureFrame | platform, store |
| `nav.js` | explicit view stack, hardware-back precedence (fullscreen→modal→view→pop→swallow), scroll restore | ui/modal |
| `ui/*` | modal (confirmKid/alertKid), pager, tiles (in app.js currently), confetti (CSS), sound (WebAudio synth), loading (4 scenes) | — |
| `app.js` | boot + all views (connect/profiles/folders home/folder/watch/pin/parent) + launch update prompt + attention dots + wiring — the candidate for a future views/ split | everything above |
| `pin.js` | PBKDF2-HMAC-SHA256 parent PIN (v1.3.0: a `p2:` record with a salt and 200 000 iterations; a legacy unsalted record is rewritten on its next successful check). v1.0.25: the hash lives in the SYNCED settings channel, so one family code opens the parent screen on every device; an existing Preferences hash is lifted across on first read (the other settings deliberately do NOT migrate) | platform, settings |

### Remote control (v1.2.0) — its own lane

Full design, threat model and command catalog: [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md).
The lane is deliberately separate from the Drive/sync lane above: Drive carries the library
(and the family key, as one more synced account setting); Firebase carries signals only.

| Module | Role | Depends on |
|---|---|---|
| `remotelogic.js` | **every pure decision of the feature**: ids and `remotePaths`, the payload makers/readers (`makeCommand`/`readCommand`, `makeWant`/`readWant`, lease, ack, registry, status — a reader re-normalizes everything, a sender's word is never taken), `commandVerdict`/`noteCommand` (TTL, future tolerance, the handled-ids list and the replay floor), `wantVerdict`, `lockPlan`/`containPlan`/`evalRemoteLock`, `commandGate` (what the SCREEN allows), `enablePlan`, `statusPublishPlan`, `transportMode`/`backoffMs`, `createSseParser`/`applyDbEvent`, the small decisions the tablet's handlers are built on (`transportPlan` — a parent's pause under a card, `cardHoldPlan` — every card pauses a playing video, `overlayResume`/`siteReturnPlan` — what comes back when the last card goes, `remoteLockStarted`/`armedAfterRest` — "the tablet rested", `ringLeftover` — the level a siren that never ended still owes, put back only downward, `fixedVolumeRefuses`, `dimLevel`, `failureCode` — a handler's word is never an answer by itself), the catalogs (`COMMANDS`, `WANTS`, `ACK_CODES`) and every Hebrew sentence the tab shows (`linkText`, `wantText`, …). Node-tested end to end | — (imports nothing) |
| `remotecrypto.js` | the family key (`newFamilyKey`/`isFamilyKey`), HKDF derivation of the mailbox address + a non-extractable AES-256-GCM key (`deriveFamily`), `seal`/`open` (AAD = the node's identity; `open` answers `undefined` for anything that is not the family's and never throws; a short plaintext is padded to a 256-byte bucket so a ciphertext's LENGTH does not name the button that was pressed). WebCrypto only — no fallback cipher | — (imports nothing) |
| `rtdb.js` | Firebase Realtime Database over the WebView's own `fetch`: REST (`get`/`put`/`patch`/`remove`, real verbs with a sticky POST-override fallback — for a write the network refused and, rarely, for one that timed out; 6s timeout; a non-JSON 200 is an error; a body is read up to a ceiling and no further — `overflow`), `serverTime` (the `{".sv":"timestamp"}` clock probe), `stream` (one SSE connection with a connect timeout and a staleness watchdog; the reconnect/backoff/poll-fallback policy lives in the engine), `normalizeDbUrl`, and `typedDbUrl` — what a TYPED address asks for (a blank field, also one holding only spaces, is "back to the build's own"; anything else must be a usable address). No SDK | remotelogic (3 constants + the parser) |
| `remote.js` | **the engine** — `createRemote(deps)`: one instance plays both parts (controlled device: inbox subscription → open → judge → run → receipt, status only while leased; parent: `pub` subscription, leases, `send`/`setWant`, the outbox for desired states). EVERYTHING it touches is injected (database client, store, key reader, the wall clock AND a monotonic one, timers, the app's handlers), which is what lets `test/remote.test.mjs` run two engines against the emulator with the real transport and cipher. Its standing rules: nothing is judged, answered or announced before THIS session measured the server's clock; a receipt is owed (on disk) until it is written, once; a standing request is written one at a time per node, after a look at what is there; a device's card and status only move forward, measured against the newest stamp ever seen (never against what happens to be held); `watch()` / `unwatch()` are settled in the order they were asked — the last call wins; a mailbox too large to read is a flood, said and thinned, never retried every five seconds. Persists `remote:state`, `remote:audit` and (v1.3.1) `remote:sigjournal`, which lists the signalling nodes this device wrote until their removal is confirmed — ids, stamps, codes and a 16-hex tag of the address, never the key | remotelogic, remotecrypto |
| `remotehost.js` | the ONE place that builds the engine and feeds it the app: resolves the database address (the family's synced `remoteDbUrl` → the build's `keys.remoteDbUrl()`), reads the key and the dedup windows from settings.js, re-reads them when a settings write lands (`onSettingsWritten`), and owns `enableRemote` / `rotateRemoteKey` / `disableRemote` (each pulls the backup FIRST through an injected hook, so a second device adopts the family's key instead of minting its own). Since v1.3.0 it also puts this device's FCM token into its sealed card (`cardFcm`) and wraps the engine's `send` with the wake (`wakeFirst`: a wake, when `wakePlan` says so, then the command — always). Since v1.3.1, `build()` fails closed, sweeps the signalling journal once per process (`sweepSignalling`), and a key rotation stores the new key before it empties the old mailbox (`wipeFamily(previousKey)`) | remote, rtdb, remotecrypto, remotelogic, settings, platform, keys, wakeclient, wakesettings; `update.js` dynamically |
| `devicesettingslogic.js` | **the pure rules of the parent settings' device block** (v1.4.0, REMOTE_CONTROL.md §14.4c): the selector's own value (`SELF_CHOICE`), which tablets it offers and in what order (`tabletChoices`), another tablet's effects switch (`tabletFxView`, the remote tab's own rules), the version note for tablets below 1.4.0 (`addonsVersionNote`), and every sentence the block shows after a press (`callsResultLine`, `locResultLine`, `selfFxResultLine`, `selfFxUnreadLine`, `tabletFxSendLine`, `tabletOnlyLine`, `familyStunLine`). Node-tested | remotelogic |
| `ui/settingsdevices.js` | **the device block of the parent settings** (v1.4.0, `#settings-devices`): `mountSettingsDevices(root, deps)`, mounted once by `initRemote`. It paints what `devicesettingslogic.js` decides. It sends two things and nothing else: THIS device's switches, through the doors app.js hands in (calls, effects, location, the family's STUN switch), and another tablet's effects switch as the standing request `fx` (`setWant`). It adds no catalog verb and paints no HTML. Only app.js imports it | devicesettingslogic, remotelogic, ui/dom |
| `orderlogic.js` | **the pure rules of the parent's "תיקיות וסדר" tab** (v1.5.0, docs/V150.md): a row's position (`folderPos` / `channelPos` — the stored `pos`, or one derived from `order` that reproduces the pre-1.5.0 home), the validated tree (`orderNodes`, `flattenOrder`, `folderTreeRows` — the rows the folder lock, the search scope and the sweep walk), the nesting rules (`canNest`, `MAX_FOLDER_DEPTH`), a move as ONE row write (`planMove`, `planStep`, `dropTarget`), the bulk-delete plan and its words (`planBulkDelete`), the child's home tiles in order (`settleHomeTiles`) and `KEEP_FOLDER_BORN` | nothing |
| `ui/orderpanel.js` | **the "תיקיות וסדר" tab** (v1.5.0, `#panel-order`): `mountOrderPanel(host, deps)`, mounted once by app.js. One list of every folder row and subscription in the child's order; drag from the handle only, ↑ / ↓ / "העברה" buttons for a TV remote, multi-select delete, rename, new folder. Reads and writes only through `deps` | `orderlogic.js`, `ui/dom.js` |
| `ui/dom.js` | the DOM helpers the parent tab and the device block share (v1.4.0, moved out of `ui/remotepanel.js`): `h` (text nodes only, never `innerHTML`), `setText`, `setMsg`, `msgLine`, `showIf`. Imports nothing | — (imports nothing) |
| `ui/remotepanel.js` | the parent tab ("שליטה מרחוק"): `mountRemotePanel(root, deps)`. Device cards are keyed by device id and patched in place (a repaint must not close what the parent opened or eat what they are typing); live only while the tab is on screen — that is what starts and stops the "watching" leases. Its DOM outlives a visit, so the answer to a press is taken off when the tab is left and the two advanced forms (the same-press windows, the family's database address) are read again when it comes back; the address form is read again mid-visit too, with every engine the host builds (it builds one only when the address changed), and an answer leaves with the section or the address it was given for; the address has two fields and ONE writer (`saveUrl`). The recorded message's flow lives here too (choose → `mediaSendRefusal` → upload → sweep → the sealed `media` command); the picker and the Drive door are HANDED to it (`deps.media`), so the tab itself names no input and makes no request. Since v1.3.0: per device, "locate" and "screen off"; the location history; THIS device's location switch and device-admin activation; and the wake box (the relay URL, "🎲 סוד חדש", save — a stored secret is never shown back). Each is handed in (`deps.location`, `deps.admin`, `deps.wake`) | remotehost, remotelogic, medialogic, locationlogic, wakesettings, db, search, ui/modal, ui/toast, ui/dom |
| `medialogic.js` | **the pure half of "a recorded message from the parent"**: what may be sent (`mediaAccept` — type judged by the file's own type, else its extension; 64 MB) and when (`mediaSendRefusal`), the name and tag a recording carries in Drive (`mediaMetadata` — `kpMsg`, never the backup's tags), the multipart ends, what each answer of Drive means (`readUploadResult` — a full Drive told from a rate limit by Drive's own reason; `readMediaInfo` → ok / absent / foreign / unreadable), the tablet's answers (`mediaRefusal`, `mediaFirstAnswer`), the card (`mediaCardView`, `mediaPhaseOn`, `mediaShownKind` — a clip whose picture cannot be decoded is a voice message, `mediaCardFocus`), the waits (`MEDIA_ANSWER_WAIT_MS`, `mediaTransferTimeoutMs`) and ⚠️ `retentionPlan` — the ONE function that names files to DELETE in the Drive that holds the family's backup, written so the backup cannot be named | — (imports nothing) |
| `drivemedia.js` | **the Drive door for recordings** — `makeDriveMedia(deps)` → `upload` / `info` / `download` (which a caller can give up: an `AbortSignal`) / `sweep`, over the WebView's own `fetch` (a recording is tens of megabytes; the native HTTP bridge would carry it as a base64 string). EVERYTHING is injected (fetch, a SILENT token, the ids it must never delete, clock, timers), so node drives this very module against an in-memory Drive. Nothing in it throws and nothing in it asks a person for anything: on the child's tablet a consent screen must never come up because a parent sent a video. One instance, built in `app.js` | medialogic |
| `peeklogic.js` | **the pure half of the overt peek** (v1.3.0): the clip's constants (two minutes, a chime every 30 s, 30 days, the sweep's cap), `judgePeek` (the tablet's refusals in their order: native, not-armed, not-foreground, peeking, covered, no-permission, ok), `indicatorPlan`, `readPeekValue` (the command's value, shape-checked), `newPeekSession` / `isPeekSession` (the `sig` session's shape), the clip's name, tag and folder metadata, `peekRetentionPlan` — the ONE function that names clips to DELETE, and only ones it can date and that are not the backup's — and `peekClipType` (MP4 or WebM, by its bytes), and the feedback's rules: the mark (`PEEK_CLIP`, `peekClipMark`, `readPeekClipMark`), the wait's numbers and verdict (`PEEK_WAIT_*`, `peekWaitVerdict`), the stored list (`readPeekWaits`, `peekWaitsText`), and the outcome notes' stored list (`PEEK_NOTE_KINDS`, `PEEK_NOTE_MAX`, `PEEK_NOTE_PREF`, `readPeekNotes`, `peekNotesText`) | — (imports nothing) |
| `calllogic.js` | **the pure rules of a video call** (v1.3.0, REMOTE_CONTROL.md §14.4): the signalling names (`CALL_OFFER` / `CALL_ANSWER` / `CALL_HANGUP`), the timers (`CALL_RING_MS` 40 s, `CALL_CONNECT_MS` 25 s, `CALL_MAX_MS` 1 h), the state machine (`nextCallState`), the callee's judgements (`judgeRing`, `judgeCancel`, `CALLEE_REFUSALS`), who can be called (`callableDevices`: the family's other devices, no TV box; `callCapableRecords`), the sentences (`endReasonText`, `callBannerText`) and the call log lines. v1.4.0: the profile's add-ons switch (`VIDEO_EFFECTS_KEY`, `profileEffectsRead` — every deciding profile must read ON, a parent's OFF beats an unread one, an empty list allows). Imports nothing. |
| `callsession.js` | the call's controller over injected I/O (`createCallSession(deps)`): the caller's dial and the callee's accept or decline, the timers, the hang-up reasons, the sealed `sig` values (written, read, and removed when the call ends), the lens and the peer through `media`, and the screen through `ui`. Node-tested (`callsession.test.mjs`). |
| `callstun.js` | the family's experiment switch for calls OUTSIDE the home network (v1.3.0, REMOTE_CONTROL.md §14.4), pure, imports nothing: `CALL_STUN_KEY` (the synced ACCOUNT setting `callStun`), `CALL_STUN_URL` (`stun:stun.cloudflare.com:3478`, the one server the experiment may use), `readCallStun` (exactly `'on'` is on), `callIceServers(stunOn)` (that server or none, a fresh list each call). `app.js` reads it into memory (`callStun`) and hands `callIceServers(callStun)` to `createCallMedia`; `peek.js` drops every server but STUN. |
| `callfx.js` | **what the OUTGOING picture of a call may show** (v1.3.2, §14.4): the five filters (`CALL_FILTERS`), a background tint (`CALL_TINTS` — no segmentation model, so no blur), an emoji overlay in a fixed corner (`CALL_OVERLAYS`) and a symbol-only avatar drawn in code that REPLACES the camera picture (`CALL_AVATARS` — no person, no portrait). The call-effects switch's pure rules: `effectsOffOf` (only the stored `'1'` is OFF), `fxOffAtBoot` / `fxUnreadAtBoot` (a boot read that did not answer is OFF and UNREAD), `effectiveLook` (the default look while OFF), `fxOffRefusalCode` (`fx-off` for a parent's OFF, `fx-unread` for an OFF nobody chose), `readLookValue`, and the canvas drawings `drawAvatar` / `drawTint` / `drawOverlay`. v1.4.0: `effectsNow` — ON only when the device's switch AND the profile's add-ons are both ON; an OFF is a parent's choice only when `unread` is an explicit `false` (REMOTE_CONTROL.md §14.4c). Imports nothing | — (imports nothing) |
| `callroomlogic.js` | **the pure rules of a GROUP call** (v1.3.2, §14.4): up to `ROOM_MAX` (4) devices, every device linked to every other (a mesh). `judgeJoin` (every ring waits for the child's tap, a member's included, V5 of 28.12.2026; a device in another call is busy; a member of a full room refuses), `canInvite`, `dialsFor` (the roster's peers, deduped by id), `makeRoster` / `readRoster` (the inviter's other live links, at most `ROSTER_MAX`), `readMuteState`, `readAsk` / `askOpen` (a request to speak, open for `ASK_MS`, 60 s), `roomBannerText`, `roomStateOf` (the most active pair). Imports nothing; every reader is total | — (imports nothing) |
| `callroom.js` | **the group call's controller** (v1.3.2): one pair controller (`callsession.js`) per device the room talks to. It decides only room-level things: who may join, who dials whom after a join (the caller's roster, sent again `ROSTER_TRIES` times), ONE camera for every pair (the first pair to open it opens it, the last to close closes it), the device's microphone (a parent's mute, this device's own mute, a request to speak; a remote unmute is never applied), the look and the quality bubble, and the rest break (it ends this device's pairs with the reason `rest`, and nothing else). Every effect is injected; `test/callroom.test.mjs` drives the room with fakes. It names no capture API and does not import `peek.js` (`app.js` builds the media) | callsession, calllogic, callfx, callroomlogic |
| `callquality.js` | **the quality policy of a call's OUTGOING picture** (v1.3.2, §14.4): `CALL_STATS_MS` (2 s), the thresholds (every one marked TUNE and not yet measured on a device), the shed order (the stickers first, then the filter's canvas drawing, then resolution and frame rate, then the bitrate — audio is never shed), and one-step hysteresis (down after `QUALITY_DOWN_SAMPLES` bad samples in a row, up after `QUALITY_UP_SAMPLES` good ones). `peek.js` reads the peer links' statistics and applies the level it is handed. Imports nothing | — (imports nothing) |
| `ui/callpanel.js` | the call's screen (`mountCallPanel(root, deps)`): the picker of callable devices (`showPicker`), the ringing and live screens (`showRing`, `showCall`, `hideCall`), the banner, the filter chips, the emoji reactions and (v1.3.2) the call-effects line `#call-fx-note`, which says why the effects are off. It paints only what the controller hands it. |
| `ui/peekbubble.js` | the parent's outcome note (REMOTE_CONTROL.md §14.2): `createPeekBubble(deps)`: one sticky element at the bottom of the screen, the newest three outcomes, kept on the phone until a tap (`load` and `save` injected); created once and never rebuilt by a repaint | remotelogic, peeklogic (the pure rules only) |
| `selfchecklogic.js` | **the pure rules of the device's self-check** (v1.3.2, §10): the groups (`SELF_CHECK_GROUPS` — database, device, links and sound (the press runs the first three and never a sound or a wake; sound runs only from its own buttons), `READ_ONLY_GROUPS` (device and links: the device check only reads, the links check spends one YouTube quota unit, and the database check writes and removes its own records), the judging of what the probes answered, `batteryReading` (low below `BATTERY_LOW_PCT` when not charging), and the report a parent copies or shares. Every line of the report is a fixed label plus a code from a table, never a probe's free text, so no token, key or address can reach it. Imports only `remotelogic.js` (`diagnoseLine`) | remotelogic |
| `selfcheck.js` | the REAL probes of the self-check (v1.3.2): `selfCheckProbes({ post, wakeSettings, now })` — the device's status, the notification and media permissions, the admin and location states, the FCM token, Drive's account id, the YouTube key's presence and check, the app's version, the relay's POST, and the two sound checks (a test ring and a wake of this device), which run only from their own buttons. It never shows or stores a token, a key or an address. Imported by `app.js` only | selfchecklogic, platform, drive, yt, update, wakeclient, ui/sound |
| `peek.js` | **the ONLY module that names a capture API** (v1.3.0): `createPeekCapture(deps)` (arm and disarm behind the parent code, start and stop a clip, the banner and the chime, the two-minute cap, the answer to the phone's offer, the seal and the upload of the clip) and `createPeekViewer(deps)` (the phone's half: the command, the sealed offer and answer, the picture). Everything it touches is injected; the capture guard in `remote-wiring.test.mjs` admits this file and no other | peeklogic |
| `peekwait.js` | **the phone's half of the peek's feedback** (REMOTE_CONTROL.md §14.2): `createPeekWait(deps)` → `begin` (the tablet accepted: the wait starts), `resume` (the stored waits are taken up once per process), `state` (the newest wait, for the live box), `open`. Reads the mark every 5 s on the monotonic clock, at most 10 s per look; settles ready, failed or expired (fifteen minutes of live time AND a read that found no mark); removes the mark; stores the waits in the device's preferences. Every I/O is injected; it names no capture API | peeklogic |
| `wakelogic.js` | **the pure rules of the wake** (v1.3.0, Phase 2, REMOTE_CONTROL.md §14.3): `wakeSecretShape` (32 lowercase hex), `wakeMessage` (`'wake\|' + token + '\|' + ts + '\|' + nonce`), `signWake` (HMAC-SHA256 with WebCrypto; resolves to null, never rejects), `newWakeNonce`, `buildWakeRequest` (https only, a `text/plain` body `{t, ts, n, m}` so no CORS preflight), `readWakeReply` (`ok`, or one of `bad`/`auth`/`replay`/`rate`/`gone`/`fcm`/`unavailable`), `WAKE_MAX_SKEW_MS`, `WAKE_TOKEN_MAX` | — (imports nothing) |
| `wakesettings.js` | the wake's two synced ACCOUNT settings, pure: `WAKE_URL_KEY` / `WAKE_SECRET_KEY`, `validWakeUrl` (exactly `https://script.google.com/macros/s/<id>/exec`), `validWakeSecret`, `newWakeSecret` (16 bytes the CALLER drew → 32 hex; the remote tab's "🎲 סוד חדש" passes `crypto.getRandomValues`), `readWakeSettings` (half a relay reads as none) | wakelogic |
| `wakeclient.js` | the phone's side of the wake: `wakePlan` (offline target, relay configured, token on the card, once per target per `WAKE_GAP_MS` = 60 s), `sendWake` (a fresh nonce per attempt, one `replay` retry, bounded by `WAKE_TIMEOUT_MS` = 8 s, never rejects; its one request goes through an injected `post`), `wakeText` (the parent's sentence per code) | wakelogic, wakesettings |
| `locationlogic.js` | **the pure rules of the on-demand location read** (v1.3.0, §14.3): `judgeLocate` (native → not-armed → not-foreground → no-permission), the point record and its file name (`kids-player-loc-<at>-<token>.kploc`, tag `kpLoc`), `useLastFix`, `locateRetentionPlan` (30 days by Drive's stamp, at most 25, never the backup's id), `historyRows`, `mapUrl` (https only), the banner text, the refusal sentences and `locateAckCode`, `encodePoint` / `decodePoint` | — (imports nothing) |
| `locationsession.js` | the location flows over injected I/O: `readLocationPoint` (judge → banner → native fix → seal → upload), `listLocationHistory` (list by tag → download → open → rows), `sweepLocationPoints` (the launch sweep). The fix comes only from the injected `readFix` (the native bridge in `app.js`), never a browser API | locationlogic |

What the feature added to existing modules: `keys.js` `remoteDbUrl()` (the build's database
address, from the same gitignored `keys.local.js`; NOT a secret), `settings.js`
`onSettingsWritten` (a write observer — local writes AND a peer's values applied by a pull)
and `getAllSettingsStrict` (a read that THROWS instead of answering `{}` — `putSetting`, the
Drive document and the parent gate are built on it: what could not be read is never taken
for empty), `pin.js` `pinGateMode` (unknown ⇒ the VERIFY pad, never SETUP),
`plan.js` `PARENT_TAB_IDS` gained `'remote'`, `platform.js` `deviceStatus` /
`setDeviceVolume` / `setScreenBrightness` / `speakText` / `stopSpeaking`
(never throw; a browser answers "unsupported"), `ui/sound.js` `playRing`/`stopRing`,
`ui/dpad.js` (a parent's card owns the TV remote while it is up — the top one of the stack),
`index.html` (the three cards, `#rc-media` < `#rc-msg` < `#rc-ring` — their order in the page
IS their stacking order — and the parent's two file inputs, one of which carries the page's
only `capture` attribute) and `app.js` — the handlers (`runRemoteCommand`, the four
`applyRemote*` wants, `remoteAppStatus`, `remoteLocalRelease`), the cards and what waits under
them (`remoteHoldVideo` / `remoteReleaseVideo` / `remoteVideoStarted` / `remoteVideoEnded`),
the recorded message's player (`remoteMedia`), the one `driveMedia` door — plus
`initRemote()`, which is started but never awaited at boot.

```
phone: tab button → remote.send / setWant ── seal(AAD = node) ──► PUT  f/<fid>/to/<tablet>/…
tablet: SSE on f/<fid>/to/<tablet> ─► open ─► commandVerdict / wantVerdict (server clock)
        ─► commandGate (what is on screen) ─► app.js handler ─► seal(receipt) ─► pub/ack/…
phone: SSE on f/<fid>/pub (only while the tab is open) ─► open ─► "בוצע ✓" / "לא בוצע — …"

a recorded message and an overt-peek clip (the only things of these features that touch Drive besides the key):
phone: a finished file ─► drivemedia.upload ─► the family's Drive (tag kpMsg) ─► sweep(older than a day)
tablet: a sealed clip (peek.js) ─► drivemedia.uploadClip ─► its own folder (tag kpPeek) ─► sweepClips(older than 30 days, at launch)
       └─ sealed `media` { file id, auto } ─► tablet: drivemedia.info (is it one of ours?) ─► download ─► card #rc-media
tablet: `locate` ─► judgeLocate ─► banner ─► KidsNative.locationRead ─► sealed point ─► drivemedia.uploadSealedFile (tag kpLoc) ─► sweep(older than 30 days, at launch)

the wake (Phase 2, v1.3.0):
phone: remote.send to an OFFLINE tablet ─► wakePlan ─► signed POST (native HTTP) ─► the family's Apps Script relay
       ─► FCM data {k:'wake'} ─► tablet: KidsMessagingService ─► notification (full-screen intent) ─► app opens ─► mailbox as usual
       (the command itself is sent right after, wake or no wake)
```

The wake relay, [tools/apps-script/wake-relay.gs](tools/apps-script/wake-relay.gs), runs in the
family's own Google account, not in the app: it checks the HMAC, the skew, a nonce cache and its
rate limits, and sends one FCM HTTP v1 message with a service account held in its Script
Properties. `test/wake-relay.test.mjs` runs it in node against stub Apps Script services.

Dev tooling: [tools/fake-rtdb.mjs](tools/fake-rtdb.mjs) is an in-process emulator of the
database that ENFORCES [firebase/database.rules.json](firebase/database.rules.json)'s tree (a
test proves the two agree); `npm run serve` mounts it at `/__rtdb`, so two browser tabs on
two ports can be a phone and a tablet (docs/TESTING.md §3).

Native (android/, canonical copies in native-reference/): `MainActivity.java`
(YouTube-nav blocking, real fullscreen, popups, share onNewIntent, the site-viewer
back/pause/resume hooks, and the volume keys (`dispatchKeyEvent` returns true only for a key the kiosk guard refuses, `keyGuardArmed` / `keyAllowedUnderGuard`, so the volume keys reach the system; the v1.2.0 volume-key gate was retired on 31.12.2026),
`KidsNativePlugin.java`
(keepAwake, share inbox, APK installer; v1.2.0: `getDeviceStatus`, `setVolume`,
`setVolumePolicy` (a ceiling + locked volume keys, v1.2.0) is retired on 31.12.2026, so `setVolume` is a one-time set;
ONE percent→step mapping (floor, never below one audible step for a
positive percent) shared by the setter and `currentVolumePercent` — `setBrightness` (this
window only, floored at 5%) and `speak`/`stopSpeaking`
(TextToSpeech, which is why the manifest gained a `<queries>` entry — and a second one for
the camera app that the parent's "צילום סרטון" hands over to — and no permission for that: the app
records nothing, it is given a finished file; the camera and microphone permissions declared since v1.3.0 serve `peek.js`, and CAMERA also gates
the camera-app button),
`GoogleAuthPlugin.java` (AuthorizationClient drive.file), `KidsWebPlugin.java` (v1.0.45 —
the restricted site viewer: the ONLY place a child's web navigation is enforced; see
[docs/WEBSITES.md](docs/WEBSITES.md)), and since v1.3.0 (Phase 2, docs/REMOTE_CONTROL.md
§14.3) `KidsMessagingService.java` (the wake's FCM receiver: acts only on data `k == 'wake'`,
posts a notification on channel `kp_wake` whose content and full-screen intent open
MainActivity; does anything only in a build carrying the gitignored `google-services.json`) and
`KidsAdminReceiver.java` + `res/xml/device_admin.xml` (a device admin with ONE policy,
`force-lock`, for `KidsNativePlugin.screenOff`); `KidsNativePlugin` also gained `adminStatus` /
`adminRequest` / `screenOff`, `locationPermission` / `locationRequest` / `locationRead` (the only
location read in the app), `fcmToken`, `notifyPermission`, and `closeDismissedPip` (the PiP
window's X closes the app; not verified on a device). `PlaybackService.java` (v1.0.63 — the app's
first service, and until v1.3.0 its only one: a mediaPlayback foreground service so the family's own audio/video keeps playing
when the app is backgrounded. It runs only while a parent has turned the per-profile
`bgPlay` setting on, knows nothing about folders or gifts — every playback decision stays
in JS — and its notification deliberately carries NO content intent, because tapping it
open would be a way out of a containment lock). `RemoteControlService.java` (v1.3.0 — the permanent service, REMOTE_CONTROL.md §8.2): a `specialUse` foreground service that keeps a controlled tablet's remote-control connection open with the screen off. `remotehost.syncService` starts it only from the foreground and stops it (`remoteQuit` and `MainActivity.onDestroy` stop it too); its notification is silent, low-importance and has no content or full-screen intent; a 25-second native beat calls `KidsNativePlugin.emitRemoteBeat` → `remoteBeat` → `engine.beat()`. It is `START_NOT_STICKY` and has no boot receiver. The same file's `postWake` posts the screen rule's wake (channel `kp_wake`, called by `KidsNativePlugin.remoteWake`); the FCM relay's wake is `KidsMessagingService`. `KidsNativePlugin` gained `startRemoteService` / `stopRemoteService` / `remoteWake` for it. `CallRingService.java` (v1.3.2 — the closed-app call ring, REMOTE_CONTROL.md §14.5; both copies are in the `native-reference/` set and byte-identical): `start(ctx, fromParent)` is the only ring of a closed app. `KidsMessagingService` calls it for a call's wake (`c: 'call'`; `p: 'parent'` is `fromParent`), and `KidsNativePlugin.remoteWake` calls it for a call that waits for the screen. It returns at once while the app is on the screen or while calls are switched off (`kp_call_switch`, pushed by `setCallRinging` at boot and on every change). Otherwise it plays the in-app tune (`CALL_RING_NOTES`, mirrored from the JS tune and pinned by `call-ring.test.mjs`) on the media stream at the tablet's own media level (no ceiling, no volume written), for 40 seconds, as a foreground service; if that start throws, it posts the wake notification instead (`RemoteControlService.postWake`). Under a lock it refuses a call that is not from a parent's device (`lockedAgainstCalls`, which reads the windows that `KidsNativePlugin.setCallLock` stores under `kp_call_switch`/`lockWindows`; a store it cannot read refuses, fail closed). The refusal is silent. `setLockWindows` leaves the stored windows as they were when the JSON is refused.
`release/android-release.gradle` = versioning + signing + play-services dep + `.dev` debug suffix.

## IndexedDB schema (`kidsplayer` v3)

| Store | keyPath | Notes |
|---|---|---|
| `videos` | `[scopeId, key]` | scopeId: `lib:p:<profileId>` (a profile's own library) or `prof:<profileId>` (personal). `lib:<fnv1a(sheetKey)>` is LEGACY and still load-bearing — pre-v1.0.38 families derived it from a sheet URL and several profiles may SHARE one; nothing can change a scope any more (moveScope is gone). Indexes: by_folder_sort `[scope,folder,sortKey]`, by_state, by_channel_title, by_key. Parked rows live in `'~pending'` / `'~rejected'` (normalize.PARKED) + `homeFolderId`; state is one of live|pending|rejected, and 'rejected' is NOT a deletion (v1.0.23). |
| `profileVideoState` | `[profileId, key]` | gift state per CHILD: `{giftRank}` XOR `{unwrappedAt}`. by_gift index is SPARSE (deleting giftRank removes from index → the "חדשים" folder is a pure range scan). v1.0.32: also the DEVICE-LOCAL playback position `{posSec,durSec,posAt}` — never serialized to Drive (`drive.serializeStateEntry`), preserved on apply (`mergeAppliedState`). |
| `channels` | `channelId` | global metadata + backfillCursor/backfillDone/lastRssCheckedAt |
| `libraryChannels` | `[libraryId, channelId]` | subscription + autoApprove toggle (+ `autoApproveSource`: `file`/`sheet`/`ui`/`default`). **This table IS the source list** since v1.0.38 (`kind:'playlist'` for a playlist). v1.0.32: `addedAt` orders the parent's folded list; `decidedAt` (stamped by the three-way dialog's real answers / the toggle / an explicit sheet flag) is what clears a row out of "ערוצים חדשים" (`plan.planChannelSections`). |
| `thumbs` | `id` | Blob cache (legacy migrated thumbs + captured frames); by_lastUsed for LRU. v1.0.32: also channel-logo BYTES (`logo:<channelId>` + `srcUrl` meta) — folders render offline; `touchThumbs` on use keeps them off the LRU. |
| `denylist` | `[scopeId, key]` | grow-only tombstones = durable deletion |
| `sources` | `profileId` | `{libraryId, shareIntent.requireApproval, defaultAutoApprove, caps…}`. `sheetUrl`/`sheetHash`/`sheetFolderId` are LEGACY fields the migration clears and never writes again — `libraryId` is the one field that must never change. |
| `meta` | `id` | migration flag, sync timestamps, handleMap, quota:<date>, drive:{dbFileId…}, gift baselines, dedupe reports |
| `opLog` | autoInc | mutation ops (deny/undeny/unwrap) for future merge use |
| `customFolders` | `[scopeId, folderId]` | v1.0.56 — parent-created folders, on the LIBRARY scope. METADATA ONLY (`{title, emoji, artThumbId, artSrcUrl, order, createdAt, updatedAt}`, plus `driveFolderId`/`driveRootId`/`driveSyncedAt` on a self-refilling Drive folder and, since v1.0.61, `parentFolderId` — a `cf:` id, or absent for a root); MEMBERSHIP is the video's own `folderId` (`cf:<id>`), which is why paging, parking, search and the watch-grid chain needed no new branch — and NESTING kept it that way: `pageAnyFolder`/`nextAfter` never learned about `parentFolderId`, the child tiles are concatenated by the renderer. No index (the `listSiteEntries` lesson); readers range the primary key. Deletion writes a tombstone FIRST into `meta['cfDel:<scope>']`. The picture rides the `thumbs` store as `cfart:<folderId>`. |
| `siteEntries` | `[scopeId, entryId]` | v1.0.45 — approved websites, on a PROFILE scope (`prof:<id>`). ONE store, two kinds: `kind:'shortcut'` `{url,title,iconUrl}` is what the CHILD sees as a tile; `kind:'rule'` `{display,host,port,segments[],allowExternal}` is where they may navigate and is NEVER shown. `by_scope` `[scopeId,order]`. Deletion writes a tombstone FIRST into `meta['siteDel:<scope>']`. Icons ride the `thumbs` store as `siteicon:<entryId>`. |

v1.0.56 adds `media:'audio'|'video'|null` to the video record (a direct link's extension, a
Drive file's fetched mimeType, or null = unknown — the player re-detects it at
`loadedmetadata` anyway) and `driveMetaTriedAt` (the sync's weekly retry stamp for records
that arrived without a name: a share, a links-file row).

Video record: `{scopeId,key,type,id,url,srcUrl,driveId,title,titleSource(api>rss>sheet>oembed),
normTitle,folderId,homeFolderId?,channelId,sortKey,publishedAt,rowIndex,origin(channel|sheet-row|
manual|share-intent|legacy),state(live|pending),addedAt,approvedAt,thumbId,thumbUrl,localPath,
mergedFrom?,updatedAt}` — ~400B, NO base64.

⚠️ **The upgrade handler is version-guarded** (`if (ev.oldVersion < N)`). It ran
unconditionally for the whole life of v1, which was harmless only while the version never
moved: an unguarded `createObjectStore` on an existing install throws `ConstraintError`,
aborts the version-change transaction, and the app cannot open its database at all.

## Sync pipeline (sync2.syncLibrary — one in-flight per profile)

```
hydrate (views read IDB directly — the ONLY thing on the critical path)
└─ background: ORPHAN GC (v1.0.38, UNCONDITIONAL — content whose channel nobody
   subscribes to any more, e.g. a peer's deletion arriving over the Drive doc; pure
   planOrphanGC + orphanSweepValve, which parks a sweep above max(10,5%) or one that
   would take everything) → channel meta batched (1 unit/50) → logo fetch/scrape
   → per channel planChannelFetch:
        rss (free, latest 15, etag) | backfill (resumable cursor, 40-page budget, quota soft-cap)
   → planMutations (PURE: key-merge, intra-channel title dedupe, deny drop, pending routing,
     caps; quarantine on first post-migration sync) → putVideos (chunked)
     ↳ pending routing runs BEFORE the two merge branches, and `settleCuration` keeps every
       merged record self-consistent (pending ⇒ parked in '~pending'; live ⇒ never parked).
       A merge must never be able to approve content — see the v1.0.22 invariant in CLAUDE.md.
   → titles for still-untitled loose links (videos.list 50/unit or oEmbed conc-6)
   → planProfileGifts (baseline newest-12 once per profile+library, then incremental)
   → meta bookkeeping → (drive.schedulePush if enabled)
```

Cross-device convergence (v1.0.22) is the OTHER half, and a separate cadence from the
derive pipeline above:

```
profile activation (⇒ every launch) / resume from background
   → app.maybePullDrive()  SILENT · best-effort · 60s throttle · one in-flight promise
                           skipped entirely unless meta['drive'].enabled
     → drive.pullDrive → readDbFile → mergeDbFiles(local, remote) → applyRemoteDoc
        ↳ every video passes settleCuration: a peer's approval lands REACHABLE, and a
          record still pending stays parked
        ↳ libraryChannels via mergeLibraryChannel (LWW on updatedAt; tie → the row that
          still requires approval), applied with preserveTimestamp so devices don't ping-pong
     → re-render only if db.dataVersion() moved
   → THEN sunset.runSheetSunset()  ⏳ v1.0.38, DELETE AFTER 2026-09-10 — the one-time
        migration off the Google-Sheets list, for EVERY profile (entryRefresh is per-active-
        profile, and a child nobody opens here must not keep a sheetUrl forever). Reads the
        sheet once, folds it in, forgets it (libraryId UNTOUCHED), deletes the file.
   → THEN syncLibrary (serialized — all three write the same video records; a detached
        .then() here was the v1.0.25 race)
```

**Why between the pull and the sync, and not in `dataver`:** dataver runs before any profile
is active, blocks boot behind an already-faded splash with no progress UI, and means "run
once" where this needs "three attempts across launches". After the pull, because a restored
profile's `sheetUrl` arrives there; before the sync, because the fold writes the records the
launch's forced pass then enriches.

## Player HUD state machine

States via one class `.hud-on` on `#player-wrap`: HIDDEN / VISIBLE(3s timer) / PINNED
(paused or dragging). `reveal()` is the single timer entry point. Any pointerdown in the
wrap (capture) records `wasVisible` then reveals. Shield pointerup: double-tap(<260ms)
= ±10s seek; single tap after 280ms = togglePlay ONLY IF wasVisible && center-50%.
⛶ + the seek bar live inside the wrap and are the ONLY pointer-interactive parts of the
HUD bar. 🏠 sits OUTSIDE the player in `.watch-top` (top-right; v1.0.2 user request) —
going home requires exiting fullscreen first. Tapping any video tile calls
`enterPlayerFullscreen()` synchronously inside the tap gesture (auto-fullscreen);
exiting fullscreen (back / ⛶) lands on the watch page. The app rotates freely
(no screenOrientation lock since v1.0.2); narrow-width CSS lives in the 560px media query.

## Cross-device Drive model (decision 20)

One Drive JSON file per Google account, tagged appProperties{kpApp} (searchable after
reinstall). Document: `{profiles, libraries:{<libId|profScope>: {sheetUrl, videos(no
localPath/thumbId), denylist, channels(no cursor), libraryChannels}}, profileState:{pid:
{key:{unwrappedAt|giftRank}}}, profileSources:{pid:{libraryId,sheetUrl,updatedAt}}}`. **v1.0.38: `libraryId` travels** — a restored profile's scope is derivable from nothing else, and without it a fresh device restoring a migrated family gets every record and no sources row (empty home, full database; pure `drive.resolveRestoredLibraryId` decides). profileSources
(v1.0.4, additive) lets a fresh device rebuild each restored profile's sources record —
without it a restored profile pointed at an empty `lib:p:` library. mergeDbFiles is
commutative+idempotent: video union by key via mergeVideoRecord, deny UNION (denied never
travels), LWW-by-updatedAt for profiles/channel toggles/profileSources, unwrappedAt=min.
Push: version-probe → merge-if-changed → PATCH (multipart/media with explicit
Content-Type). Pull (v1.0.4) also merges doc.profiles into the local Preferences list
(union by id, local wins) and applies unwrappedAt states for EVERY profile in the doc —
the first-launch connect screen (app.js `view-connect`, one-time via `gauth.introDone`)
rides this to restore a whole device.

## Update flow (F14)

`releases/latest` of UPDATE_REPO → pickApkAsset(`kids-player-<tag>.apk`) → numeric
compare vs App.getInfo().version → parent panel shows/downloads (EXTERNAL/updates/,
mkdir first, size check) → KidsNative.installApk (FileProvider `app_updates` path).
Launch check: +4s, 1h throttle (was 6h — a release published right after a device's
check stayed invisible for hours). Since v1.0.4 an available update PROMPTS (never over
watch/pin/parent/connect/loading): accept = PIN → what's-new → download. ONLY the
explicit "לא עכשיו" button writes `update.skip:<version>` (askKid distinguishes it from
a scrim-tap/back dismiss — an accidental dismiss re-offers on the next home entry;
field bug: a child's stray tap used to silence the prompt for the whole version). The
red gate dot and the About tab keep offering a skipped version. Same signing key or
Android refuses.
