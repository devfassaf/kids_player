# CLAUDE.md — kids_player

Child-safe, parent-curated YouTube/video player for a ~5-year-old on an Android tablet.
**Vanilla JS ES modules (NO framework, NO bundler) + Capacitor 6.** UI is RTL Hebrew
(`<html dir="rtl">`). `www/` is the whole app; `android/` is committed and carries
hand-maintained native code. Read [ARCHITECTURE.md](ARCHITECTURE.md) for the module map
and data model before touching sync/db/player code.

## Commands

```bash
npm run serve        # dev server http://localhost:5173 (fixed port, no-store, /__proxy CORS helper)
npm test             # node:test suite (2216 tests on 01.01.2027) — MUST stay green; pure logic only, no DOM
npm run apk          # cap copy + DEBUG apk, build only (nothing is installed) → package com.assaf.kidsplayer.dev (never collides with release)
npm run apk:release  # cap copy + SIGNED release apk (fails loudly if ~/.keystores/kids-player.properties missing)
npm run apk:verify   # apksigner — mandatory before publishing anything
```

Release/versioning/publishing: [PUBLISHING.md](PUBLISHING.md) + [INSTALL_AND_RELEASE.md](INSTALL_AND_RELEASE.md).
Version single source of truth = `package.json "version"` (gradle + JS derive from it).

## Hard invariants — breaking any of these is a regression

**Player ([www/js/player.js](www/js/player.js)):**
- `stop()` tears down and NEVER calls `onExit`; only `finish()` may (switching videos breaks otherwise).
- `setupHud()` binds `window` listeners — never run it twice without `teardown()`.
- The YouTube→YouTube reuse path (`loadVideoById`) must not recreate the iframe/HUD; it swaps the
  mutable `cb` so `finish()` never fires a stale `onExit`. Near-end poll guarded by
  `Date.now()-swapAt>1200 && currentTime>0.5`.
- `TAP_SINGLE_DELAY >= TAP_DOUBLE_MS` (config.js) or a slow double-tap both pauses AND seeks.
  The single-tap branch must ALSO `clearTimeout(tapTimer)` first: two taps in the 20ms gap
  between the two constants armed TWO toggles, so a deliberate double-tap paused and
  instantly resumed (v1.0.22).
- The pure decisions live in [playerlogic.js](www/js/playerlogic.js) (imports only config.js)
  and are node-tested — player.js itself is untestable DOM. **`clampSeek` on EVERY seek**
  (touch, drag and TV remote): an unclamped forward seek runs past the end, YouTube fires
  ENDED → `finish()` → `onExit`, so pressing ⏩ near the end EJECTED the child from the
  video. `shouldFinishNearEnd` also compares the player's REPORTED video id against the
  expected one — the wall-clock swap grace alone is a bet on network latency, and a slow
  `loadVideoById` made the poll read the previous video's tail.
- `pointercancel` MUST be bound next to `pointerup`: the seek bar sits in Android's bottom
  gesture inset, so the OS routinely steals the drag and no `pointerup` arrives. `dragging`
  then stayed true forever and every later pointermove anywhere seeked the video (v1.0.22).
- `loadYouTubeApi()` must be able to FAIL and be retried (onerror + timeout, and a rejected
  attempt is not cached). It used to cache a promise with no reject, so one offline tap left
  every YouTube video dead — black player, stale HUD, no status — until the app was killed.
- The YT `onError` timer is CANCELLABLE and re-checks `swapAt`. `reuse()` deliberately leaves
  `torn === false`, so video A's 400ms error timer used to destroy the iframe playing B.
- `playFile` takes the same `playSeq` token as `playYouTube`: `prepareStreamSrc` awaits a
  native bridge, and a tap during it detached the `<video>` while it kept decoding audio —
  two soundtracks that nothing could stop, because `current` no longer referenced it.
- A held TV-remote key must NOT scrub (`e.repeat` → reveal only). Android TV repeats at
  ~30/s and each event was a full ±10s seek: one second jumped ~4 minutes and could run
  past the end, ejecting the child.
- HUD bar CONTAINERS are `pointer-events:none` ALWAYS (only buttons/seek take events, only while
  `.hud-on`) — interactive bars swallow the center-tap/double-tap on small players.
- Tap model: hidden→tap only reveals; visible→center-50% tap toggles play. Paused pins the HUD.
  **A tap is a press that did not MOVE** (v1.0.52, `playerlogic.isTapGesture`, `TAP_SLOP_PX`):
  `onTap` fires on pointerup with no threshold, so a swipe releasing over the shield used to
  read as a tap and a center release PAUSED the video. And the shield is
  **`touch-action: pan-y`, NEVER `none`** — in LANDSCAPE the player is most of the viewport,
  so `none` meant the surface a finger naturally swipes could not scroll the page at all
  ("יוצאים ממסך מלא ואי אפשר לגלול", the bug v1.0.50/51 could not fix because the document
  COULD scroll, just not from there). Both invariant-pinned.
- A video that ENDS calls `leaveWatch()` (v1.0.16): exit fullscreen, then `nav.back()` —
  the child returns to the FOLDER / search results they came from, never unconditionally
  home (`goGallery()` there was the bug). Works after video→video switches too because
  `openWatch` uses `nav.replace` while watching, so the entry below stays the folder.
- The app runs in game-style IMMERSIVE mode always (v1.0.16, MainActivity
  `applyImmersive()` + re-applied in `onWindowFocusChanged`): system bars hidden,
  `BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE` reveals them on an edge swipe. CSS keeps a
  minimum top padding (`calc(16px + env(safe-area-inset-top))`) so content never hugs
  the bezel when the insets report 0.
- Auto-fullscreen on tile tap: `enterPlayerFullscreen()` runs SYNCHRONOUSLY inside the tap
  gesture (an await first may void the user activation). 🏠 lives OUTSIDE the player
  (`.watch-top`, top-right) — deliberate: home requires exiting fullscreen first (v1.0.2).
- The app rotates freely (no manifest screenOrientation since v1.0.2) — portrait tweaks live in
  the 560px media query; check both orientations when touching layout.

**Data ([www/js/db.js](www/js/db.js), [plan.js](www/js/plan.js), [sync2.js](www/js/sync2.js)):**
- `classifyLink` in [classify.js](www/js/classify.js) is THE safety boundary — every link entering
  storage passes through it, including snapshot import and share intents. Never bypass.
- `loadMergeIndex` returns FULL records. A partial projection silently strips type/id/url from
  merged records (real bug once).
- Pending records are PARKED in `folderId:'~pending'` (kid folder queries must never see them);
  approval restores `homeFolderId`.
- **THERE ARE THREE CURATION STATES, AND 'rejected' IS NOT A DELETION** (v1.0.23).
  `normalize.PARKED` names both parking slots (`~pending`, `~rejected`) — a record the child
  must not see is moved OUT of its real folder, because `by_folder_sort` has no state
  component and state alone would not hide it. `db.rejectPending` now PARKS instead of
  calling `deleteVideo`: the record survives, no tombstone is written, and the parent can
  pull it back from the rejected list (`db.restoreRejected` → pending). The old behaviour was
  unappealable — `deleteVideo` erased the row AND wrote a deny tombstone whose only undeny
  path is a sheet re-add, and a video inside a channel has no sheet row at all.
  `db.purgeRejected` ("מחק לצמיתות") is the ONLY destructive step and it is the old path:
  delete + tombstone, so it travels to every device. Neither soft-reject nor purge writes
  `# הוסר` sheet rows — a removal row denies the key everywhere forever (defeating restore),
  and bulk rows wreck the sheet (the same reason bulk reject-all never wrote them).
- **A REJECTION MUST SURVIVE EVERY LATER SYNC.** A channel video is re-offered by the RSS
  pass every 30 minutes and by every backfill page, so anything that forgets the rejection
  hands the child back exactly what the parent threw out. Two layers, both deliberate:
  `normalize.resolveCuration` (pure) decides curation for any two copies of one video — **the
  LATER parental decision wins**, `pending` is never a decision, and a tie resolves to
  `'rejected'` (hiding a wanted video is a complaint; showing a rejected one is a betrayal);
  and `plan.planMutations`' prior branch pins `prior.state` for pending/rejected. The pure
  helper is the mechanism — the plan.js line is a second layer and no test fails without it
  (its own comment says so; do not read it as load-bearing).
- `mergeVideoRecord` no longer promotes with "a live loser beats a pending survivor" — it
  delegates to `resolveCuration`, so a peer's stale `live` copy cannot revive a rejection
  that happened later on another device.
- **APPROVAL IS DECIDED BEFORE ANY MERGE, AND A MERGE MAY NEVER GRANT IT** (v1.0.22).
  `base.state` in `planMutations` defaulted to `'live'` and the `quarantine || !autoApprove`
  routing lived only in the brand-new branch at the bottom — so the titleTwin branch
  short-circuited past it with a spurious `'live'`, and `mergeVideoRecord` promotes a
  pending survivor when the LOSER is live. A channel added in the parent screen is
  `autoApprove:false`, so a same-titled twin arriving in the SAME run AUTO-APPROVED a video
  the parent had never seen: live in the child's folder with `approvedAt` still null. Found
  in the field on @rotemama4kids — its 109-video backfill contained exactly 2 such twins,
  and those 2 were the ONLY videos the child could see (the parent read that as "the app
  imported 2 videos"). Both merge branches now go through pure `settleCuration`, which also
  closes the mirror-image hole: `mergeVideoRecord` flips `state` but never `folderId`, so a
  legitimately promoted record used to stay parked in `'~pending'` — invisible in the child's
  folder AND absent from the approval queue. `settleCuration` lives in
  [normalize.js](www/js/normalize.js) next to the merge it repairs, because BOTH callers of
  that merge need it: `plan.planMutations` and `drive.applyRemoteDoc` — a peer's approval
  arriving over the Drive doc hits the identical promotion.
- **SHARED STATE TRAVELS BOTH WAYS** (v1.0.22). The app scheduled a PUSH on every mutation
  but called `pullDrive` from exactly three places — the first-launch Google connect,
  profile creation, and the enable-backup button. Neither app launch, nor profile entry, nor
  `syncLibrary`, nor the parent's 🔄 ever pulled, so an approval made on the phone reached
  Drive and SAT there: the tablet had no code path that read it, and one profile showed a
  different library on every device. `app.maybePullDrive()` now pulls on profile activation
  (which covers every launch — a launch ends in one) and on resume from the background.
  It is SILENT, best-effort, throttled (60s), and shares its in-flight promise so two
  callers cannot pop two pulls. It reports whether anything CHANGED via the
  `db.dataVersion()` write counter, so a render only happens when there is something new.
  **The pull and the sheet sync are SERIALIZED** (`pullThenSync`): both write the same video
  records, and interleaving them would let one clobber the other's merge.
- **`libraryChannels.updatedAt` IS STAMPED INSIDE `db.putLibraryChannel`**, not at the nine
  call sites (v1.0.22). That row carries `autoApprove` = "the parent approved this whole
  channel", and `drive.mergeLibraryChannel` resolves two devices by that timestamp. Nobody
  set it, so both sides compared `0 > 0`, the FIRST document won, and `merge(A,B)` answered
  `true` where `merge(B,A)` answered `false` — provably order-dependent, i.e. the documented
  commutativity invariant was false for this field. The suite missed it because the fixtures
  carry timestamps: **it pinned the fixture, not the production path.** On an exact tie
  (two legacy rows) the tie-break is the SAFE direction — the row still requiring approval
  wins — which is deterministic and can only ever ask for one extra confirmation.
  `drive.applyRemoteDoc` passes `preserveTimestamp`: restamping an applied remote record
  would make it instantly newer than the peer's and the two devices would ping-pong forever.
- Gift RANKS stay device-local on purpose (`drive.js` skips `giftRank`); only `unwrappedAt`
  converges, min-merged, so what a child opened stays open everywhere. Decision 2026-07-31:
  syncing `giftRank` is the exact path that once produced a runaway 🎁 folder needing a
  repair migration, and the child-visible benefit is small.
- **THE SOURCE OF TRUTH IS (SUBSCRIPTIONS, LOOSE VIDEOS); EVERYTHING ELSE IS DERIVED**
  (v1.0.38). `libraryChannels` rows ARE the source list; video records in the `'sheet'`
  folder are the individually added singles; both already travel in the Drive doc, which
  is why removing the Google-Sheets list added **0 bytes** to it. There is no second store
  and no mirror: nothing outside the app can add or delete content. See
  [docs/V1038.md](docs/V1038.md).
- Deletion = atomic delete + deny-list tombstone. Since v1.0.10 the deny-list is an
  LWW-element set: entries are never removed, only REVOKED (`removedAt >= at` = inert;
  `db.denyActive`, merge rule `drive.mergeDenyRecord` — later event wins, tie → revoked).
  **The revocation paths are now exactly two, and both are an explicit parental ANSWER**
  (v1.0.38): `plan.deniedReAddPrompt` when the parent re-adds one key by paste/search/
  share/import, and `app.offerDeniedRestore` for a channel's removed backlog. It must
  never be automatic — a parent who removed three bad videos must not get them back for
  re-pasting a link (the v1.0.23 rule). ⚠️ THIS WAS A LIVE HOLE, not a theoretical one:
  `addClassifiedRow` never consulted the deny set at all, so a re-pasted deleted video
  was written, shown to the child, and destroyed by the next pull
  (`drive.mergeDbFiles` deletes any video whose tombstone is active). The sheet's
  un-deny had been quietly repairing that.
- **NOTHING MIRRORS ANY MORE** (v1.0.38 deleted `planSheetMirror` + `applySheetMirror`).
  What the mirror also did — sweeping content whose channel nobody subscribes to — is now
  an UNCONDITIONAL sync stage (`sync2.gcOrphans`, pure `plan.planOrphanGC`), which is a
  bug fix: it only ever ran under `if (sheetParsed)`, so a sheet-less profile never swept,
  and a peer's channel deletion left its videos forever. `plan.orphanSweepValve` parks any
  sweep above max(10, 5%) or one that would take EVERYTHING (the v1.0.18 rule), because
  `deleteVideoRaw` writes no tombstone and a mass sweep churns against the Drive doc; a
  parked sweep is SAID in the sources tab, never left in a meta key nobody reads.
- **THE COMPLETE LIST OF THINGS THAT MAY DELETE A VIDEO RECORD**: the parent's explicit
  🗑️, `db.purgeRejected`, the 30-day rejected expiry, the migration's `# הוסר` rows,
  `db.purgeProfile`, and the orphan sweep. Adding to this list is a safety decision.
- `sortKey` depends only on the row's own ordinal/timestamps — appending never renumbers
  existing rows (test-pinned). `origin:'sheet-row'` survives as an ORDERING DOMAIN
  (`order.SHEET_BASE + rowIndex`, rendered DESC so the last line shows first); a links-file
  import writes it, which is why an imported list keeps its file order.
- `planMutations` twice over identical inputs ⇒ empty diff (the churn-free test is sacred).
- Gift state lives in `profileVideoState`, NOT on video records (siblings share libraries);
  `unwrappedAt` is forever (min-merged everywhere).
- **EVERY COLLECTION THE DOC MERGE KNOWS MUST BE CARRIED BY `drive.serializeDb`** (v1.0.94).
  `pushDrive` runs EVERY local document through `serializeDb` before it merges or uploads, and
  `serializeDb` is a WHITELIST: v1.0.56 taught `buildLocalDoc`, `mergeDbFiles` and
  `applyRemoteDoc` about custom folders and never added them there, so for five weeks no folder
  row and no folder tombstone reached Drive while every video did — and every device but the
  creator had songs filed under folders that did not exist. `test/folder-sync.test.mjs` pins
  the SHAPE (every key `mergeDbFiles` emits per library survives `serializeDb`), so the next
  collection cannot be forgotten silently. Device-local fields are on its strip list
  (`localPath`, `thumbId`, and since v1.0.94 `localUsedAt`; for folder rows the refresh
  throttle `driveSyncedAt`, ONE list shared with the apply side — `PER_DEVICE_FOLDER_FIELDS`).
  **A REBUILT PLACEHOLDER FOLDER NEVER LEAVES ITS DEVICE** (`drive.travellingFolderRows`): an app
  before v1.0.94 puts every remote folder row over its own regardless of age, so a device still
  holding the REAL row would have its name, tree and Drive link replaced by a guess.
- **WHICH FOLDER A VIDEO LIVES IN IS LAST-DELIBERATE-PLACEMENT-WINS** (v1.0.94, `placedAt`,
  pure `normalize.settlePlacement` via `mergeVideoCopies`, used by BOTH `mergeDbFiles` and
  `applyRemoteDoc`). `mergeVideoRecord` takes the folder from its survivor (the copy with a
  download, else the OLDER one; a tie keeps the local copy), so a move never reached another
  device and a folder deleted with "keep its videos" sent its tombstone everywhere while the
  peers' videos stayed filed under it. Every deliberate placement stamps `placedAt`: manual
  adds (`manualVideoRecord`), shares, Drive imports and re-files, `moveVideoToFolder`,
  `db.moveFolderVideos`, the orphan repair's move to "סרטונים נוספים". **Narrow on purpose**:
  when NEITHER copy carries the stamp (every channel video) the merge is untouched, and a copy
  WITHOUT the stamp competes as ZERO — it never beats one that has it, whatever its age (the
  first version let it compete with `addedAt`, and a later channel import on another device
  pulled a video out of the parent's own folder everywhere).
  **EVERY MOVE GOES THROUGH `db.placeVideos`**, which computes the fields with the ONE parking
  rule (`normalize.placeInto`: a parked record moves only `homeFolderId`) from the record AS IT
  IS inside the write transaction, and re-checks the caller's precondition there (`accept`). A
  move computed from a snapshot and written back whole reverts whatever landed in between — a
  pull, an approval, a REJECTION — and, stamped `placedAt: now`, wins on every device.
- **A FOLDER ROW IS CHANGED AS A PATCH ON THE LIVE ROW, AND HOUSEKEEPING IS NOT AN EDIT**
  (v1.0.94, `db.updateCustomFolder`). `{ ...snapshot, field }` writes from before a
  network-bound Drive walk reverted a rename made during it; and the refresh stamp
  (`driveSyncedAt`) is written with `touch: false` — stamping `updatedAt` for it let a refresh
  on one tablet beat a rename the parent had just made on another (last-writer-wins handed to
  housekeeping). Only the brand-new row may be put whole in `importDriveFolder` (count-pinned).
- **A PULL MAY NOT REVERT A NEWER ROW** (v1.0.94, `drive.newerRemoteRows`, all three apply
  plans — subscriptions, websites, folders). `pullDrive` applies the RAW remote document and
  the push is debounced by a minute, so a remote row is written only if it wins the
  collection's own merge against the local copy. **A rebuilt placeholder folder never beats a
  real one** (`mergeCustomFolder`), whatever the timestamps, and a real row applied over a
  placeholder never inherits `placeholder: true` (`drive.customFolderForApply`, which also keeps
  this device's own `driveSyncedAt`).
- **AN UNREADABLE DRIVE DOC IS NEVER AN EMPTY ONE** (v1.0.22, `drive.interpretDriveDoc` /
  `interpretDriveList` / `decidePush` — same pattern as `interpretSheetResponse`, and the
  same reason). `readDbFile` used to answer `null` for a 401, a network drop, a 200 + HTML
  sign-in page and a genuinely absent file alike; `mergeDbFiles(local, null)` returns
  `local`, so the "the remote changed since our last write, merge first" branch became a
  BLIND OVERWRITE of the very document it protected — one failed read and a fresh device
  PATCHed its empty doc over the family's whole library. **A version mismatch we could not
  read ABORTS** (`pendingPush` retries). Emptiness may come from exactly one input: a 404.
  A failed file SEARCH likewise must not read as "no backup" — that created a second db
  file permanently shadowing the real one.
- **PER-DEVICE CHANNEL PROGRESS TRAVELS NOWHERE**, in either direction, via ONE shared list
  (`drive.stripPerDeviceChannel` / `mergeChannelForApply`): cursors, `backfillDone`,
  `lastRssCheckedAt`, `playlistQueue`/`playlistsDone`, `noLongForm`. The serialize side used
  to omit `backfillDone`, and the apply side wrote a peer's record VERBATIM when the channel
  was new here — so a device inherited "finished" and only ever saw the ~15-video RSS window.
- A 401 INVALIDATES the cached token (`gauth.invalidateToken`, called from `drive.api`). The
  55-minute lifetime is our guess, not something `authorize()` returns, so a token revoked in
  the parent's account kept being handed out for up to an hour of failing I/O — which is the
  most likely real-world trigger for the overwrite above. `authorize()` is also shared between
  concurrent callers, so two taps cannot pop two system dialogs.
- `copyDenies` judges presence by the RECORD EXISTING, not by `loadDenySet` (which hides
  revoked entries), and carries the source row's own `at` (`db.denyRowToWrite`). Otherwise a
  revoked tombstone read as absent, was overwritten with `at: Date.now()`, lost its
  `removedAt`, won the Drive last-event comparison, and re-deleted the video on every device.
- `db.pageFolder` returns NOTHING for `limit <= 0`. The push used to precede the length
  check, so a zero limit yielded one row — and `pageAnyFolder` passes `limit - extras.length`,
  which is exactly 0 once absorbed singles fill a page (16 tiles on a 15-tile grid, the row
  repeated on page 2).
- **A PROFILE NAME IS UNIQUE PER GOOGLE ACCOUNT, NOT PER DEVICE** (v1.0.22). `createProfile`
  mints the id LOCALLY and BOTH merge paths union by id (`store.mergeProfileLists`,
  `drive.mergeDbFiles`) — the name is never compared — so two devices on one account could
  each create "נועם" and both would survive the sync. That is not cosmetic: `profileVideoState`
  is keyed by profileId (the child's 🎁 progress SPLITS), `prof:<id>` splits their personal
  videos, and a sheet-less profile gets `lib:p:<profileId>` — two whole libraries for one
  child, while the parent just sees two identical avatars. Creation therefore PULLS FROM
  DRIVE first (`pullDrive` already folds remote profiles in via `mergeRestoredProfiles`) and
  blocks with a distinct message via pure `store.profileNameConflict` → 'local'|'remote'|null.
  The pull is BEST-EFFORT: hard-blocking creation when Drive is unreachable would make the
  app unusable offline. That leaves one irreducible case — two devices offline at once —
  because with no server there is no coordination point; `store.duplicateProfileNames`
  reports it in the parent screen and the parent renames or deletes. Never auto-merge
  (irreversible: gift state + scopes) and never auto-rename behind their back.
- **A PROFILE'S `libraryId` IS IMMUTABLE** (decision 20, as of v1.0.38). `lib:p:<profileId>`
  for every profile created from now on; `prof:<id>` stays the personal scope. A legacy
  `lib:<fnv1a(sheetKey)>` is kept EXACTLY as it is — pre-v1.0.38 families derived it from a
  sheet URL and several profiles may SHARE one, so changing it would strand the whole family
  library under an unreachable scope, on every device. `db.moveScope`, `plan.planScopeAdoption`
  and `app.adoptLibraryScope` are DELETED, which is what makes this enforceable rather than
  aspirational: no code path can change a scope any more, and an invariants guard fails if one
  comes back. There is deliberately NO way to attach a sources sheet either — the migration
  deletes the family's sheet files, so a re-attached URL would point at a file nothing
  maintains AND would undo the migration on the next launch.
- **THE SCOPE TRAVELS IN THE DRIVE DOC** (`profileSources[pid].libraryId`, v1.0.38, additive).
  It used to be derivable from the sheet URL and the entry was written only when one existed —
  so after the migration a fresh device restoring the backup got the profiles and every
  `libraries[…]` blob but NO sources row, and `ensureSources` minted `lib:p:<id>` while the
  content sat under the old hash: empty home, full database. Pure
  `drive.resolveRestoredLibraryId` decides (explicit id → the legacy derivation → `lib:p:`).
  An older app is unharmed because a migrated entry carries `sheetUrl: null` and its own
  `if (!ps.sheetUrl) continue` skips it — which is why that value must stay NULL, never `''`
  or a sentinel (test-pinned).

**Platform/native:**
- `platform.exitApp()` prefers `KidsNative.exitApp` (finishAndRemoveTask + delayed kill) —
  `App.exitApp()` only finish()es and reads as "minimize" on real devices (v1.0.4).
- CapacitorHttp silently DROPS a request body without an explicit `Content-Type` header.
- `Filesystem.downloadFile` IGNORES `recursive:true` on Android — `mkdir` first.
- Registering Capacitor's `backButton` listener disables ALL default back handling —
  `nav.handleBack` must consume every case (catch-all swallow).
- Native plugins register BEFORE `super.onCreate()` in MainActivity. `BridgeActivity.load()` calls
  `this.onNewIntent(getIntent())` itself — one onNewIntent override covers cold+warm share intents.
- OAuth = Play Services AuthorizationClient (`drive.file` only): NO refresh token exists, no client
  secret; one Android OAuth client per signing SHA-1 (see GOOGLE_CLOUD_SETUP.md).
- YouTube quota: NEVER call `search.list` (100 units). RSS is free. Batch by 50.
  The parent's search (v1.0.33) is NOT an exception: it uses the KEYLESS youtubei
  endpoint (0 quota, no API key), sanctioned in `www/js/ytsearch.js` ONLY — the
  invariants suite pins the one-module rule, bans `key=`/`getApiKey()` there, and
  still fails any Data-API search shape anywhere.
- The API key ships via GITIGNORED [www/js/keys.local.js](www/js/keys.local.js) (repo is PUBLIC —
  never commit it; never serialize it into the Drive DB/Sheet). Restrict it by API only — an
  Android-app restriction breaks CapacitorHttp requests.
- No-bundler import layer order (a cycle = undefined bindings at runtime, not a build error):
  `platform → store/classify/csv/util → db → plan/sync2/drive → ui/* → app.js`. `nav.js` never
  imports views. `tour.js` imports NOTHING (pure data + pure functions), so it is safe
  anywhere in the order.

**Remote control (v1.2.0 — [remotelogic.js](www/js/remotelogic.js), [remote.js](www/js/remote.js),
[remotehost.js](www/js/remotehost.js); design and threat model: [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md)):**
- ⚠️ **ONLY ONE MODULE CAN CAPTURE, AND A COVERT CAPTURE IS NEVER TO BE BUILT.** No camera,
  microphone, screen-capture or peer-connection API exists anywhere under `www/js` EXCEPT in
  ONE module, [peek.js](www/js/peek.js) — the overt peek (v1.3.0), the one capture the user
  approved. That includes the video call's peer connection and lens (v1.3.0, REMOTE_CONTROL.md
  §14.4): they are built only through peek.js's `createCallMedia`, handed to the call's
  orchestration as a dependency, and no other module may import peek.js (`app.js` builds it).
  The guard was reshaped deliberately to admit exactly that file
  (`test/remote-wiring.test.mjs` applies its capture regex — which also names `geolocation`,
  `watchPosition` and `getCurrentPosition` — to every other module, and bans the geolocation
  names in peek.js too).
  **Location is not a capture API of the page at all**: there is NO browser geolocation API
  anywhere under `www/js`, peek.js included. The one approved location read (v1.3.0, the
  `locate` command, REMOTE_CONTROL.md §14.3) is judged by pure
  [locationlogic.js](www/js/locationlogic.js) `judgeLocate` (native, not-armed, not-foreground,
  no-permission, in that order) and reads its fix through the NATIVE bridge only
  (`platform.locationRead` → `KidsNative.locationRead`, foreground grants only, no
  ACCESS_BACKGROUND_LOCATION). **Screen-off is the device admin's, in native code**
  (`KidsNative.screenOff` → `DevicePolicyManager.lockNow`, policy `force-lock` only), never a
  page API. The manifest declares CAMERA, RECORD_AUDIO and MODIFY_AUDIO_SETTINGS for the peek
  (CAMERA also gates the recorded message's camera button, below), ACCESS_FINE_LOCATION and
  ACCESS_COARSE_LOCATION for the location read, and USE_FULL_SCREEN_INTENT for the wake, and FOREGROUND_SERVICE_SPECIAL_USE for the permanent
  service (REMOTE_CONTROL.md §8.2); all THIRTEEN are pinned by name in `test/remote-native.test.mjs`. The peek's capture verb is
  `peek`, whose value is only `{action: 'start' | 'stop', session}`
  (`isCommandType('peek')` is true); the call's verb `call` carries only `ring` (a name, and a room when one is given), `cancel` and `mute`, each with a
  session, and a lens opens only after a tap on each side. A request
  for HIDDEN recording of a child from afar was **declined with the user** (2026-12): it is the
  stalkerware primitive, in a publicly distributed APK. What IS approved is an **overt** peek —
  an on-device opt-in behind the parent code, a non-defeatable on-screen indicator, foreground
  only; the arming switch is kept on that device across restarts, bound to the family key it was given under: switching remote control off or replacing that key takes it away, at the first moment the device sees the new state
  (`remote.peek.armed`). The guard was reshaped
  DELIBERATELY to admit exactly that one module: it is never loosened to a list of exceptions,
  and for every other module the bar is still "the capability does not exist", not "the
  command is refused".
- **THE PAGE'S ONE `capture` ATTRIBUTE IS A PARENT'S HAND ON THE PHONE'S OWN CAMERA APP — NOT
  CAPTURE BY THE APP.** The no-capture guard was reshaped ONCE, deliberately, for "a recorded
  message": the page holds exactly one capture input (`<input id="rc-media-cam" type="file"
  accept="video/*" capture="user" …>`, pinned WHOLE, together with the complete list of the
  page's four file pickers), no script may build a file input or set a capture attribute,
  and that input is clicked in ONE place — `remotePickMedia`, reachable only as the parent
  tab's `deps.media.pick`, behind the parent code. It asks Android for the system's camera
  app, which records with its own shutter and its own indicator and hands back a finished
  file. No command can reach it: **a phone cannot make a tablet open a camera**, and the
  verb a tablet obeys (`media`) only PLAYS a file. The manifest's `<queries>` entry for
  `VIDEO_CAPTURE` is package visibility, not a permission (without it the button silently
  becomes a file picker on Android 11+), and `<queries>` is pinned to exactly its two
  actions. ⚠️ `CAMERA` IS declared since v1.3.0 (for the overt peek, and it gates this button too), so the WebView asks
  for that grant before it opens the camera app for this button: the first press on a phone may
  show Android's camera prompt (what a refusal leaves behind is a device item; REMOTE_CONTROL.md §16; the
  device items are in TESTING.md, the v1.3.0 section).
- **A PEEK'S OUTCOME IS A MARK THE TABLET WRITES AND THE PHONE READS — NEVER A GUESS** (31.12.2026;
  `peeklogic.js` `peekClipMark` and `peekWaitVerdict`, `peekwait.js`). The tablet writes ONE mark per
  peek, `sig/<session>/peekclip` = `{type: 'clip', state}`, UNLISTED
  (`sigPut` with `journal: false`), so the start-up sweep cannot take it before a phone that was away
  reads it. `ready` only after the upload succeeded, and only for a clip that is in Drive; every other
  outcome is `failed`. The phone's
  wait counts its own LIVE time on the MONOTONIC clock, at most 10 s per look, and expires only after
  15 minutes of it AND a read that reached the mailbox and found no mark: a failed read never expires
  a wait. Every outcome removes the mark. The waits are a device preference (`remote.peek.wait`, never
  synced), taken up at the next start. The outcome is one sticky bubble (`ui/peekbubble.js`), kept until it is tapped: the outcomes not yet tapped away are kept on the phone (`remote.peek.notes`, a device preference, never synced) and shown again at the next start, oldest first; a tap stores the empty list, and nothing is written before the stored list is read.
  ⚠️ A peek whose acknowledgement was lost starts no wait, so its mark stays unread
  in the mailbox (a known bound, REMOTE_CONTROL.md §14.2).
- **THE CATALOGS ARE THE WHITELIST** (`remotelogic.COMMANDS` / `WANTS`, both frozen, both
  pinned by name). A new verb is a new thing a phone can do to a child's tablet and belongs
  in a review; a type outside the catalog is refused by the engine before any app code runs.
- **AN UNKNOWN CONTAINMENT MODE IS REFUSED, NEVER READ AS A RELEASE** (v1.3.2, decision 2026-12-28). `WANTS.contain.read` accepts only `app`, `folder`, `site` and `off`, so `readWant` returns nothing for any other mode: the tablet marks that stamp seen and applies nothing, and an existing containment lock stays as it is (`remote.js`, the desired-state pass). `containPlan` refuses such a want as `bad`, never `clear`. Only `off` releases. Before v1.3.2 an unknown mode read as `off` and ended the lock. Test: `test/remotelogic.test.mjs` (`containPlan`: an unknown mode is `bad`).
- **EVERY CALL RING WAITS FOR A TAP, A GROUP CALL'S INCLUDED** (decided 28.12.2026, V5). The room id is a session id that every family device can read from the mailboxes, so a ring that names a room proves nothing. Before V5 a member accepted a joiner's dial with no tap, and the joining device then received that member's camera and microphone. `callroomlogic.judgeJoin` answers `ring` for every ring that is not refused (`busy`, `room-full`, `bad`) and has no auto-accept answer. `callroom.ring()` returns once the card is up; `accept` runs only on the child's tap, for a joiner's own ring and for each roster ring it sends alike (`test/callroomlogic.test.mjs`, `test/callroom.test.mjs`: C1 and the tap helpers). An auto-accept planted in `ring()` turned 31 of the 58 tests red. Known bounds: a second ring while a card waits is `busy`; a room can exceed four members when two devices invite at once (REMOTE_CONTROL.md §14.4a).
- **THE DATABASE IS AN UNTRUSTED MAILBOX, NEVER AN AUTHORITY.** It has no accounts and the
  transport sends no credential — by design, so no rule may ever depend on `auth`. Every
  stored value is an AES-256-GCM envelope whose **AAD is the identity of its node**
  (`aadFor`), so a genuine command copied to another tablet, another id or another name is
  noise there. **No fallback cipher**: no WebCrypto ⇒ phase `nocrypto` and the feature is off.
- **THE FAMILY KEY IS NAMED IN ONE MODULE AND LEAVES THE DEVICE BY ONE DOOR**
  (`remotehost.js`; the synced ACCOUNT setting `remoteKey` → the Drive document). The key IS
  the family: no other module may name it, the links export and the shareable snapshot cannot
  read settings at all, and the engine persists a 16-hex TAG of the address, never key
  material. It is written in exactly three places — mint, rotate, switch off.
  The peek approval also keeps a value derived from the key, on this device only: `remote.peek.armed` holds `'1:' + tag`, where tag = the first 16 hex digits (64 bits) of SHA-256(`'kp-peek|' + key`) (`keyTag` in remotecrypto.js, `familyKeyTag` in remotehost.js). It is one-way, never synced, and peek.js receives it as a dependency: peek.js never names the key store.
- **A KEY IS MINTED ONLY AFTER THE BACKUP WAS READ** (`enablePlan` → `need-backup | adopt |
  mint | retry`). A second key minted beside an unseen one splits the family into two
  mailboxes that never meet, and "no key exists" cannot be answered from a cache — which is
  why `forcedBackupPull` is the deliberate **4th** `maybePullDrive` call site.
- **A VALID CIPHERTEXT IS NOT YET A COMMAND.** Freshness is judged on the SERVER's clock, and
  **a device whose clock THIS session has not measured neither judges, nor answers, nor
  announces itself** (`clockOk` in `remote.js`: an inbox pass simply ENDS — `if (!clockOk)
  return` — and the measurement that succeeds runs it again; `register()` is the one gate
  for the card, and nothing follows an unwritten card). An offset an earlier session saved,
  or a probe a dead session left on the wire, is not a measurement. **Intervals run on a
  MONOTONIC clock, never the wall clock** — set back an hour, every poll, lease and clock
  check used to stop for an hour; a wall clock set back is corrected by the jump at once,
  one set forward waits for a probe (it is indistinguishable from sleep). A command lives
  30 s–5 min; its id is written to storage BEFORE it runs (at most once: a store that REFUSES that write does not run the command, and the phone is told it was refused — v1.3.2, decision 2026-12-28, `remote.js`, `test/remote.test.mjs`); what falls out of
  the bounded seen list lifts a floor keyed to command stamps, so winding a tablet's clock
  back revives nothing. **Noise is never answered, and a replay is never answered twice** —
  an answer would let a stranger overwrite a receipt.
- **A COMMAND THAT RAN IS ALWAYS ANSWERED, AND A HANDLER'S WORD IS NOT AN ANSWER.** The
  receipt is OWED (in memory and on disk, `fam.res`) until it is in the mailbox, and the
  command node is removed only after it. "Done" / "applied" is said for exactly
  `ok === true`; a failure travels under one of the catalog's own codes and never under
  `ok` (`remotelogic.failureCode`); a handler that outlived its 10 s is reported `slow` (v1.3.1, review item 13: the receipt is written as `slow` BEFORE the command runs, so a process that dies under the handler still answers with that word) —
  "it may have been done" — never "not done".
- **A COMMAND IS JUDGED AGAINST THE SCREEN BEFORE IT RUNS** (`commandGate`; `remotePlay` and
  `remoteSwitchProfile` judge AGAIN after their reads). No verb is a way around a lock, a
  gift or a parent holding the tablet: `play` opens only what the ACTIVE child's own library
  holds — the key comes from OUTSIDE, so `db.findLiveByKey`'s any-scope fallback (meant for
  keys out of the profile's own state) is deliberately not used — and refuses a wrapped
  gift and anything outside an active lock, exactly the refusals the boot resume makes.
  The siren's card is `busy`: while the volume is held at 100 nothing starts a video or
  changes the screen. A MESSAGE card is deliberately NOT busy (it waits for a child who
  may not be there, and must not lock the phone out of the tablet).
- **A PARENT'S PAUSE IS A PERSON'S PAUSE — ALSO UNDER A CARD** (`remotelogic.transportPlan`):
  it is marked even when the video is already silent under a message, so the card's
  dismissal does not resume it; "carry on" under a card waits for the card and never plays
  under it.
- **A CARD MUST BE SEEN, AND NOTHING IS DRAWN OVER A LOCK.** The website viewer is a native
  view over the whole app, so a card first closes a site the CHILD has open
  (`remoteCloseSiteForCard` — never one a parent opened from the parent screen; nothing
  moves under a parent's hands) and the site returns, ON THE PAGE THE CHILD WAS ON, when the last
  card goes (`remoteSiteReturn`, pure `siteReturnPlan`). That page is read from the viewer BEFORE it
  closes (closing clears it); `lockCandidateSiteUrl`, the page the viewer was OPENED on, is only the
  fallback for a viewer that does not answer. The lock screen and every remote navigation
  leave a video's fullscreen first, and `activateProfile` asks the lock AGAIN after its own
  landings (two `await tickScheduledLock();`, pinned) instead of leaving the gallery over a
  lock for five seconds.
- **THE VIDEO WAITS UNDER A CARD — EVERY CARD, EVERY TIME — AND UNDER THE SIREN NOTHING PLAYS.**
  Each card that comes up pauses a playing video (pure `cardHoldPlan` — also one that had
  started again under a card already up, which the siren would otherwise play at ITS
  volume) and only the LAST card leaving lets it carry on (`overlayResume`). While
  `remoteHolds.size` the count to the next video stands still (`countdownThen`) and the
  play nudge stands down (`armBootPlayNudge`), so nothing OPENS under a card either; and a
  video that ENDED is no longer held (`remoteVideoEnded`, first in `onExit` — a card's
  leaving must not press play on a player that is over). `remoteVideoStarted` (from
  `onPlayState`) is the BACKSTOP behind the doors nobody thought of: under the siren it
  pauses the video again. ⚠️ **A new way to start a video is a new door under the cards —
  shut it where it is.** The backstop acts AFTER the video started, which under the siren
  is already a moment at full volume.
- **THREE CARDS, ONE ORDER; ONE SOUND.** A recorded message, a written message and the siren
  can be up together, and their order in `index.html` IS their stacking order (`#rc-media`,
  `#rc-msg`, `#rc-ring`, whichever came up first; `topRemoteOverlay` = the last of them in
  the DOCUMENT that is showing; the style sheet lifts only the siren's card, one level,
  and never a card by its id — a card placed after the siren's would be drawn under it
  and still be taken for the top one). The TV remote's arrows live
  in the top card (`ui/dpad.js`, never in player mode under a card), BACK closes it
  (`remoteOverlayBack`: siren → message → recording), the focus moves to it when the card
  above it closes, and a card that comes up UNDER another takes no focus. A recorded
  message plays only while its card is the top one AND can be seen (`remoteMediaCovered`:
  the siren, a written message, the floating window), pauses when a video starts under it
  or the app leaves the screen, and never starts again by itself. A fourth card must be
  placed in that stack deliberately.
- **A RECORDED MESSAGE: THE TABLET ONLY PLAYS, AND ONLY A FILE THE FAMILY'S OWN DRIVE VOUCHES
  FOR** ([medialogic.js](www/js/medialogic.js), [drivemedia.js](www/js/drivemedia.js),
  REMOTE_CONTROL.md §7.1). The `media` command carries a Drive file ID and a flag — never an
  address. The tablet asks Drive what the id IS before it fetches a byte (`info` → pure
  `readMediaInfo`: this app's recording tag, NEITHER of the backup's tags, a media type,
  not trashed, within the size limit); under `drive.file` it can read back only files this
  app created in the family's own account; and only a `200` of exactly the stated size is
  the file. **ONE Drive door** (`makeDriveMedia(` once and `getAccessToken(` once in
  `app.js`), its token asked NON-INTERACTIVELY — a recorded message never raises a Google
  consent screen on a child's tablet — and **only the PHONE's tab uploads or deletes recordings**
  (`upload` / `sweep` exist only behind `deps.media`; the tablet's half calls `info` and
  `download`). The one exception is the overt peek's clip (v1.3.0): the TABLET uploads it
  (`uploadClip`) and sweeps its own clips (`sweepClips`), under the clip's tag and name prefix,
  never the backup's ids. It is the WebView's own `fetch`, not `platform.httpRequest`: the native
  bridge carries a body as a base64 string, and a recording is tens of megabytes — which
  is also why no CORS-proxy fallback exists in that file, or ever may.
- **EVERY WAIT ON DRIVE IS BOUNDED, AND THE TABLET'S ANSWER NEVER RIDES ON A SLOW DRIVE.** A
  token comes from a native authorization that has no timeout of its own (a silent request
  JOINS a consent screen left open): it is waited for at most `CALL_TIMEOUT_MS`, and `info`
  has ONE deadline (`INFO_TIMEOUT_MS`, 3.5 s) for the token AND the question. The first
  answer is then raced against `MEDIA_ANSWER_WAIT_MS` (4 s): a recording still on its way
  gets its card anyway and the card says what became of it. The three numbers stay under
  the engine's 10 s — test-pinned — or a slow Drive is reported as a slow tablet. A
  transfer's wait grows with its size (`mediaTransferTimeoutMs`). **The newer recording
  wins** (`remoteMediaSeq`, bumped FIRST in `remoteMedia`).
- ⚠️ **THE SWEEP CAN NEVER NAME THE BACKUP.** Recordings older than a day are DELETED FOR
  GOOD by the next upload — these are the only `DELETE`s the app sends to Drive for media, in the
  Drive that holds the family's library. Overt-peek clips older than 30 days go the same way
  (v1.3.0), at launch on whichever device opens the app: `sweepClips` and `peekRetentionPlan`
  name only clips carrying the clip tag AND the clip name prefix, never a file in the protected
  set, and a sweep that cannot read the backup's id removes nothing. `medialogic.retentionPlan` names a file only if it carries
  the recording tag AND the recording name prefix AND none of the backup's tags AND is
  older than the cutoff by DRIVE's own stamp AND is not the backup's id — every condition
  checked in the plan itself, never left to the search — and `sweep` removes NOTHING when
  the backup's id could not be READ (`protectedIds()` throws), when there is no stamp to
  measure from (age is counted from the creation time Drive stamped on the new upload,
  never from a device's clock), or when the list could not be read. A recording never
  carries the backup's tags, so it can neither be taken for the backup nor push it out of
  the search that finds it. Loosening any of these is a change to what can destroy a
  family's library, and belongs in a review.
- **A DEVICE'S CARD AND STATUS ONLY MOVE FORWARD — MEASURED AGAINST THE NEWEST STAMP EVER
  SEEN, NEVER AGAINST WHAT HAPPENS TO BE HELD** (`newest` in `remote.js`, kept apart from
  the view and never emptied). Junk over the node, a delete, the parent's tab closed and
  opened, the app in the background — each used to empty what was held, and an old genuine
  envelope put back after any of them was news again: a stranger with the address could
  show a parent "not locked" over a locked tablet. A refused replay with nothing newer to
  show leaves the device unlisted until its own next word — the availability cost an
  address-holder already had, never a lie.
- **A SIREN THAT NEVER ENDS STILL OWES THE LEVEL.** "Find the tablet" forces the volume to
  100 and only that page's own timer put it back, so an app closed or killed mid-ring left
  a tablet at full volume. The level owed is on disk (`remote:ring`)
  BEFORE the volume goes up, follows a level the parent sets meanwhile, and is struck off
  — un-awaited — once the level is back; the next launch settles a leftover
  (`remoteSettleRing`, called from `initRemote` only) through pure
  `remotelogic.ringLeftover`: **only ever downward**, never forced, the record removed
  before the level is touched. And a remote "exit" ends a sounding siren FIRST — nothing
  runs after `exitApp()`. `setDeviceVolume(` is called from exactly **4** places.
- **THE TABLET RESTED.** A lock from a phone that HELD the tablet restarts every profile's
  own break countdown. The moment is stamped (`remote:rested`) inside `setRemoteLock` — the
  lock's ONE writer (`remoteLockRec = ` exactly 2×: the loader and the writer), so every
  way a lock ends is covered without naming them — and read through pure `armedAfterRest`
  in `readScheduledLock` (the only `prefGet(lockArmedKey(`), which `evalActiveLock` and the call's lock windows both use. A lock cancelled while still
  counting is not a rest; a rest stamped ahead of the clock is not believed. The parent
  code on the rest screen drops a remote lock only when one is ON (`remoteLockStarted`).
- **A LOCK IS WRITTEN BEFORE IT IS APPLIED** (v1.3.2, decision 2026-12-28). `setRemoteLock` (`app.js`) writes the record first: a record the store refuses changes nothing, neither in memory nor on the rest clock, and the phone is answered "not done" (`error`). A release the store refuses is no release: the lock stands (`applyRemoteLockWant`). Test: `test/remote-wiring.test.mjs` (the write is kept before the lock changes).
- ⚠️ **EVERY RESTRICTION SET FROM AFAR IS RELEASED ON THE DEVICE ITSELF WITH THE PARENT CODE.**
  A lost or dead phone must never leave a tablet locked: the lock screen's parent-code door
  opens a remote lock; the remote tab's "שחרור כל ההגבלות במכשיר הזה" clears the rest lock,
  the dimming; and a containment lock set from a phone
  is opened by the tablet's own padlock. A remote lock is the DEVICE's (asked before "is a
  child chosen", so it holds on the profile picker) and is exempt from the scheduled break's
  `msLeft <= 0` expiry rule — a lock "until released" reports 0 for its whole life.
- **A DEVICE CARD LEAVES THE PARENT'S TAB ONLY ON A WHOLE LIST** (v1.2.1). The registry is read
  again from nothing after every trip to the background, and choosing a recording IS one (the camera
  app, the file picker). `state().listed` is true only after a pass has read the WHOLE registry into
  the view — not when the stream says synced, which comes first and fills the view a moment later.
  `remotepanel.paintDevices` drops a card only when `remotelogic.cardLeaves({ listed: false, whole:
  s.listed })`; otherwise it holds the card (`holdCard`: "מתחבר מחדש…", no stale status, no folder
  lock aimed at a folder the device may have left). The card holds the chosen recording: the only
  things that drop it are a rebuilt card (a changed role) and a recording that was sent.
- **THE PARENT'S DEVICE LIST IS COLLAPSED, AND A ROW THAT WAS SHOWN NEVER MOVES** (v1.4.3, user
  decisions 31.12.2026; REMOTE_CONTROL.md §10). A device is a row (`c.row`, in `els.devList`) and its
  controls (`c.root`, in `els.devPanel`, under the list) are on screen for ONE device at most
  (`openId`, `applyOpen`). **Closing HIDES and never rebuilds**: the recording chosen in a device and
  the text typed in it live in that DOM. The order is `remotelogic.deviceRowOrder` (connected, not
  connected, parents), kept in `rowOrder` only from a WHOLE list (`s.listed`) and cleared when the
  visit ends: a status arrives every few seconds, and re-sorting on it moves a row under the
  parent's finger, so a lock goes to another child's tablet. A device opens by itself only through
  `deviceAutoOpen` (a whole list, exactly one controlled device, and no choice made in this visit).
  `dropCard` is the one way a device's row and controls leave.
- **A SITE LOCK NAMES ONE APPROVED SITE, BY ITS ID, AND NEVER AN ADDRESS** (v1.2.1: `contain`
  with `mode: 'site'` and `siteId`). The phone offers only the profile's OWN approved sites — its
  copy of the list (`db.listSiteEntries(db.profScope(pid))`, the shortcut rows) — and sends an id
  that `SITE_ID_RE` (`sc:` + 8 hex) must match, or nothing is sent. The phone has NO address
  field. The tablet resolves the id against ITS OWN rows for the active profile
  (`applyRemoteContainWant`) and refuses before it writes anything: `native` where the website
  viewer is absent, `no-site` when the row is missing, is not `https`, or has no allowed rule (the
  same fail-open check `openLockedSite` makes). A refusal never ends a lock. The grain is `host` (the
  whole site) unless the phone asks for `page`: then the TABLET reads the page the child is on
  (`KidsWeb.currentUrl`) and locks that page's prefix as grain `prefix`, or refuses `no-page`
  (v1.3.0; the phone gates it at `PAGE_LOCK_FROM`). Under the lock a tile tap and an approval hand-back both
  open the locked site (`openSiteForKid`, `reopenForKid`); the owed landing and a card's website
  return (`siteReturnPlan`) keep to it. The phone refuses a tablet whose app is older than
  `SITE_LOCK_FROM` ('1.2.1') or unknown (`siteLockSupported`), so it never sends a lock an old
  tablet would not hold. Release is the tablet's own padlock with the parent code, which clears the
  site keys too. Whatever ends a site lock (its timer, the padlock, a vanished site) closes the locked
  viewer first, in `clearContainment`, and a release the tablet makes itself is reported to the phone
  as `ended`, never as a release made with the parent's code.
- **FOREGROUND ONLY, UNLESS THE PERMANENT SERVICE RUNS (Phase 1; v1.3.0).** Without the service the
  connection closes LAST in `onAppPause`, AFTER the PiP gate (a floating video stays controllable), and
  reopens AFTER the resume's lock check. A backgrounded tablet would hold one of the free plan's 100
  connections for a dark screen.
- **THE PERMANENT SERVICE (v1.3.0, REMOTE_CONTROL.md §8.2): A CONTROLLED TABLET KEEPS ITS CONNECTION WITH
  THE SCREEN OFF, AND ONLY THE FOREGROUND ASKS FOR THE SERVICE.** `RemoteControlService` (native, type
  `specialUse`) is started by `remotehost.syncService` through `servicePlan`: a start is never asked off
  the screen, a stop is always allowed, and the start is asked again when the screen comes on (an
  idempotent re-start). `live = screenOn || serviceWanted()` keeps the engine connected while the service
  is wanted. Its 25-second native beat (`BEAT_MS`, `remoteBeat` → `engine.beat()`) writes the device
  status even when nothing changed. `syncService` is the ONLY place that starts or stops the service:
  `remoteQuit` stops it before the connection closes, and `MainActivity.onDestroy` stops it
  unconditionally, because the WebView engine dies with the activity. A new way to start or stop it is a
  change to this invariant.
- **A COMMAND THAT NEEDS THE APP WAITS FOR THE SCREEN (v1.3.0, R11).** Only `remotelogic.SILENT_VERBS`
  (`volume`, `screen`, `dim`) run with the screen off. Any other command or want stays in the
  mailbox, the app is woken once for it, and the pass after `setScreen(true)` runs it. `screenPlan` waits
  only for an explicit `screenOn === false`. Adding a silent verb is a decision: it runs on a device
  nobody is looking at.
- **A DEVICE NOBODY IS WATCHING WRITES NOTHING — EXCEPT THE PERMANENT SERVICE'S BEAT.** Without the
  service, status is published on coming forward, going back, and while a parent's tab holds a watch
  lease. With it, the tablet writes its status every 25 seconds with the screen off, and that is the one
  write that happens without anyone watching.
- **`remotelogic.js` IMPORTS NOTHING; `remote.js` IMPORTS ONLY IT AND THE CIPHER; THERE IS ONE
  ENGINE** (built in `remotehost.js`, the only module that may import the engine or the
  transport). Everything the engine touches is injected, which is what lets two real engines
  run against an in-process database in node. `rtdb.js` is the WebView's own `fetch` —
  **`CapacitorHttp.enabled` must stay false** (the patched fetch buffers a whole response, so
  a stream would never deliver an event) and the origin must stay `https` (WebCrypto).
- **A SETTINGS WRITE NOTIFIES, IT NEVER WAITS** (`settings.onSettingsWritten`): ONE write path
  (`updateSettings` → `storeSettingsDoc`), listeners told after the store, each in its own try, with
  no arguments and not awaited — a listener can neither fail nor delay a write. That is how a
  family key arriving with a Drive pull is noticed.
- ⚠️ **WHAT COULD NOT BE READ IS NEVER TAKEN FOR EMPTY.** Three PRE-EXISTING holes the v1.2.0
  review found, each made dangerous by a key living in the settings: `putSetting` over a
  failed read treated the store as `{}` and the write that followed ERASED every setting on
  the device; the Drive document was built from — and applied over — an unreadable settings
  map; and the parent gate offered "choose a new code" when it could not read whether one
  exists. `getAllSettingsStrict` throws instead (its callers are exactly `drive.js`,
  `pin.js`, `settings.js` — pinned); `pin.pinGateMode` answers VERIFY on doubt, never SETUP
  (`app.js` may not name `hasPin` at all; `startPin(await pinGateMode()` exactly 12×); and
  the engine retries its own start-up read (10 s × 6), minting and wiping nothing meanwhile.
- **A DEVICE THAT CANNOT DO IT SAYS SO.** A refusal reaches the phone as "לא בוצע — <reason>"
  (`ACK_CODES`), never as a silent success: a level sent to a
  fixed-volume device (a TV box) answers `native` (`fixedVolumeRefuses` — only a RELEASE is
  never refused), and a dimming level is REMEMBERED only after the device accepted it.
  The same honesty on the phone: a standing request sent to a connected device and not
  confirmed within 15 s reads "sent, but the device did not confirm — send again", a
  flooded mailbox and an unmeasured clock have their own lines (`linkText`), and a list of
  devices that may be incomplete is never shown as whole.
- `firebase/database.rules.json` is the deployed security boundary and
  `tools/fake-rtdb.mjs` is its stand-in in every engine test; `test/rtdb.test.mjs` proves the
  two describe the same tree — key-shape rules included (`KEY_RULES` in the emulator ⇄ the
  `$dev` / `$cmd` conditions on the LEAF `.validate` rules; a level that only holds children
  carries no `.validate`, pinned, because what one sees when its last child is deleted
  cannot be proven off a real database). **Changing one without the other makes every engine
  test lie**, and a changed rules file must be DEPLOYED again (the self-check's `rules-keys`
  row fails on a database still running the older, looser one).
  The dev server mounts the emulator under `/__rtdb`, and `normalizeDbUrl` admits plain http
  for `localhost`/`127.0.0.1` ONLY — the one loopback exception, for that emulator.
- **A FAMILY KEY BELONGS TO ONE GOOGLE ACCOUNT** (v1.3.0, REMOTE_CONTROL.md §4.1, isolation R7/R8). `remotehost.readKey` returns the key only when `ownerVerdict` says `mine`. The binding is `keyOwnerBinding(permissionId, key)` = `SHA-256('kp-owner|' + permissionId + '|' + SHA-256('kp-key|' + key))` in the synced setting `remoteOwner` (v1.3.1, review item 1: it is tied to the key it was written with, so a merge that puts another key beside it proves nothing; the v1.3.0 form `SHA-256('kp-owner|' + permissionId)` is recognised as `unclaimed`, and the first push whose account document holds the same key re-claims it), where `permissionId` comes from `drive.accountPermissionId()` (cached per access token). A `foreign` or `unclaimed` key is inert on the device and cannot be switched off (`disableRemote` answers `account`). A `foreign` key is not switched on over either: `enableRemote` answers `account` before anything is minted, so the stored key and its binding stay as they are (v1.3.2, decision 2026-12-28; `test/remote-owner.test.mjs`). An `unclaimed` key is adopted by enabling, never minted over. The key is written BEFORE its binding, never the reverse: a binding written over someone else's key would make it this account's. `familyKeyPushPlan` and `filterFamilySettings` decide what a push may carry.
- **THE POLL CADENCE IS BOUNDED BY THE COMMAND LIFE** (v1.3.0, REMOTE_CONTROL.md §9). The idle poll (`IDLE_POLL_MS`, 10 s) applies only to the controlled role, only on the polling fallback, and only when nothing uses the tablet (`remoteInUse`, `cadenceFor`). `IDLE_POLL_MS + TICK_MS + 2 * SEND_TIMEOUT_MS` must stay below the shortest command life (ping, 30 s; v1.3.1: a send may take two timeouts, the write's second route): `test/remote-cadence.test.mjs` pins it. A flood's backoff is never lowered.
- **A PIN IS A PBKDF2 RECORD** (v1.3.0, `pin.js`). `setPin` writes `p2:<salt>:<iterations>:<hash>` and writes nothing without WebCrypto. A legacy unsalted record is rewritten as `p2` after a correct PIN. An older build cannot check a `p2` record, so every device must be updated before a PIN is set.

> ⚠️ **VERSION NOTE (2026-10-06): 1.0.93 WAS NEVER CUT** — the fourth deliberate skip. The
> links copy (labelled `v1.0.93`, PR #183) and the folder fix (`v1.0.94`) were merged back to
> back, so ONE release carries both: 1.0.92 → **1.0.94**. The rule stands: cut the HIGHEST
> label in the tree, so no comment in the source names a version that has not shipped.

- v1.5.2 — **THE SAME APP AS v1.5.0 UNDER A NEW NUMBER** (released 01.01.2027 at the user's explicit word, with the docs commit `ae7c46a`: the only difference from tag `v1.5.1` is documentation, which records the first device run of the collapsed device list). No new behaviour, no new test.
- v1.5.1 — **THE SAME APP AS v1.5.0 UNDER A NEW NUMBER** (released 01.01.2027 at the user's explicit word, after being told that no code changed: the only difference from tag `v1.5.0` is documentation). No new behaviour, no new test, not run on a device.
- v1.5.0 — **"תיקיות וסדר": THE PARENT ORDERS THE CHILD'S HOME, NESTS CHANNELS IN FOLDERS AND DELETES SEVERAL ROWS AT ONCE** (user request and seven decisions, 31.12.2026; RELEASED 01.01.2027 AS v1.5.0, NOT RUN ON A DEVICE — [docs/V150.md](docs/V150.md) is the full record). **ONE RELEASE CARRIES THREE CHANGES**: this tab, the peek outcome feedback with the kept peek approval, and the volume without a ceiling (the two entries below, labelled "Shipped in v1.5.0"). The collapsed device list went out on its own as v1.4.3 an hour earlier (tag `v1.4.3` = `30cd40b`), so the release line is 1.4.3 → 1.5.0.
  - **THE ORDER IS ONE NUMBER PER ROW (`pos`), AND A MOVE WRITES ONE ROW** (`orderlogic.planMove`: the midpoint of the two neighbours). Never renumber siblings on a move, and never store the order as a list: a row OUTLIVES its deletion tombstone when its `updatedAt` is newer, so restamping the siblings brings back a channel deleted on another device; and a library-level key is dropped by `mergeDbFiles` on every app that does not know it. A level is renumbered only when no number fits between two neighbours.
  - **A ROW WITHOUT `pos` READS A DERIVED ONE** (`folderPos` = `order − 1e13`, `channelPos` = `order`) that reproduces the pre-1.5.0 home, so there is no migration and the home does not move on the update. A new tile is written with `pos: now` and lands LAST.
  - **A CHANNEL MAY SIT IN A HAND-MADE FOLDER** (`parentFolderId` on the `libraryChannels` row). `orderlogic.canNest` is the only gate: into a hand-made folder only, never into or out of a Drive tree (the refresh re-parents Drive rows), never into a placeholder (it stays on its device), no loops, `MAX_FOLDER_DEPTH` = 3. A parent that is gone reads as the home, everywhere, and is NOT cleared on a folder delete (clearing restamps rows the parent did not touch).
  - **ONE TREE FOR THE LOCK, THE SEARCH AND THE SWEEP**: `orderlogic.folderTreeRows` (the `cf:` rows plus a `{folderId, parentFolderId}` per nested channel). Every `folderWithinLock` call reads `lockTreeRows`, never `customFolderRows` — a channel in the locked folder is inside the lock. Guard-pinned (5 sites).
  - **`settleHomeTiles` DECIDES WHAT THE CHILD SEES**: 🎁 ⭐ 🕒 first, then every tile with a `pos` in the parent's order, then the tiles with no stored row (🎞️ groups, "סרטונים נוספים"). A hand-made folder shows when it holds videos or ANYTHING THAT IS SHOWN, recursively — a folder holding only an empty folder would open onto an empty grid (the v1.0.21 rule).
  - ⚠️ **THIS NARROWS A v1.0.58 DECISION** (an empty hand-made folder is deleted after ten minutes). A folder made in the tab stays until the parent deletes it (`keepEmpty`), and a folder that holds a channel is not empty (`planEmptyFolderSweep({ nested })`). A folder made while adding a video keeps the old rule.
  - **AN APP BEFORE 1.5.0 WOULD SWEEP THOSE FOLDERS ON EVERY DEVICE** (it cannot see a nested channel). A folder made in the tab, or receiving something, is stamped `createdAt = KEEP_FOLDER_BORN` (2100): the old sweep skips a row born under ten minutes ago, and `createdAt` has no other reader. Do not give `createdAt` a second reader without re-reading this.
  - **A BULK DELETE UNSUBSCRIBES ONLY WHAT WAS TICKED** (`planBulkDelete`): a channel that merely sits in a deleted folder is `released` and returns to the home. Videos MOVE to "סרטונים נוספים" by default; a purge needs a second yes; every folder row gets its own tombstone, children first.
  - **THE DRAG LIVES ON THE HANDLE ONLY** (`.ord-grip` carries the list's one `touch-action: none`), or a long list cannot be scrolled; ↑ / ↓ / "העברה" are real buttons because a TV remote cannot drag. The tab (`ui/orderpanel.js`) imports only `orderlogic.js` and `ui/dom.js` and reaches the database only through `deps`.
  - The folder list of "מקורות" moved to the tab (`refreshFoldersList` now repaints it, and only while it is the open tab). `PARENT_TAB_IDS` gained `order`.
  - 39 tests (27 pure, 10 wiring, 2 sync), every guard proven red on a planted regression (64 plants, `~/.claude/tools/kids-player-plants/plants_order.py`); two plants were equivalent and the code they mutated was deleted. Browser-verified on a seeded library (docs/V150.md lists what); the device items are in docs/TESTING.md, "Folders and order (v1.5.0)".
- Shipped in v1.5.0 (built 31.12.2026, released 01.01.2027) — **THE PARENT HEARS A PEEK'S OUTCOME: THE ENTRY LINE, THE MARK, THE WAIT AND A STICKY BUBBLE** (user decisions 31.12.2026: the tablet's answer is said at once; the outcome comes in a bubble that stays until tapped; a wait gives up after 15 minutes without a mark; a wait survives a closed app; the mark travels in the peek's own mailbox, REMOTE_CONTROL.md §14.2). **BUILT, TESTED IN NODE; NOT RUN ON A DEVICE; RELEASED 01.01.2027 IN v1.5.0.** What a change must keep: the mark is written unlisted, and `ready` only after the upload; `failed` is the answer for every clip not known to be in Drive; expiry needs a read that reached the mailbox; the wait counts live monotonic time, at most 10 s per look; the bubble stays until it is tapped, also across restarts (`remote.peek.notes`; nothing is written before the stored list is read). The approval tag of `remote.peek.armed` is 16 hex digits (decided 31.12.2026), in the same change set. Device items: docs/TESTING.md ("Peek feedback (31.12.2026, unreleased)").
- Shipped in v1.5.0 (built 31.12.2026, released 01.01.2027) — **VOLUME WITHOUT A CEILING: THE PARENT SETS THE TABLET'S VOLUME ONCE, AND THE CHILD CAN ALWAYS CHANGE IT** (user decisions 31.12.2026: the parent sets the level and does not fix it; the child changes it again with the tablet's own buttons, during a video call and out of one; the whole tablet, option B). **BUILT, TESTED IN NODE; NOT RUN ON A DEVICE; RELEASED 01.01.2027 IN v1.5.0.** What a change must keep: (1) nothing holds the media volume — no ceiling, no button lock, no volume policy, no route watch, no volume receiver, no re-clamp; `MainActivity.dispatchKeyEvent` returns true only for a key the kiosk guard refuses, so the volume keys reach the system; (2) `KidsNativePlugin.setVolume` is a one-time set (`{percent}` → `{volume}`), and a fixed-volume device (a TV box, `volumeFixed`) still refuses a level with `native`; (3) `volmax` is retired: the phone no longer sends it and a tablet of this build never reads it (`test/rtdb.test.mjs` pins it as retired), while the rules and the emulator keep admitting its shape on purpose, so nothing is redeployed; (4) the call ring and the self-check's test ring play at the tablet's own media level and set no volume (`CallRingService`, `call-ring.test.mjs`), and a siren's owed level is still put back only downward (`ringLeftover`); (5) release-all clears the rest lock and the dimming and leaves the volume where the child left it; (6) `setDeviceVolume(` stays at exactly 4 call sites. A tablet built before this change keeps its ceiling until it is updated. Tests: `remote-native.test.mjs`, `call-ring.test.mjs`, `remotelogic.test.mjs`, `remote.test.mjs`, `remote-wiring.test.mjs`, `selfcheck-wiring.test.mjs` (S3: the device check only reads), `rtdb.test.mjs`. Device items: docs/TESTING.md ("Volume without a ceiling (31.12.2026, unreleased)").
- v1.4.3 — **THE PARENT'S DEVICE LIST IS COLLAPSED: ONE ROW A DEVICE, ONE DEVICE OPEN** (user request 31.12.2026: every device was drawn open with all its sections, so reaching a second device was a long scroll; decisions the same day: the list stays on top and the chosen device's controls open under it, a row carries the name, the dot and a one-line status, the order is settled when the tab is entered, and nothing is open at entry unless there is a single device to control). **BUILT, TESTED IN NODE AND DRIVEN IN A BROWSER; RELEASED 01.01.2027 AS v1.4.3 (tag `v1.4.3` = `30cd40b`; feature commit `ee54a85`); FIRST DEVICE RUN 01.01.2027: the maintainer reported that the list works on the family's phone under v1.5.0, and the checklist items are not ticked one by one.** A change to the phone's tab only: no command, no want, no rule, no permission and no version gate. The invariant is above ("THE PARENT'S DEVICE LIST IS COLLAPSED"). Pure rules in `remotelogic.js`: `deviceRowRank`, `deviceRowOrder`, `deviceAutoOpen`, `deviceRowState`. Tests: three in `test/remotelogic.test.mjs` and one wiring guard in `test/remote-wiring.test.mjs` ("the collapsed device list (v1.4.3)"); the v1.2.1 guard of `paintDevices` now pins `dropCard`. 25 planted regressions, each red. Browser (the real panel over a stubbed engine, 31.12.2026): four devices listed connected first; a press opened one device and a press on another closed the first; a flipped connection changed the dot and the word and moved no row; a text typed and a recording chosen in a closed device were still there when it was opened again; a list that was not whole held every row and kept the open device; a new visit started collapsed with a fresh order; a single controlled device opened by itself and stayed closed after a press. Device items: docs/TESTING.md ("Collapsed device list (v1.4.3)").
- v1.4.0 — **TWO SWITCHES FOR THE VIDEO ADD-ONS, AND A DEVICE BLOCK IN THE SETTINGS** (user decisions 29.12.2026: ONE profile switch for every add-on, OFF = plain calls with no effects; the device's own switch stays; the parent's settings gain the device selector and the family's STUN switch). **BUILT, TESTED IN NODE; NOT RUN ON A DEVICE; RELEASED 29.12.2026 AS v1.4.0 (tag `v1.4.0`).** What a change must keep: (1) an add-on (a filter, a tint, an overlay, the avatar, a reaction, the quality bubble) runs only when BOTH the device's switch (`remote.call.fx.off`) AND the profile's switch (`videoEffects`: synced, absent = ON, a tie = OFF) are ON; `callfx.effectsNow` decides it, and `applyCallEffects()` is the ONLY caller of `callRoom.setEffects`; (2) an OFF is a parent's choice only when the read says so (`unread: false`); an unreadable store or list is unread, never a choice (`profileEffectsRead`, `videoDecidingIds`); (3) a tablet below 1.4.0 (`ADDONS_FROM`) does not read the profile's switch, and the device block names it; (4) the device block sends only the standing request `fx` to another tablet (no new verb), and changes this device's own switches only through its doors; (5) the DOM helpers live in `ui/dom.js`: `ui/remotepanel.js` imports them and defines none; (6) a reaction is refused and not shown while OFF in BOTH directions (`sendReaction`, and the forwarder of a peer's reaction in `callroom.js`; decided 29.12.2026); (7) there are two OFF values: `'1'` is a phone's standing request, which release-all releases (with an OFF that nobody chose), and `'2'` is this device's own switch from the device block, which release-all keeps (`heldFxFrom`, `fxSelfAtBoot`, `effectsOffOf`); (8) a refusal names the switch that is OFF (`fxRefusalCode`: `fx-profile` and `fx-profile-unread` name the profile and never the device). Details: REMOTE_CONTROL.md §14.4c; device items: TESTING.md ("Profile add-ons switch and the device block (v1.4.0)").
- v1.3.3 — **A CALL'S END CLEARS ITS BANNER AND SUSPENDS THE SHARED AUDIO** (fix, 29.12.2026: a call that ends without connecting, because no tablet is free or someone hangs up, left the "calling…" banner on screen, and the shared AudioContext kept running after the last sound; `renderRoom`'s idle branch clears the banner, and `ui/sound.js` suspends the context once the siren, the call ring and the gift jingle are quiet, resuming it on the next sound). **RELEASED 29.12.2026 AS v1.3.3** (tag `v1.3.3` = `59094eb`; fix commit `ae03730`); **NOT RUN ON A DEVICE**: the microphone indicator and the sound after a call are device items (docs/TESTING.md, "Call end: the banner and the sound"). Tests: `test/callroom-end-release.test.mjs` (8) and `test/sound-release.test.mjs` (11).
- v1.3.2 — **A PARENT'S CALL RINGS A CLOSED TABLET, WITH ITS OWN TUNE; A CHILD'S CALL NEVER DOES** (user decisions 27.12.2026: the relay wakes it, the sound is the app's own tune, the parent's ceiling applies; review B2, 28.12.2026: a child's call never rings, see below; design in [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md) §14.5). **BUILT, TESTED IN NODE; THE LAST DEBUG BUILD (`npm run apk`, 29.12.2026, 02:27) POSTDATES THE LAST CHANGE TO `KidsMessagingService.java` (28.12.2026, 22:18), SO IT IS CURRENT FOR A DEVICE RUN (a change to `www/` or `android/src` after it needs a rebuild first); NOT RUN ON A DEVICE; RELEASED 29.12.2026 AS v1.3.2 (tag `v1.3.2` = `184f1d8`; feature commit `028f331`)**. What a change must keep: (1) the wake's kind is a type label, `c: 'call'`, signed as `|call` under the relay's MAC, and `p: 'parent'` (only beside `c: 'call'`, signed as `|parent`) says the sender is a parent's device; the wake carries no command, name or call data, and a wake of any other kind never rings; (2) `CallRingService` is the only ring of a closed app: it plays the in-app tune (`CALL_RING_NOTES`, mirrored in Java and compared by `test/call-ring.test.mjs`) on the media stream under the ceiling, for 40 seconds, and sounds nothing while the app is on the screen or while calls are off (`kp_call_switch`, pushed by `setCallRinging` at boot and on every change, default ON); a refused call ends it; (3) `CALL_REACH_MS` (120 s) must cover the dial's longest chain of waits (115 s, pinned by `call-ring-rules`); (4) a relay that predates v1.3.2 answers `auth`, and the phone then sends a plain wake and says so (`plain`); the relay must be redeployed as a new version of the same deployment (REMOTE_SETUP.md, "Updating an existing relay (v1.3.2)"). (5) under any lock (the rest break included) a call rings only from a PARENT's device (`commandGate`'s `callerParent`; the v1.3.1 entry's item 8, shipped in v1.3.2 on 29.12.2026). **Built (the lock windows, the user's option A; REMOTE_CONTROL.md §14.5)**: the tablet keeps its lock windows in the native ring's store (`kp_call_switch`/`lockWindows`, pushed by `setCallLock` from `pushCallLock`), and `CallRingService.start` refuses a call from a device that is not a parent's while one holds — with the app closed too, silently. A parent's call rings under a lock. The one-shot lock writes and the 5-second ticker are what keep the windows current; `callLockWindowsNow` reads the rest break through `readScheduledLock`, the same reader the lock uses. The native-reference pairs are now seven (`test/remote-native.test.mjs`).
  - **A CHILD'S RING NEVER WAKES A CLOSED TABLET (review B2, 28.12.2026).** `withWake` (remotehost.js) writes a child's call at once, with no wake and no wait for the tablet to come online (`childRing`). Only a PARENT's call wakes a tablet with the call kind (`wakeFirst`, `commandMayGo`). A child's call to a parent's device gets a plain wake at once (`callWakeAtOnce`), with no `c` and no `p`: an ordinary notification, never a call tune. The one wake a child's ring can get is the re-ask after an online tablet answers `not-foreground`: a plain, forced wake (`remoteWakeFor`), sent once. `KidsMessagingService` starts `CallRingService` only for `c:'call'` with `p:'parent'`. A closed tablet never reads a child's ring, so no receipt comes back: the caller hears `no-ack` about 12 s after dialling (`CALL_ACK_WAIT_MS`), or `background` when its own app is hidden, and the call does not start. Tests: test/remotehost-wake.test.mjs ("a CHILD's ring is written with NO wake and NO wait…", "a CHILD's ring to a parent's device is a PLAIN wake…", "a CHILD's forced retry is a PLAIN wake…"); test/remote-native.test.mjs ("a call's wake rings ONLY when a parent's device sent it…"). The open decision, an immediate refusal, would need the tablet's presence on the child's device, which the app does not keep (docs/REMOTE_CONTROL.md §14.5).
  - **THE REST OF THE 28.12.2026 REVIEW, EACH WITH ITS OWN TEST.** B1: a lock source may be a LIST of windows, one per profile (`callLockSourcesNow`, `allProfileIdsForLock`, `callLockWindows`; test/call-review-fixes.test.mjs). A2: the in-flight wake is keyed per kind (`wakeKey`), so a plain wake never stands in for a parent's ring. B3, B4, B10: the calls switch is written in order (`callRingChain`, `callsStoreChain`), a boot read that fails leaves calls OFF, and `startLockTicker` (every 5 s) sends again a push or a write still pending (`callRingPending`, `callsStorePending`; test/call-app-wiring.test.mjs, "the calls switch is stored in ORDER…"). B5: an offline tablet that has not acted is said "נשלח — ימתין לחיבור המכשיר" (warn), never "נשלח ✓" (`wantText`, remotelogic.js; test/remotelogic.test.mjs).
- v1.3.1 — **REVIEW FIXES OF v1.3.0 (PLAN-1.3.1; RELEASED 27.12.2026 as tag v1.3.1; NOT RUN ON A DEVICE)**: (1) a family key is bound to its own fingerprint, `keyOwnerBinding` (REMOTE_CONTROL.md §4.1), so a merged `remoteOwner` cannot make a foreign key look like this account's; the v1.3.0 form is re-claimed by the first push that finds the same key in the account's document; (2) ONE write path for settings: `updateSettings` queues every write and `storeSettingsDoc` stores the whole document; (3) a command lives at least 30 s (ping 30 s), and the poll cadence stays below the shortest life with two send timeouts; (4) the peek clip sweep uses the database clock only when a device has measured it, and deletes nothing otherwise (§7.2); (5) a song that Drive holds in another folder of the tree is not covered by the folder line (`driveFolderExportPlan`; V1038.md known bound); (6) signalling: a side removes its own `callhangup` after two slow poll cycles even if the other side never reads it, `remote:sigjournal` lists every node written, and the start-up sweep removes what is left; the rules' `sig` branch still has NO count cap (a known bound, REMOTE_CONTROL.md §14.4); (7) `callDial` refuses while this device captures a peek; (8) under ANY lock (the rest break included) a call rings only when its sender is a PARENT's device, and a call from any other device is refused (decision of 27.12.2026: only a parent's call reaches a tablet during a rest; `remotelogic.commandGate` `callerParent`, the sender's standing read from its own card by `remote.js` `senderIsParent`; NOT in the released v1.3.1, whose calls were refused under every lock — v1.3.2 (29.12.2026) decided it); (9) switching remote control on asks for the notification permission in the same press (`POST_NOTIFICATIONS` was already declared); (10) the privacy texts in Hebrew and English are updated; (11) PiP-X is unchanged in code; (12) small fixes: `build()` fails closed, the enable reason, `handleOnDestroy` resets the instance, the manifest comment and the pin.js header, and a key rotation stores the NEW key before it empties the OLD mailbox (`wipeFamily(previousKey)`); (13) a command's receipt is written as `slow` before the command runs, and an SSE stream that closes is read at once; the PiP buttons name their own receiver (`KidsNativePlugin.PipActionReceiver`, declared `android:exported="false"` in both manifests and explicit on every API level; the dynamic receiver below API 33 is gone, review item 13c), and a device check of the buttons is still open. The device items are in docs/TESTING.md; IMPL-1.3.1.md holds the test counts. The version is 1.3.1 (package.json and package-lock.json; versionCode 10301) from the release commit, approved by the user on 27.12.2026.
- v1.3.0 — **THE OVERT PEEK: A CLIP OF UP TO TWO MINUTES, AND A LIVE VIEW ON THE HOME NETWORK, FROM AN ARMED TABLET** (user decisions 2026-12-25; design in [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md) §7.2 and §14.2) **+ REMOTE CONTROL PHASE 2: THE WAKE, DEVICE-ADMIN SCREEN-OFF AND AN ON-DEMAND LOCATION** (§14.3). **BUILT, TESTED IN NODE AND AGAINST THE EMULATOR, NOT RUN ON A DEVICE.** The overt peek was committed in f1d6ef1 and the second change set (calls, key ownership, PIN, wake, STUN switch) in b1571cd; Phase 2, the Drive-folder links lines, the PiP X close and the permanent service with the screen rule (REMOTE_CONTROL.md §8.2) are the release commit that tags v1.3.0. `package.json` says 1.3.0 (see the version gate). The video calls (§14.4) are part of the same tree and are recorded by their own entry.
  - **THE PERMANENT SERVICE AND THE SCREEN RULE (REMOTE_CONTROL.md §8.2)**: a controlled tablet keeps its connection with the screen off through `RemoteControlService` (native, `specialUse`). `remotehost.syncService` starts it only from the foreground and stops it; `remoteQuit` and `MainActivity.onDestroy` stop it too. A 25-second native beat writes the status. A command or want that needs the app waits for the screen, except the silent verbs (`remotelogic.SILENT_VERBS`), and the app is woken once for it. The pure rules are `servicePlan` and `screenPlan` in `remotelogic.js`. Tests: `remote-screen.test.mjs` (the pure rules), `remote.test.mjs` (the screen rule across two engines), `remote-wiring.test.mjs` (the one switch and the app's wiring), `remote-native.test.mjs` (the manifest and the service). Not verified on a device: Doze, swipe-away, reboot, the notification, the wake's full-screen launch (TESTING.md, "Permanent service and the screen rule (v1.3.0)").
  - **THE ONE CAPTURE MODULE**: [peek.js](www/js/peek.js) is the only file under `www/js` that names a capture API; [peeklogic.js](www/js/peeklogic.js) is its pure half and imports nothing. `test/remote-wiring.test.mjs` admits that one file and fails on any other. The manifest declares CAMERA, RECORD_AUDIO and MODIFY_AUDIO_SETTINGS (Capacitor's audio grant requests it along with RECORD_AUDIO), and with Phase 2 ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION and USE_FULL_SCREEN_INTENT: **THIRTEEN** declared permissions, pinned by name in `test/remote-native.test.mjs` (six in v1.2.x; the thirteenth, FOREGROUND_SERVICE_SPECIAL_USE, is the permanent service's). `firebase-messaging` also merges WAKE_LOCK, `c2dm.permission.RECEIVE` and ACCESS_NETWORK_STATE into the APK; the manifest's own comment says so, and the APK, not the manifest, is what is counted before anyone is told what the app asks for.
  - **THE WAKE (Phase 2)**: before a command goes to a tablet whose card says it is OFFLINE, the phone asks the family's OWN relay — a Google Apps Script web app, [tools/apps-script/wake-relay.gs](tools/apps-script/wake-relay.gs), deployed in the family's account — to send that tablet one high-priority FCM data message `{k: 'wake'}`. The wake carries NO command and reads nothing; the command is sent afterwards exactly as before, wake or no wake. A CALL's wake (v1.3.2) carries `c: 'call'` beside `k: 'wake'`: a type label under the relay's MAC (`|call`), never content. `KidsMessagingService` starts `CallRingService` for it and posts the plain notification for every other wake (REMOTE_CONTROL.md §14.5). Pure rules in [wakelogic.js](www/js/wakelogic.js) (imports nothing: the HMAC-SHA256 over `'wake|' + token + '|' + ts + '|' + nonce`, a 32-hex nonce per attempt, `WAKE_MAX_SKEW_MS` 120 s, the reply codes `bad`/`auth`/`replay`/`rate`/`gone`/`fcm`/`unavailable`, a `text/plain` body so the WebView sends no CORS preflight); [wakeclient.js](www/js/wakeclient.js) is the phone's side (`wakePlan`: offline target, relay configured, token on the card, at most once per target per `WAKE_GAP_MS` = 60 s; `sendWake`: one `replay` retried with a fresh nonce, the whole wake bounded by `WAKE_TIMEOUT_MS` = 8 s; its one request goes through the native HTTP bridge, `app.wakePost`); [wakesettings.js](www/js/wakesettings.js) holds the two synced ACCOUNT settings (`wakeUrl` — only `https://script.google.com/macros/s/<id>/exec` — and `wakeSecret`, 32 lowercase hex) and `newWakeSecret`, from which the remote tab's "🎲 סוד חדש" makes the secret with `crypto.getRandomValues`; the parent copies it into the relay's Script Property `WAKE_SECRET` and then saves it in the app. The relay checks the HMAC, the skew, a nonce cache (recorded before the rate decision) and its own limits (4 wakes per token per 10 minutes, 120 per hour), and holds the FCM service account in `SA_JSON`. The tablet's FCM token rides SEALED inside its device card (`remotehost.cardFcm`), never in a clear field. Native: `KidsMessagingService` acts only on data `k == 'wake'` and posts a notification on channel `kp_wake` (IMPORTANCE_HIGH, CATEGORY_MESSAGE) whose content AND full-screen intent open MainActivity (FLAG_IMMUTABLE). Firebase is optional at build time: `google-services.json` is gitignored and the plugin is applied only when it exists; without it nothing initialises and the card carries no token, so no wake is ever sent to that device.
  - **DEVICE ADMIN, SCREEN-OFF (Phase 2)**: `KidsAdminReceiver` + `res/xml/device_admin.xml` (policy `force-lock` only — no wipe, no password rules, no camera policy). A person activates it on the TABLET, from its remote tab ("הפעלת מנהל המכשיר" → the system's own screen; refused under screen pinning). While it is active Android does not let the app be uninstalled until it is deactivated. The `screen` command (`{action: 'off'}`) calls `lockNow` once: a one-shot lock, nothing persists it, and without the right the answer is `noadmin`.
  - **LOCATION (Phase 2)**: ONE point per `locate` command, judged on the tablet by `judgeLocate` (native → not-armed → not-foreground → no-permission) and read through the native bridge only (last-known fix if under 2 minutes old, else one update, 6 s timeout). The location switch is a parent's switch in the tablet's remote tab, kept in THIS device's Preferences (`remote.loc.armed`), OFF by default, never synced — unlike the peek's arming, it survives a restart. ⚠️ The permission is only READ (`locationPermission`) during a read, and a read never asks for it. The grant is ASKED only when a parent arms the switch, on the parent's own press (`setLocArmed` → `platform.locationRequest` → `KidsNative.locationRequest`, Android's own dialog). A refusal writes nothing and leaves the switch off; a read without the grant is refused `no-permission`. A banner shows before every read (`#loc-banner`). Each point is sealed with the family key (the file name as associated data), uploaded to the family's own Drive under its own tag (`kpLoc`) and name (`kids-player-loc-<at>-<token>.kploc`), and listed by the parent's tab as a history with an https Google Maps link (opened by the native opener, never by the page). A 30-day launch sweep (`sweepLocationPoints`, at most 25 a pass) deletes only files carrying that tag AND a point file's name, dated by Drive's own stamp, never the backup's id. Orchestration in [locationsession.js](www/js/locationsession.js) (imports only locationlogic.js; every I/O injected).
  - **FULL-SCREEN INTENT**: USE_FULL_SCREEN_INTENT is declared for the wake's notification; on Android 14+ it is a special app access the person holding the tablet must allow (Settings → Apps → Special app access → Full screen notifications). Without it the wake arrives as an ordinary heads-up notification.
  - **THE PiP WINDOW'S X CLOSES THE APP** — via `KidsNativePlugin.closeDismissedPip` (native: `finishAndRemoveTask` after 350 ms, then `System.exit` 1.5 s later; never under screen pinning). **Not verified on a device.** This replaces the "✕ pauses in place" behaviour the v1.1.0/v1.1.1 entries below describe.
  - **A DRIVE FOLDER EXPORTS AS ONE LINK** (`linksfile.driveFolderExportPlan`): an imported Drive folder tree travels in the links file as one `drive.google.com/drive/folders/<id>` line instead of one line per file, and importing that line walks the folder from Drive again. **A file rides on the line only if the walk would bring it back**: it is a Drive file, it sits in a folder of that tree, and THIS device's last complete walk of that tree saw it in one of the tree's own Drive folders (a device-local walk record, meta `drivewalk:<scope>`, replaced by every walk, never in the Drive document; a truncated walk records nothing); anything else keeps its own line. **EVERY tree is HELD** (no folder line, one line per live file) while the profile holds any parked (rejected or pending) Drive file or any deleted one (a `file:drive:` deny key), and when the deny list cannot be read: a parked file's home cannot say which Drive tree it is in, and a rejection leaves no tombstone. **On import**, the folder lines share the list's ONE denied question (listed first, their removed files added to it, each target against its own tombstones; the walks run after the answer with their own question suppressed); at most `LINKS_FOLDER_IMPORT_MAX` (25) folder lines per import and `LINKS_FOLDER_FILES_MAX` (5000) listed files, the rest refused and said; a folder id is checked against the export's own pattern; a `# הוסר` row wins over the walk (not added, not asked, no tombstone); a links-import walk never re-files a song from the loose list; a cut walk, unread sub-folders and skipped removed files are said. Full text: [docs/V1038.md](docs/V1038.md) (Known bound). This supersedes the v1.0.93 "KNOWN BOUND" below.
  - **NOT VERIFIED (Phase 2)**: nothing above has run on a device — FCM delivery, the notification and the full-screen launch, the device-admin activation and `lockNow`, the location prompt, banner, read and history, the relay deployed in a real Apps Script project. The device items are in [docs/TESTING.md](docs/TESTING.md), section "v1.3.0 device checklist".
  - **ARMING**: a switch in the tablet's remote tab, behind the parent code. The approval is kept in the device's own preferences (`remote.peek.armed`, read once at boot, as `'1:' + tag` of the family key it was given under), so it **survives every restart of the app** until the parent takes it away. Switching remote control off, or replacing the family key, takes it away at the first moment the device sees the new state (boot, or the settings write that brings it: `familyKeyMaybeChanged` → `peekCapture.recheck`); the same check runs at each arming and each start. An unreadable key fails closed: at boot the stored value stays and nothing is armed; at a check or a start the approval is taken away. It is never synced. Arming asks for the camera and the microphone; a refusal leaves it off, and an approval the store refuses is not kept. Taking it away ends a running peek first (`disarmed`).
  - **A PEEK**: the phone sends `peek {action: 'start', session}`. The tablet judges it in a fixed order (`judgePeek`: `native`, `not-armed`, `not-foreground`, `peeking`, `covered`, `no-permission`, then `ok`), refuses with the first failing word, and opens no camera. A judged start records under a banner that cannot be switched off, with a chime at the start and every 30 s, and a two-minute cap after which the clip ends by itself; the parent may stop it earlier (`{action: 'stop'}`). It ends on `background`, `covered`, `disarmed`, `error`, `timeout` or `parent`, each one an activity-log line.
  - **THE CLIP**: sealed with the family key (`clipSeal` → `sealBytes`, the file name as the associated data) and uploaded by the TABLET to its own Drive folder ("הצצות KidsPlayer") under its own tag (`kpPeek`) and name prefix (`kids-player-peek-`), as opaque bytes (`application/octet-stream`). Only a SEALED clip may use that type (`multipartEnds`, `OPAQUE_MIME`). The phone lists by tag, downloads, checks the size, opens and plays it; the type is read from the bytes (`peekClipType`). Clips older than 30 days by Drive's stamp are deleted for good at launch on whichever device opens the app (`sweepPeekClips`, at most 25 per sweep).
  - **LIVE VIEW**: WebRTC between the two devices, signalled through the sealed `sig/<session>/phoneoffer` and `sig/<session>/tabanswer` nodes (AAD = the node's identity, so a copied ciphertext opens nowhere). `iceServers: []`: host candidates only, so the picture works on the same local network and nowhere else. Outside it only the clip is available.
  - **THE RULES CHANGED**: `firebase/database.rules.json` gained the `sig` node, and the emulator (`tools/fake-rtdb.mjs`) and `test/rtdb.test.mjs` agree with it. **The live database must be given the new rules** (REMOTE_SETUP.md, a user action). Until then the live view cannot connect; the clip still records and uploads.
  - **VERSION GATE**: `PEEK_FROM = '1.3.0'` (`remotelogic.js`). A phone offers the peek only to a tablet that reports 1.3.0 or later. `package.json` was 1.3.0 in the v1.3.0 tree, so a build of that tree reported 1.3.0 and was offered the peek; a `-dev` build counts too (`semver` reads the three numbers). 1.3.0 is the version the release tag v1.3.0 carries (released 27.12.2026 on the maintainer's go-ahead).
  - **FOUND BY A TEST, NOT BY READING**: the multipart encoder admitted only `video/*` and `audio/*`, so every clip under 5 MB would have been refused before it left the tablet. Fixed by `OPAQUE_MIME`, admitted only with `{opaque: true}`.
  - **TESTS**: `peek.test.mjs` and `peeklogic.test.mjs` (new); `remote.test.mjs` (the offer and the answer cross the mailbox sealed and open only under their own session and name; malformed names are refused before any network call); `drivemedia.test.mjs` (the clip's upload, listing, download and sweep); `remotelogic.test.mjs` (the `remotePaths` shape equals the rules).
  - **NOT VERIFIED**: the banner and the chime on a device, the arming prompts, the camera opening, a real WebRTC link on a LAN, the upload from the tablet's WebView, the playback on the phone, the launch sweep, and the recorded-message camera button's first-use prompt (CAMERA is declared now, so the WebView may ask for it on first use). The device items are in [docs/TESTING.md](docs/TESTING.md), section "Overt peek (v1.3.0)".
  - **VIDEO CALLS (§14.4)**: built in the v1.3.0 tree, NOT run on a device. On by default per device (`remote.call.off`; the switch is in the device's own remote-tab card, behind the code). The home button (`#home-call-btn`) appears only where a camera and another callable device exist, never on a TV box. The callee judges a `call` ring (`calllogic.judgeRing`); the caller's lens opens at its own tap on a device in the picker, the callee's at its own tap on the answer button. `iceServers: []` by default: host candidates only, so the local network and nowhere else. The family's switch (`callStun`, synced, OFF by default, `callstun.js`) adds the one public STUN server `stun:stun.cloudflare.com:3478`; `peek.js` drops every server but STUN, so no TURN server ever carries the media (test/call-stun.test.mjs). The media is not recorded (`createCallMedia` builds no recorder). The signalling values `calloffer` / `callanswer` / `callhangup` are sealed and removed when the call ends. Leaving the screen ends a call (`background`); a fullscreen video or the site viewer ends it (`covered`). Not verified on a device: the ring, picture and sound both ways, the echo, a call across two networks, the first-call prompt.
  - **KEY OWNERSHIP, PIN AND CADENCE** (this change, v1.3.0): the owner binding (REMOTE_CONTROL.md §4.1), the PBKDF2 PIN record (`pin.js`), the idle poll (§9). The device items are in [docs/TESTING.md](docs/TESTING.md), section "Calls, key ownership, PIN and idle cadence (v1.3.0)".
- v1.2.1 — **A RECORDED MESSAGE SURVIVES THE TRIP TO THE CAMERA APP** (field report on v1.2.0,
  the family's own phone: "after recording (or picking) the send section closes, the recording is
  gone, and send says none was chosen"). Cause: the trip to the background empties the engine's
  device view (`teardown` / `unwatch`), and the parent tab's `paintDevices` deleted every card the
  still-empty list did not name; the card came back a second later, closed, without its file. Fix:
  the whole-list rule above, a `listed` flag the engine sets only after a full registry pass, and
  `holdCard`. Tests: `cardLeaves` (unit); `state().listed` on two engines with the phone's cipher
  slowed ON PURPOSE (the gap is one decryption wide — unslowed, the in-process cipher finishes
  between two turns of the test loop and the guard stayed green in 3 of 5 runs); source guards on
  `paintDevices` and `holdCard`. Every planted regression in the change (31: the flag, the rule, the
  gate, the hold, the rebuild) turns a test red for its own reason. Browser (preview, a stubbed
  tablet, the real pick path with the native picker stubbed): a file chosen, the registry left
  unwhole for 2.8 s — same card node, file kept, section open, "מתחבר מחדש" shown; then the tablet
  really leaves and its card is removed.
  + **THE WEBSITE LOCK, "נעילה לאתר" — IN 1.2.1, WITH THE FIX** (the user's request; four decisions,
  only the profile's approved sites, by id, never a typed address; the whole site, never
  a page; it replaces an app or folder lock on the same profile; released in the same release). The
  parent's section gains a picker of the profile's approved sites and a 🌐 button, with the same
  duration field and padlock as the other locks. Pure rules in `remotelogic.js` (`WANTS.contain`
  reads `site`, `containPlan`, `SITE_ID_RE`, `SITE_LOCK_FROM`, `siteLockSupported`, the `no-site`
  answer). Tablet side in `app.js` (the invariant above; `applyRemoteContainWant`,
  `landOnLockedSite`, `settleRemoteLanding`, the tile and approval redirects). Phone side in
  `ui/remotepanel.js` (`containSection`, `refreshSiteChoices`, `paintSiteLock`). Tests: eleven new
  (1157 → 1168): the want's shape and refusals, the plan, the version matrix, the sentence; two
  engines — a site lock reaches the tablet as its id and duration, a refusal is answered and is not
  a lock that ended, an address is never sent as a site; and the wiring guards (the tablet's
  refusals in order and the grain, the redirects, the owed landing, the picker by id with no address
  field, the version gate). The site-lock guards are proven red by 20 planted regressions across the
  three modules, each red on exactly one test, each mutant parsed first, every file restored and
  hash-checked. The pre-release review (one independent, read-only reviewer; six findings, each
  checked against the source) produced five fixes, each guarded by a test proven red on a planted
  regression (nine more planted regressions, 29 for the site lock in all), and one bound recorded
  rather than changed: the containment commands name no profile (REMOTE_CONTROL.md §8.1). The
  tablet-side fixes are not browser-verified; TESTING.md's item 12 covers the expiry on a device.
  Browser (the dev server, this session): the real panel mounted over the dev origin's
  own engine and emulator, with a stubbed device list and a captured send — a 1.2.0 tablet: the
  button and the picker disabled, with the version note; a 1.2.1 tablet: both enabled, the picker
  listing the profile's two approved sites; a press sent `contain {mode: 'site', siteId, durationMs:
  0}` (0 = until released); a hand-made address in the picker was refused in the browser and nothing
  was sent; the console was clean. NOT proven in a browser: the tablet side (the native viewer and
  the tablet's boot) — TESTING.md's device checklist. RELEASED 2026-12-25 as v1.2.1 (GitHub release
  v1.2.1, package.json 1.2.1, versionCode 10201; the signed APK verified, same signer as v1.2.0, the same
  nine permission entries). The first `release.sh` run stopped at its signature check before publishing:
  `apksigner` runs `exec java`, and the shell's `java` was the macOS stub, so `apk:verify` must be run
  with the Homebrew JDK on PATH (`PATH=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home/bin:$PATH`).
- v1.2.0 — **שליטה מרחוק: A PARENT'S PHONE CONTROLS A CHILD'S DEVICE — END-TO-END ENCRYPTED,
  FREE FOR GOOD, AND WITH NO SERVER OF OURS** (user request: "פיצ'ר … שיאפשר להורה שליטה
  מרחוק בטאבלט ובאפליקציה", from the same app on the parent's phone, on the same Google
  account; "הפקודה תגיע תוך מספר שניות ולא דקות"; "חינמי לחלוטין ולטווח ארוך" and "ללא הזנת
  כרטיס אשראי אצל ספק כלשהו"). The standing rules are in "Hard invariants" above; the design,
  the threat model and the phases are [docs/REMOTE_CONTROL.md](docs/REMOTE_CONTROL.md); the
  one-time database setup is [docs/REMOTE_SETUP.md](docs/REMOTE_SETUP.md) (Hebrew, a sibling
  of GOOGLE_CLOUD_SETUP.md).
  - **WHAT SHIPS (Phase 1 — everything but the overt peek — FOREGROUND only)**: a 7th parent tab, "שליטה
    מרחוק", on every device behind the parent code. Per DEVICE, never per profile. Momentary
    commands — pause/resume/next/stop, play a chosen video, home, exit, refresh the library,
    switch profile, volume, "find the tablet" (ring), a written or spoken message, **a
    RECORDED message** (a video or a voice note from the parent's phone) — and
    standing requests that survive an offline tablet: a rest lock (timed or until released),
    a lock onto the app / a folder / the whole tablet, a volume ceiling with an optional
    button lock, and screen dimming. Every press gets two answers, "נשלח" and "בוצע" (or
    "לא בוצע — <why>"); a repeated press inside a parent-set window is one press.
  - **WHY NOT OneSignal (the user's first idea)**: sending a push needs the REST API key, and
    a key inside a public APK is a key everyone has — anyone could push to every family's
    devices; hiding it needs a server, and every free "secret manager" wants a card. Push is
    also minutes-late under Doze, which the "seconds" requirement rules out for a foreground
    feature. A database stream answers in under a second with nothing to hide.
  - ⚠️ **"PATH K": IDENTITY IS POSSESSION OF A FAMILY KEY THAT LIVES IN THE FAMILY'S OWN
    DRIVE DOCUMENT — NOT "Sign in with Google → Firebase Auth", WHICH WAS THE APPROVED
    DESIGN.** Replaced during implementation, same experience for the parent (same Google
    account ⇒ same family, nothing to pair), for four reasons measured in this codebase:
    Firebase Auth needs an ID token, i.e. the `openid`/`email` scopes — and the app's
    test-pinned invariant is **`drive.file` only** (`GoogleAuthPlugin` returns an access
    token and no identity); it stores commands in PLAINTEXT, readable by Google and by
    anyone a rules mistake admits; it adds a provider, SHA-1s, a web client id and
    `google-services.json` to the setup; and it cannot be tested off a device. With a key in
    the Drive doc the database holds only ciphertext, a rules mistake exposes ciphertext and
    lets strangers write noise, and two real engines run against an emulator in node.
    **The cost is stated, not hidden**: there is no server-side "who", so what an outsider
    can still do is longer than "nothing" (REMOTE_CONTROL.md §4.4 — availability only).
  - ⚠️ **A REQUEST FOR SECRET REMOTE RECORDING OF THE CHILD WAS DECLINED**, and the user
    accepted the overt alternative ("כן, הצצה גלויה בלבד"). Camera, microphone and location are
    therefore NOT commands, and the suite fails if a capture API appears anywhere (see the
    invariant). **Approved for Phase 1 but NOT BUILT**: the overt peek (a clip to Drive, a
    live view over the home Wi-Fi). It is the first thing that would make the app ABLE to
    capture, its whole safety argument is behaviour only a device shows, and this version
    was written with no Android SDK and no device — REMOTE_CONTROL.md §14.2 says why it
    waits and fixes its design constraints. Phase 2 (a wake
    while the app is in the background, device-admin screen-off, location with history in
    the family's Drive) and Phase 3 (child-to-child calls on the home network) are future
    sessions — §14.3 and §16 are the handoff.
  - **A RECORDED MESSAGE FROM THE PARENT — BUILT SO THAT THE APP STILL CANNOT RECORD** (the
    user: "ההורה יוכל להקליט סרטון וידאו או קול ולהקפיץ לילד חלון עם הסרטון או עם הקול";
    REMOTE_CONTROL.md §7.1). The obvious build — `getUserMedia` + `MediaRecorder` — needs
    `CAMERA` and `RECORD_AUDIO` in the manifest and a capture API under `www/js`: the first
    half of exactly what was declined, in every family's APK, for a feature that only ever
    needs the PARENT's lens. Instead the recording is made by **the phone's own camera
    app** (the page's one `capture` input) or picked as a file (a voice note from any
    recorder), and the app is handed a finished file. It travels as a file in the family's
    own Drive (the unchanged `drive.file` grant — one request up to 5 MB, an upload session
    above it, 64 MB at most) and only its Drive id travels as a sealed `media` command;
    the tablet asks Drive what the id is, fetches it and shows a card (▶, or "play at
    once"). Kept at least a day, deleted for good by the next upload. ⚠️ **The recording
    is NOT sealed with the family key**: it is protected the way the backup is, by the
    Google account — stated as a residual risk (§4.7) and in the public privacy policy.
    Its accepted limits are §7.1's "Known bounds", written down so that nobody "fixes"
    one by accident.
  - **THE LAYERS** (the layer order holds; nothing new is imported "upwards"):
    `remotelogic.js` (every decision, pure, imports nothing) → `remotecrypto.js` (WebCrypto
    only) → `rtdb.js` (REST + SSE over the WebView's own fetch; three stream failures ⇒ a
    5 s poll, so a blocked stream costs latency, not function; v1.3.1, review item 13: a stream that closes is read at once) → `remote.js` (the engine;
    everything injected) → `remotehost.js` (the ONE place that builds it, and the family
    key's only home) → `ui/remotepanel.js` (the tab) → `app.js` (the tablet-side handlers,
    `initRemote()`). Beside them, for the recorded message: `medialogic.js` (pure, imports
    nothing — what may be sent, what the tablet accepts, the card, the retention plan) and
    `drivemedia.js` (the Drive door: imports only those rules, and `fetch`, the token, the
    clock and the timers are handed in). No SDK and no bundler were added.
  - **FIVE EXISTING GUARDS MOVED, EACH DELIBERATELY** — read these before "fixing" a count:
    `maybePullDrive` has **4** call sites (the 4th is `forcedBackupPull`, which waits for an
    entry refresh in flight BEFORE it pulls — the v1.0.25 race, pinned); the boot play nudge
    is armed in **2** places (`armBootPlayNudge(` count 3 — the remote `play` has no finger
    on the screen either, and each chain ends itself when the video is not its own); the
    parent view's `onLeave` is a block whose FIRST statement is still `closePreview()`;
    `PARENT_TAB_IDS` has a 7th id; and the v1.0.95 kiosk-key guard now reads the kiosk
    gate's OWN block — `dispatchKeyEvent` gained a second `return true;` above it (the
    volume policy) and the whole-method match was satisfied by that line alone, plant-proven
    green with the kiosk branch returning false.
    The recorded message moved **two more**: the modules that may carry the `drive/v3`
    REST literal are three (`drive.js`, `drivemedia.js`, `gdrivepub.js`), and the kiosk's
    deliberate-departure guard counts **four** picker clicks, each behind `allowLeave()`
    (the camera app and the recording picker leave the app like the import pickers do).
    And it added one beside the first — found when these documents were read against
    the code one last time: the UPLOAD endpoint is another path (`/upload/drive/v3`)
    which that guard's pattern does not see, so it has its own exact list — `drive.js`,
    `drivemedia.js`, and `medialogic.js`, which is pure and only RECOGNISES Drive's own
    upload-session address before a recording is sent to it.
  - **NATIVE, BOTH COPIES BYTE-IDENTICAL, NO NEW PERMISSION** (the manifest still declares
    SIX): `getDeviceStatus`, `setVolume`, `setVolumePolicy` (the ceiling is enforced where
    the volume lives — a volume-changed receiver and `volumeKeyBlocked`, asked FIRST in
    `dispatchKeyEvent`, ahead of the kiosk whitelist that hands volume keys to the system),
    `setBrightness` (this window only), `speak`/`stopSpeaking`. The manifest gained a
    `<queries>` entry for `TTS_SERVICE` — a package-VISIBILITY declaration, not a
    permission: without it TextToSpeech binds to nothing on Android 11+ and the parent's
    spoken message is silently never said. A second entry, `VIDEO_CAPTURE`, is the
    recorded message's whole native footprint: the WebView opens the phone's camera app
    for the page's `capture` input only if it can SEE an app answering that action.
    `<queries>` is pinned to exactly those two — what an app can see of the other apps on
    a child's device is part of its privacy surface.
  - **FOUND WHILE WRITING THE DEVICE CHECKLIST, NOT BY A TEST**: the native side already
    reported `volumeFixed` (a TV box behind a television) and nothing in JS consumed it — a
    volume level or a ceiling sent there was acknowledged "בוצע ✓" over a volume that never
    moved. Pure `remotelogic.fixedVolumeRefuses` now answers `native` for a level, a real
    ceiling and — since the review — a BUTTON LOCK (on a television the SYSTEM handles the
    volume keys, and what a lock holds natively is a level that device cannot set), and
    NEVER for a release (a release that says "not supported" would leave a limit nobody can
    take off). Every doubt is "go ahead": unreadable facts are the common case (a browser,
    an older build).
  - **THE PUBLIC PRIVACY POLICY CHANGED WITH THE CODE** ([docs/privacy.html](docs/privacy.html),
    the page Google's OAuth verification points at): "nothing is transferred to anyone" is no
    longer true once a parent switches this on, so the page now says what travels
    (ciphertext), what the database operator can still see (addresses, random device ids,
    the NAME of a standing request, sizes, timing, the IP), when a device reports its state,
    and how it is deleted. **And the backup is no longer the only Drive file the app
    touches**: the page now says that a recorded message is kept in the family's own Drive
    for at least a day and deleted by the next send, that it never passes through Firebase
    and is NOT end-to-end sealed, and that the app holds no camera or microphone
    permission (GOOGLE_CLOUD_SETUP.md's "why only `drive.file`" says the same). No Google
    scope and no Android permission was added.
  - ⚠️ **THE FREE PLAN IS SHARED BY EVERYONE ON ONE BUILD, AND IT FAILS CLOSED FOR A MONTH.**
    Spark = 100 simultaneous connections, 1 GB, 10 GB/month, no card — verified against
    Firebase's own docs (2026-12-21) — and a project that exceeds a monthly quota is switched
    OFF until the next month. A database baked into the APK (`REMOTE_DB_URL` in the
    gitignored `keys.local.js`) is one project for every family on that build; the built-in
    remedy is the tab's "מסד נתונים משלנו", a synced per-family override. **Whether to bake
    one in is the builder's decision**, and both ways are in REMOTE_SETUP.md. **For the
    published build it is decided (the user, 2026-12-24): it ships one** — no family sets
    anything up, and the cost was stated first: anyone on the internet can spend that
    project's quota (REMOTE_CONTROL.md §4.4 — availability only, nothing can be read or
    commanded), an outage is every family's at once, and the project's Usage tab is looked
    at after each release.
  - ⚠️ **AN INDEPENDENT REVIEW BEFORE RELEASE — THE USER'S GATE ("לבצע code review שהכל תקין
    לפני השיחרור") — AND IT WAS NOT A FORMALITY.** Four reviewers that had not written the
    code (engine, security, native, app wiring) read it cold; every finding was verified
    against the source before it was acted on, and each fix carries a test proven red.
    What they changed, in the order of what would have hurt most:
    - **Three PRE-EXISTING bugs, older than this feature, that the family key made
      dangerous**: a settings write over a failed read erased the whole store; the Drive
      backup could be built from — and applied over — an unreadable settings map; the
      parent gate offered "choose a new code" when it could not read whether one exists.
      (The invariant: "what could not be read is never taken for empty".) And a fourth,
      found in passing: **a break that ended under a websites lock dropped the child on
      the videos gallery** (`leaveLockedScreen`, since v1.0.67) — it now returns to the
      websites screen and reopens a locked site.
    - **The clock.** A command was judged, a receipt stamped and a device announced on a
      clock the session had only *tried* to measure; every interval ran on the wall clock,
      so a clock set back an hour stopped polls, leases and clock checks for an hour.
      Now: the strict `clockOk` gate, a monotonic clock for intervals, a jump detector.
    - **Receipts.** A network that died under an answer lost the receipt for ever (and the
      command stayed in the inbox to be refused as a duplicate); a replay of an answered
      command was answered again. Now receipts are owed on disk until written, once.
    - **Standing requests.** A queued "lock" flushed late could land AFTER a newer
      "release" and win; a genuine older request could be put back over a newer one that
      was not yet applied, and the phone said "sent". Now: one write at a time per node, a
      read before a late write, and "sent, but not confirmed — send again".
    - **What the mailbox's operator could read off sizes**: 14 command types sealed to 10
      distinct lengths. Now one padded bucket for every ordinary message.
    - **Floods.** An inbox or a registry too large to read made the device retry the same
      megabyte every five seconds off the family's monthly allowance, and a registry filled
      with junk looked like a complete list. Now: a blind purge of the command branch, polls
      that thin out to five minutes, and a line that says the mailbox was flooded.
    - **The rules**: node NAMES are now part of the shape (a stranger's noise can only sit
      under names a device would use), and `tools/fake-rtdb.mjs` enforces the same.
    - **Native**: a positive ceiling smaller than one volume step muted the tablet; the
      phone could be shown "7%" under a 5% ceiling; a button lock did not hold the level
      against changes made outside the app; the dimming floor (5%) is enforced natively
      too; an unreadable volume was restored as mute after the siren.
    - **The tablet-side handlers**: a parent's pause under a message card was undone by the
      card's dismissal; `play` could open a video out of another child's library; a child
      locked for an hour from a phone came out of it straight into the profile's own break
      ("the tablet rested"); a card was drawn UNDER the native website viewer; a lock, "home"
      and a profile switch were drawn under a video's fullscreen; launching into a lock
      showed the folder for five seconds; the parent code on the break screen silently
      cancelled a remote lock that had not started; the siren's volume could be restored
      under a second ring.
    What was NOT changed and is stated instead (REMOTE_CONTROL.md §4.4, §4.7): an
    address-holder can still cost availability and quota, and can roll a standing request
    back until the tablet applied it.
  - ⚠️ **…AND A SECOND REVIEW, OF THE RECORDED MESSAGE** — two more reviewers that had not
    written it, under the same rule: every finding verified against the source first,
    every fix with a test proven red. What it changed:
    - **A video could play under the siren, at the siren's full volume — through three
      doors.** Only the FIRST card paused the video, so one that had started again under a
      message card (a parent's "play", a headset key) was still playing when the siren
      came; the count to the next video ran on under a card and OPENED the next one
      there; and the launch-time play nudge could kick a video a card was holding. Now
      every card pauses, the count and the nudge wait, and a backstop catches the door
      nobody thought of (the invariant above).
    - **A Drive sign-in that never answers hung the tablet's answer and the "send" button
      for ever** — the native authorization has no timeout, and a silent request joins a
      consent screen left open. And a slow authorization was reported as a slow TABLET,
      because the token's wait stood outside the question's deadline.
    - **A full-size recording was cut on a slow line**: one fixed five-minute wait cut
      64 MB on anything under ~1.8 Mbit/s, and a cut upload starts again from nothing.
    - **"No room in Drive" for a Drive with plenty**: a rate limit is a `403` too, and its
      message speaks of a "quota". Full is now told by the reason Drive names.
    - **A recording chosen while another was on its way** was dropped unsent when the
      first went through, and after a send that did not go out the line described the
      first while the second was the one chosen (`mediaKeptAfterSend`). (A failed
      UPLOAD still says why the first one failed — the newer choice stays chosen and
      the next press sends it.)
    - **Nothing would ever have been swept after a large upload**: an upload session's
      last answer can come without the creation time, and the sweep measures from
      nothing else. It is now asked for.
    - **An older recording could come up over a newer one**; **a recording played in the
      floating window**, where its card and its "close" cannot be seen; and **on a TV
      the remote's OK stayed on a button that had left the card** — or, once a video had
      been opened under a card, drove that video while no arrow could reach the card's
      own button (`mediaCardFocus`; `ui/dpad.js`).
    - Found in the browser AFTER those fixes, and caused by one of them: now that the
      count waits under a card, a card could leave while the ENDED video was still
      "current" — and its release pressed play on a player that was over. What finished
      is not held.
    **Noticed earlier, FIXED in the 1.3.0 tree** (older than this feature; it was left for its own
    change): a TV remote's OK — and its left/right — during the count to the next video no
    longer reach the player that has just finished. `tvKeyIntent`'s `over` answers `ignore` for those
    keys while the count is up, and `ui/dpad.js` supplies it from `#autoplay-next`. Pinned by
    `player.test.mjs` and `remote-wiring.test.mjs`; the device item is in TESTING.md (Continuous play).
  - ⚠️ **…AND A THIRD, OF THE WHOLE FEATURE ONCE IT WAS COMPLETE** (the user: "בצע code
    review מעמיק, תבדוק את הפיצאר טוב טוב ותוסיף טסטים") — the whole diff read again, hunk
    by hunk and file by file, under the same rule. ⚠️ By the session that WROTE the code
    this time: thorough, not independent — the two reviews above are the independent
    ones. Eight findings; what they changed:
    - **The forward-only rule could be walked around** (security): it compared a status
      or a card with the one HELD, and junk over the node, a delete, the tab closed or
      the app in the background each emptied what was held — the old envelope put back
      afterwards was shown as news. Now measured against the newest stamp ever seen (the
      invariant above).
    - **A siren that was interrupted left an unlimited tablet at 100%**: a remote "exit"
      mid-ring, the app closed or killed. Now the exit ends the siren first and the next
      launch settles what a dead one owed (the invariant above).
    - **A tab opened and closed in one breath stayed watched** — `watch()` resumed after
      its `await` over an `unwatch()` that had already run: an open stream and a lease
      every 30 s for a screen nobody was looking at. The last call wins now (`wantWatch`).
    - **A written message left the previous message's voice reading over it** — only a
      spoken message flushed the speech queue. `stopSpeaking()` has exactly 2 callers.
    - **A recording went on downloading after its card was closed** (up to 64 MB, on a
      child's connection). `releaseRemoteMedia` now gives it up (`m.stop`, an AbortSignal
      through `drivemedia.download`; `m.stop` is named exactly twice).
    - **The family key's three writers had never been RUN by a test** — `remotehost.js`
      was pinned as text only and absent from the coverage report; nor had
      `settings.onSettingsWritten`. `test/remotehost.test.mjs` drives the app's one engine
      against the emulator, a store whose read can fail and stub backup hooks.
    - One finding was WRONG and is recorded as such: "the first lease of a session is
      stamped on an unmeasured clock and not written again" — `hello()` already writes it
      again the moment the measurement lands. A test and a plant now pin that.
    Its plants found two EQUIVALENT conditions in the new `ringLeftover` (a `typeof`
    beside `Number.isFinite`, an upper bound no real volume can cross) — deleted, not
    pinned. ⚠️ **And a line that only LOOKED equivalent**: the trim in `writeRemoteDbUrl`
    survived every test and was deleted on the belief that a `type=url` field hands its
    value over stripped. It does not — the browser strips a value set by SCRIPT, never
    one a person typed (probed in Chromium before this was called done) — so a field
    cleared down to one stray space would have answered "not a usable address" instead
    of what REMOTE_SETUP.md promises, back to the build's own database. The line was
    unkillable for another reason: the one test that could show it CLEARS the family's
    address, and the host would then run on the build's database, named in a gitignored
    file. The decision is a pure rule now (`rtdb.typedDbUrl`, node-tested — and a value
    that is not text clears nothing); the host only obeys it, source-pinned.
    **"Equivalent" is a claim about every caller's world: measure that world before
    deleting the line.**
    And one survivor was a test that WAITED where it should have LOOKED: the reset's own
    refresh could be deleted with the suite green, because the test polled for the new
    mailbox and the settings write gets the engine there by itself, 50 ms later. It now
    asks at the moment the reset answers. **A test that waits for an outcome cannot tell
    which of two layers produced it.**
    ⚠️ **And the last full pass was not a formality either** — three things only it
    could find. (1) **Two of the new tests were FLAKY**: each asserted at once what the
    cipher finishes a moment later (WebCrypto works off the main thread). One failed
    once in six runs; the other was green in forty runs alone and red once in 72 run
    side by side. Both now wait for the thing they assert, and 120 parallel runs and
    twelve parallel runs of the whole suite are green. *A new test is run in parallel,
    many times, before it is trusted.*
    (2) **The fix for the written message broke four OLDER plants**: an `else` now
    follows the speak, so every plant that inserted a statement after that `if` had
    stopped parsing — and stayed red, on the right guard, because a guard reads text.
    Only the parse pass over every suite shows that; it is part of the run, not an
    extra. (3) **Two new assertions had never been the one that failed**: one stood
    below a count that always refused first (it moved above it), one pinned a line no
    plant had touched (a plant now reads a muted tablet's level as "unknown" — the
    tablet that would have been left at 100).
    Browser-verified on the two-origin rig (the list is in TESTING.md); the launch after
    a dead siren needed the native stub BEFORE the app booted, so the app was booted in a
    same-origin frame whose window carried it.
    ⚠️ **And the browser found what no reading had**, driving the tab's two address
    fields the way a person types, on the final code. The family has ONE database
    address and the tab TWO fields for it (the setup box while nothing is configured,
    "מסד נתונים משלנו" under the advanced settings) — and each answered on its own
    line and knew nothing of the other: the address cleared in the advanced field and
    a new one saved in the setup box left "הכתובת נמחקה" on screen beside "נשמרה",
    over an advanced field that still said "none defined" and whose Save would have
    cleared the address just stored. Both buttons now go through ONE `saveUrl` (the
    older answer leaves the screen, the advanced form shows what is stored); the two
    advanced answers are taken off when the tab is left, like every other answer to a
    press; and **both advanced forms are read again when a visit starts**
    (`reloadForms`, once per visit) — the page keeps the tab's DOM between visits, and
    a form still showing an address another device has since replaced writes the old
    one back, for the whole family. **A form that shows old values writes old values
    back.** DOM, so pinned at source level and driven in the browser: both
    directions, and across a visit with the stored values changed while the tab was away.
    ⚠️ **…and then the fix was driven like a feature, and four more came out** — the
    same form, asked what happens while the tab stays OPEN (a backup pull lands under
    it: the parent screen is where a parent comes back to from the phone, v1.0.49),
    and — for the first time — on a build that SHIPS a database (every earlier pass ran
    on a copy that ships none, where a removed address hides the whole section).
    (1) **The address form went stale mid-visit**: read once per visit, it went on
    showing, and offering to save, the address another device had just replaced. It
    follows the ENGINE now — the host builds a new one for exactly one reason, the
    address changed (`urlEngine` in `paint`) — and never a timer, which would take
    away what is being typed. The same-press windows have no such signal and follow at
    the next visit: a known bound.
    (2) **Focus is not an edit.** The reload skipped a focused field, so a field that
    was only tapped kept the old address, one press from being saved back. It skips
    only a field whose text is no longer what the form put there (`urlLoaded`).
    (3) **An answer does not outlive what it was said about.** The advanced section
    kept "נשמר ✓" and "הכתובת נמחקה" while it was off the screen and showed them again
    when it came back; and "הכתובת נמחקה" stayed beside an address that had just
    arrived from another device. An answer leaves with its section (`paintAdvanced`)
    and the address answer with the address (`paint`) — while a save of this tab's
    own NAMES the engine it built (`urlEngine = remoteNow()` in `saveUrl`), or the
    next repaint takes its answer for an old one: without that line the answer was
    gone 100 ms after it appeared, measured in the browser on a planted copy.
    (4) **A removal that reached nobody said so to nobody.** With no working backup a
    SAVE warned that the other devices were not told, and a removal answered as a
    plain success — while those devices stay on the address this one has just left,
    in another mailbox. `remotelogic.urlResultText` warns for both now.
    And the contract (1) and (3) rest on had only ever been pinned as TEXT: the host
    builds a new engine exactly when the address changed, has it in place when the
    write answers, and builds one by itself for an address that arrives with a pull.
    `test/remotehost.test.mjs` runs it now — and two of that test's four plants passed
    every host test before it (an engine never rebuilt for a changed address; a
    settings listener that re-reads only the key).
    **A fix is driven in every state the screen can be in, not only in the one that
    showed the defect.** 42 plants for the two address fields in all. A second known
    bound, written down rather than built around: an address answer given in the
    SETUP box sits on the tab's shared line and leaves with the visit, not with the
    address.
  - **TESTS: 284 NEW, 1154 IN THE SUITE** (870 before; the per-file table is in TESTING.md):
    `remotelogic` (pure), `remotecrypto` (the cipher's properties, stated as the attacks they
    stop), `rtdb` (the transport, the shipped rules and the emulator agreeing — the one
    loopback socket in the suite), `remote` (two real engines, the real transport and the
    real cipher against the emulator), `remotehost` (the family key's three writers, run
    for real — added by the third review), `remote-wiring` (25 source guards for what node
    cannot run), `remote-native` and `platform` (the native half), `medialogic` (the
    recorded message's pure rules — above all which files the sweep may delete) and
    `drivemedia` (its Drive door against an in-memory Drive: every request, every refusal,
    every timeout). **Every guard proven red on a planted regression — 2010 plants on the JS
    side**: 681 for the wiring guards, 189 for the rest, and eight MUTATION SWEEPS — 74
    mutants of the security rules themselves, 29 of the transport, the rules file and the
    emulator, after the review 220 of the engine, 149 of the fixes outside it and 129 of the
    tablet-side handlers, and for the recorded message 315 of its pure rules, 164 of its
    Drive door and 60 of what it added to `remotelogic.js`; plus 750 on the native side
    (650 for the java, the manifest and the bridge as text, 100 for the `platform.js`
    wrappers). ⚠️ **The sweeps earned their keep.** In the first two the product code was right in
    all 18 mutants that first survived, and the TESTS were not. The ENGINE sweep was worse:
    **74 of its first 205 mutants survived** — whole rules the review had just added (the
    clock gate on a receipt, the owed-receipt store, the flood recovery) could be deleted
    with every test green. Each survivor became a test that fails on it, or a line deleted
    because nothing could tell it was there (the sweep outside the engine left 10 of 148:
    eight tests strengthened, two EQUIVALENT mutants deleted — a check repeated above the
    check that already refuses, a guard on a value only ever copied to nothing). **A rule
    that can be deleted with every test green is not being tested, only exercised.** Mutate
    a rule before you trust its test. ⚠️ **…and ask the opposite question too**: a last
    audit collected, for `remote-wiring`, the assertion each red plant STOPPED on — 41
    assertions had never been the one that failed. 40 plants now stop on exactly those lines
    (an order guard needs a plant that MOVES a statement; a count pin one that adds a
    second call), and one lookup that could not fail was demoted to what it is. Run again
    over the recorded message's guards, the audit found one more: a `doesNotMatch` that
    stood BELOW an anchored match of the same function's whole body can never be the
    assertion that fails. It moved above the match, and none is left unreached.
    ⚠️ **Three more lessons, from the recorded message's sweeps** (55 of the first 322
    mutants survived in its pure rules, 26 of 168 in its Drive door, 9 of 60 in its
    catalog entry). **An EQUIVALENT mutant is deleted, not pinned** — a condition nothing
    can tell is there is a line that does nothing (five went from `medialogic.js`).
    **A survivor can be a promise the product cannot keep**: the `media` command's
    same-press window could never join two sends — every send uploads a NEW file — yet
    the parent's list of windows showed one; it is 0 now, pinned with its reason. And
    **a mutant that does not PARSE is red for the wrong reason** — one was, so every
    mutated JavaScript source of every suite is parsed before it counts (the pass over
    all 1,989 found three more among the oldest wiring plants — an `await` outside an
    `async` function, one name declared twice at the top level — and each was rewritten
    to parse and to stop on the same guard; the native plants are text and are not
    compiled).
  - **VERIFIED END TO END IN THE BROWSER** — two origins are two devices (`npm run serve`
    and `PORT=5174 npm run serve`), both on the dev server's emulator, a stubbed native
    bridge and an in-page fake Drive, driven through the real PIN gate and the real tab:
    pairing through the backup, every command and standing request, the refusals, the
    release on the tablet, the stream → poll fallback, and reset / switch off — and again
    after the review for the flows it changed. The recorded message was driven the same
    way, against a throwaway in-memory Drive on a third port and a synthetic clip made in
    the test page: the whole flow, the three cards together, one sound, the siren over a
    video, each failure under its own sentence, both upload paths, the sweep, a slow and
    a silent Drive, a TV remote (the list is in TESTING.md).
    **Java type-checked** against a real Android framework jar with hand-written Capacitor
    stubs where it was written (no Android SDK there) — **and then built for real:
    `npm run apk` passed on 2026-12-24**, on the release machine. The packed debug APK
    (`1.2.0-dev`, versionCode 10200) declares exactly the permission set v1.1.1's
    release APK does (`aapt2 dump badging`, diffed: the manifest's six plus the three
    its libraries merge in), nothing for a camera, a microphone or a location, and the
    two `<queries>` actions.
    **And run against a REAL Firebase project the same day** — set up by REMOTE_SETUP.md,
    driven from a desktop browser with two engines built from the app's own modules on a
    throwaway family key: every self-check row ✅ (the rules DENY what they must, on the
    real endpoint), pairing, seven commands answered in ~290 ms, the four standing
    requests, a live stream, and a wipe that left `null` (the numbers are in TESTING.md).
    ⚠️ **NOT VERIFIED YET, and the release gate says so**: a real DEVICE — the same
    self-check from inside the WebView, and everything native; a build that compiles has
    still never RUN. **For the recorded message that includes its whole transfer**: it is
    the WebView's own `fetch` to Drive, cross-origin from `https://localhost` (the backup
    goes through the native bridge, which has no CORS) — a path that has never run on a
    device — plus what a phone's camera hands back and what an old tablet can decode.
    The device checklist is in [docs/TESTING.md](docs/TESTING.md).
    ⚠️ **AND IT WAS RELEASED WITH THAT GATE OPEN — the maintainer's decision, 2026-12-24**
    ("אני מעדיף לבדוק את האפליקציה כשהיא זמינה להורדה": the family is, in practice, the
    whole user base, and the released build is the one that gets tested). The debug build
    had been installed by hand on the family's phone and tablet that evening, but the
    device checklist had NOT been run when v1.2.0 was cut and no device log was read (the
    phone offered no USB debugging — on a Samsung that is usually Auto Blocker, which
    blocks sideloading too). **The release ticks nothing in that checklist**: what a
    device shows is written into TESTING.md as it is found, and a fix ships as 1.2.1.
    The feature is OFF until a parent switches it on, which is what bounds the risk to a
    family that has not touched the new tab.

- v1.1.1 — **ON APP RESUME, ANY LEFTOVER FLOATING WINDOW IS CLOSED — AND THE WAY ONE GOT
  LEFT BEHIND IS SHUT AT ITS SOURCE** (field report, the user's own device: "כאשר אני סוגר
  את האפליקציה על ידי שאני ממזער אותה, לאחר מכן לוחץ על X … נוצר לי ניגון בחלון קטן … ואז
  יוצאת מיידי. לאחר מכן כאשר אני פותח את האפליקציה, נפתח לי גם האפליקציה וגם החלון הצף שמקודם
  היה." His ask: "בעת העלייה של האפליקציה … בדיקה האם יש חלון צף של האפליקציה שפתוח, ובמידה
  וכן יסגרו אותו").
  - **THE ROOT CAUSE WAS A STALE PiP ELIGIBILITY, AND IT RECONCILES THE WHOLE REPORT.** The
    watch view's `onLeave` minimise branch calls `enterMini()` and RETURNS before its own
    `refreshPipState()` ([app.js](www/js/app.js), the `nav.register('watch')` onLeave), and
    `enterMini()` never re-pushed it either — while `openWatch` had already pushed
    `eligible:true`. So after BACK→mini the NATIVE `pipEligible` stayed **true**, even though
    pure `pipEligibility` already answers `eligible:false` when `!watching`
    ([playerlogic.js](www/js/playerlogic.js)). Consequence: pressing HOME **during a mini**
    auto-entered **OS PiP** (the floating window the user saw), and that window's ✕ left a
    leftover layer behind on reopen. `enterMini()` now ends in `refreshPipState()` — which only
    ENFORCES the pure decision that already existed; the main watch→HOME→PiP path (watching=true)
    is untouched, only mini→HOME changes (it just backgrounds now).
  - **THE REQUESTED BELT: `onAppResume` CLOSES ANY LEFTOVER FLOATING WINDOW, FIRST AND
    SYNCHRONOUSLY.** `onAppResume` otherwise touched NOTHING about the player, so an in-app mini
    (`pw-mini`) and a stale OS-PiP visual state (`html.pip`/`inPipMode`) **survived a warm
    resume** — that was the floating window reappearing on reopen. (Cold boot was already clean:
    a fresh process has `miniActive=false` and no `html.pip`; the mini is in-memory DOM/flag
    state and cannot survive a process death.) Pure `playerlogic.resumeFloatingCleanup` owns the
    decision; the handler acts on it before the scheduled-lock check so the window is gone
    instantly and nav-neutrally.
  - ⚠️ **A LIVE WATCH SESSION IS PRESERVED — only a FLOATING leftover is closed.** The decision
    takes `onWatch` (`nav.isActive('watch')`): a child who was watching, backgrounded, and came
    back to a paused docked video keeps it (`mini:false`, `hidePlayer:false`). Without that
    signal the cleanup would tear down a legitimate paused video on every resume — the one real
    hazard, pinned by both the unit matrix and an invariants guard. The `hidePlayer` belt
    (a docked layer stranded off-watch by a half-exit) is gated on `playerVisible` too, so a
    normal resume-to-gallery with the player already hidden is a pure no-op (no `stop()` churn).
  - **BUILT ON THE v1.1.0 ROLLBACK BASE** (v1.0.98's product). The PiP window's ✕ still PAUSES
    IN PLACE (v1.0.98) — it does NOT close the app; re-attempting X-closes was the v1.0.99
    regression and stays out. This release is purely the leftover-window cleanup + the root-cause
    re-push. ⚠️ **WHY 1.1.1 AND NOT A 1.0.x**: after 1.0.99 the versionCode scheme (patch ≤ 99)
    left no 1.0.x room, so v1.1.0 was the rollback and **1.1.1** is the next patch
    (versionCode 10101 > 10100 > 10099). The user's v1.0.99 device updates straight to v1.1.1,
    getting the rollback AND this fix in one release.
  - 1 unit matrix (`resumeFloatingCleanup`: the floating leftover, the stuck PiP state, the
    stranded docked layer, the clean no-op, the preserved live watch, totality) + 1 invariants
    guard (both wiring halves: `onAppResume` routes through the pure decision and acts on each
    branch BEFORE the lock check, carrying the `onWatch`/`playerVisible` signals; `enterMini`
    re-pushes `refreshPipState`). **Every guard proven red on a planted regression (10 plants.)**
    **Browser-verified end to end against the real app with a stubbed bridge (9 checks)**:
    bootResume opened a docked, playing video; a resume LEFT the live watch session alone;
    BACK floated the mini and pushed `eligible:false`; a stuck `html.pip` over the mini was
    then CLOSED by a resume (player hidden, `html.pip` dropped); and a clean resume was a no-op.
    **The real OS-PiP window on a device stays a TESTING.md checklist item** — no browser enters
    OS PiP.

- v1.1.0 — **ROLLBACK: v1.0.99 WAS A REGRESSION; v1.0.98'S PRODUCT SHIPPED FORWARD**
  (field report on v1.0.99: "עכשיו זה פחות טוב ממקודם" — the X still did not close the app,
  AND a new artifact appeared: after minimize→close→reopen, a small window with the previous
  screen floated INSIDE the app. User decision 2026-11-04: go back to v1.0.98, which was the
  better product, and make it official).
  - ⚠️ **WHY 1.1.0 AND NOT 1.0.100**: the Android `versionCode` is `major*10000 + minor*100
    + patch`, so **patch must stay ≤ 99** (the invariants test pins it) — 1.0.100 would both
    break the gradle parser and collide with 1.1.0's code (10100). 1.0.99 was the last 1.0.x
    patch slot, so the only valid version above it is the minor roll-over **1.1.0**. It is a
    rollback wearing a minor bump purely because the scheme left no 1.0.x room; `parseVersion`
    still sees 1.1.0 > 1.0.99, so every v1.0.99 device is offered it as an ordinary update.
  - **WHAT HAPPENED**: v1.0.99's JS change (`onPipHidden`'s `dismissed` branch → `exitApp`)
    did not fix the PiP-X close on the reporting device and introduced a leftover
    mini/docked player layer on warm reopen (v1.0.76/77 `#player-wrap`), most likely because
    `exitApp`'s `finishAndRemoveTask` only backgrounds the app on that OEM — a half-exit that
    leaves the top-level player layer mounted. Net worse than v1.0.98.
  - **THE ROLLBACK IS A FORWARD REVERT, NOT A DOWNGRADE** — the updater only moves forward
    and the user's device is already on v1.0.99, so v1.0.98's EXACT code is shipped as the
    higher version **v1.1.0**: `git revert -m 1` of the v1.0.99 merge restored the whole
    v1.0.98 tree (`git diff <v1.0.98> HEAD -- www android test` is EMPTY — product identical
    byte-for-byte), then package.json → 1.1.0. Every v1.0.99 device (the user's included)
    gets v1.1.0 through the normal update and returns to the good product; no manual
    reinstall. v1.0.99's work stays in git history (a revert, not a reset) for a future
    attempt.
  - ⚠️ **THE v1.0.98 ENTRY BELOW CARRIES THE WRONG DIAGNOSIS AGAIN.** v1.0.99 had corrected
    it in place ("X does NOT finish the activity — it backgrounds the app"); that correction
    was reverted with everything else, so the v1.0.98 text below once more claims the X
    "FINISHES the activity." On the reporting device it does NOT (no `onDestroy`, no
    `onTaskRemoved` — it backgrounds). v1.0.98's `MainActivity.onDestroy` + `onTaskRemoved`
    stay as correct belts for a REAL finishing destroy / swipe-kill; they simply do not fire
    on this X. **The PiP-X close is an OPEN field bug** — tackle it fresh from this stable
    base, and the real signal is already wired: `onPipActivityStopped`'s `dismissed` flag
    reaches JS (`platform.onPipHidden`), and the reliable close is probably native
    (`moveTaskToBack(true)` / an explicit process teardown in the plugin), not JS `exitApp`.
  - **No product code changed** (the whole point). npm test green at v1.0.98's suite; no
    browser/APK step — this is a previously shipped, verified build. Release is the user's
    local `release.sh` as always.

- v1.0.98 — **THE PiP WINDOW'S X KILLS THE PLAYBACK SERVICE TOO — THE ZOMBIE'S THIRD DOOR**
  (field report on v1.0.97, same day: clean exit now fully heals, "אך כאשר אני ממזער את
  האפליקציה למסך קטן בצד… ואז סוגר… על ידי לחיצה על כפתור ה-X… עדיין מופיע לי בבר למעלה
  איקון… הסרטון רק נפתח ולא מתנגן" — and the explicit spec: X בחלון הממוזער = האפליקציה
  נסגרת, הבר נעלם, והכניסה הבאה מנגנת מידי).
  - **THE DIAGNOSIS IS IN THE STUCK NOTIFICATION, AGAIN**: the OS PiP window's X (the
    SYSTEM's own affordance, v1.0.76) **FINISHES the activity WITHOUT removing the task**,
    so `onTaskRemoved` — the v1.0.97 fix — never fires, and the identical zombie survives
    through a door that fix cannot see: live process, live foreground service, stuck
    notification, ACTIVE MediaSession for a player that died with the WebView, and the next
    launch opening paused. Three close doors, now all covered: clean exit (`exitApp` kills
    the process), swipe-kill from recents (`onTaskRemoved`), and **any FINISHING destroy**
    (this fix) — which also covers an OEM's freeform/floating-window close button for free.
  - **THE FIX IS `MainActivity.onDestroy`, GATED ON `isFinishing()`** (both java copies):
    `if (isFinishing()) stopService(PlaybackService)` then `super.onDestroy()`. The WebView
    — the actual audio engine — dies with the activity, so on a finishing destroy the
    control dies with it (the "control for a dead video" rule, one level up from where
    PlaybackService.onDestroy states it).
  - ⚠️ **`isFinishing()` IS THE WHOLE bgPlay GUARD, not a nicety**: background listening is
    HOME — a stop WITHOUT a finish — and a destroy-without-finish (the system reclaiming
    the activity under memory pressure mid-listen) must NOT kill the music. An ungated stop
    would silently delete the v1.0.63 feature exactly when it is being used. Plant-proven:
    the guard goes red when the gate is dropped, AND when the stop merely drifts below the
    if-block (the gated-branch body is brace-extracted, not index-compared — the lazy
    `stop > gate` check stays green on that drift).
  - ⚠️ **`stopService`, NEVER `startService(ACTION_STOP)`**: a finishing activity already
    counts as background, where `startService` throws `IllegalStateException` on API 26+ —
    the teardown would crash exactly on the path it exists for. `stopService` is exempt
    from background-start restrictions; the service's own `onDestroy` releases the session,
    and (new belt, same release) runs `stopForegroundCompat()` too, so the notification
    vanishing does not ride on the OEM honouring the implicit FGS-notification removal.
    A double stopForeground after the ACTION_STOP trio is a no-op.
  - **NOTHING ELSE MOVES**: `onStop` keeps its v1.0.95 order-pinned watchdog untouched; the
    JS `pipHidden` door (save the playhead FIRST — it runs at onStop, before this destroy)
    is unchanged; `onTaskRemoved`, `commandFresh` and the v1.0.96 nudge stay as they are.
    The clean exit (`finishAndRemoveTask`) now also passes through this stop — redundant
    and harmless ahead of the process kill.
  - **PURE JAVA, NO NODE TEST CAN EXECUTE IT AND NOTHING CHANGED IN JS TO BROWSER-VERIFY**
    (the v1.0.79 shape) — so 1 invariants guard (both copies, comment-stripped,
    `javaMethodBody`-anchored): the override exists, the `isFinishing()` gate exists, the
    stop sits INSIDE the gate's own brace-balanced body, `super.onDestroy()` survives, and
    the service's `onDestroy` carries both `releaseSession` and `stopForegroundCompat`.
    **Every assertion proven red on a planted regression (5 plants, incl. the
    drifted-below-the-gate vacuity trap)**; both java copies byte-identical; javac
    syntax-clean (the full compile gate is the local release build, the v1.0.88 rule).
    **The real X is a DEVICE item** (TESTING.md): PiP → X → the notification VANISHES →
    relaunch plays, ×3; and the bgPlay regression check — HOME mid-song keeps the music
    and the live notification.

- v1.0.97 — **A SWIPED-AWAY TASK KILLS THE PLAYBACK SERVICE, AND A PREVIOUS LIFE'S COMMAND
  NEVER ACTS** (field report on v1.0.96, same day: "הפיצ'ר פועל רק כאשר סוגרים מסודר את
  האפליקציה, אך כאשר ממזערים ואז סוגרים אותה הסרטון נפתח אך לא מתנגן" — deterministic by
  CLOSE MODE, which is what ruled the v1.0.96 race back out).
  - **THE ZOMBIE, user-confirmed twice before designing**: after minimize → swipe-kill the
    media notification stays STUCK in the tray (= the foreground service, and with it the
    PROCESS, survived task removal — `PlaybackService` had no `onTaskRemoved` and
    `stopWithTask` is unset), and in the failing boot ONE tap starts the video instantly
    (= the engine is healthy; the video is merely PAUSED). The clean-exit path never showed
    any of it because `exitApp` kills the process outright.
  - **THE CHAIN**: the zombie's MediaSession stays ACTIVE (`publishSession` ends in
    `setActive(true)`); its callbacks `onPause()`/`onStop()` emit `"pause"` into the
    RETAINED command channel (`notifyListeners(..., true)`), and the emit static
    (`instance = this` in `load()`) always points at the LATEST bridge — so a stop/pause
    the SYSTEM dispatches to a removed task's session crosses into the NEXT launch. There
    `handlePlaybackCommand` finds `bgPlayLive` already true (the boot open armed the
    session), pauses the boot-resumed video — **and `markUserToggle` crowns it a PERSON's
    pause, so the v1.0.96 nudge stands down BY DESIGN**: the v1.0.72 protection, inverted
    against the boot. "נפתח אך לא מתנגן", every time.
  - **FIX 1 — THE TASK IS GONE, SO THE CONTROL DIES WITH IT**: `onTaskRemoved` in
    PlaybackService (both copies) runs the ACTION_STOP teardown trio verbatim
    (`releaseSession(); stopForegroundCompat(); stopSelf();`). Swipe-kill becomes
    equivalent to clean exit — no zombie session to receive dispatches, no stuck
    notification (a visible bug in its own right), the process free to die. **bgPlay loses
    nothing**: background listening is HOME (task NOT removed), and on task removal the
    WebView — the actual audio engine — dies anyway, so the service was a control over
    silence (the onDestroy "control for a dead video" rule, one level up).
  - **FIX 2 — FRESHNESS BY BIRTH, NOT BY AGE** (the belt): `emitPlaybackCommand` stamps
    every command `at: System.currentTimeMillis()`; platform passes it through; pure
    `playerlogic.commandFresh(at, pageBornAt)` gates `handlePlaybackCommand`'s FIRST line —
    a command stamped before THIS page was born belongs to a life that no longer exists,
    and is dropped before ANY verb (a stale 'next' must not act either) and above all
    BEFORE `markUserToggle` (order-pinned — a gate below the mark is the original bug).
    ⚠️ **Deliberately NOT an age bound**: the channel's design promise is that a tap
    retained while the WebView is frozen (screen off, bgPlay) is delivered minutes later IN
    THE SAME life, and an age bound would break exactly that. TOTAL, failing toward a LIVE
    button: a missing/junk stamp reads as fresh — and `typeof`-guarded, because
    `Number(null) === 0` (the plan.screenOffMinutes trap) would coerce a null stamp into an
    "ancient" one and kill a real person's button.
  - 1 unit test (`commandFresh`: stale/birth-tie/fresh, junk totality incl. the null-coercion
    trap) + 1 invariants guard (both java copies comment-stripped, `javaMethodBody`-anchored:
    `onTaskRemoved` with the WHOLE teardown trio; the emit stamp; platform passing it; the
    gate routed through the pure rule AND indexed before `markUserToggle`; the registration
    carrying the stamp), **every assertion proven red on a planted regression (8 plants)**.
    Both java copies byte-identical; javac syntax-clean (the full compile gate is the local
    release build, the v1.0.88 rule). **Browser-verified end to end against the real app
    with a stubbed bridge (8 checks)**: a stale 'pause' born 10 minutes before the page left
    the boot-resumed video PLAYING and unmarked; a stale 'next' left the track alone; a
    FRESH pause still paused and marked; a fresh play resumed and cleared the mark.
    **The real swipe-kill is a DEVICE item** (TESTING.md): after closing from recents the
    notification must VANISH, and the next launch must play — ×3, it was deterministic.

- v1.0.96 — **THE BOOT RESUME ENDS IN SOUND, NOT IN A PAUSED PAGE** (field report on
  v1.0.95, same day: "לפעמים הסרטון מתנגן מיד בעת הפתיחה ולפעמים הוא נפתח אבל בהשהייה…
  בכל ניסיון פתיחה מחדש קיבלתי תוצאה שונה. זה קרה גם בסרטון יוטיוב וגם בשיר").
  - **"SOMETIMES" IS THE DIAGNOSIS.** Intermittent-on-both-engines rules out every policy
    story at once: a gesture policy would refuse EVERY time ("sometimes yes" proves
    Capacitor's `setMediaPlaybackRequiresUserGesture(false)` is live — verified against the
    6.x source), and a YouTube-side rule cannot pause an mp3. What remains is a RACE: each
    engine fires play exactly ONCE — the file engine's `play()` rejection is swallowed BY
    DESIGN, YouTube gets one `playVideo()` at onReady — against a cold boot's moving target
    (entry-refresh jank, a slow IFrame-API load, audio-focus bounces). A lost race stayed
    paused forever; 95 versions of finger-opened videos never saw it because a finger was
    there to press play.
  - **THE FIX IS A BOUNDED OBSERVE-AND-KICK, NOT ENGINE SURGERY** (`armBootPlayNudge`,
    armed by `maybeBootResume` right after the boot open — player.js is UNTOUCHED; the
    nudge drives the existing `playbackState()`/`resumeCurrent()` pair). Pure
    `playerlogic.bootPlayNudge({mounted, playing, userPaused})` → `'kick' | 'wait' | 'stop'`
    decides each tick: kick a mounted-but-silent player; WAIT when nothing is mounted yet
    (the YT API still loading on morning Wi-Fi — giving up on the first tick would miss the
    slowest lost races); stop on success. Junk reads as 'stop' — the fail direction is the
    status quo (a paused video costs one tap; a blind kick is sound nobody asked for).
  - **WHAT THE NUDGE MUST NEVER DO, each pinned**: override a pause a PERSON chose (the
    v1.0.72 mark — `userPaused` reaches the pure rule, and `resumeCurrent` is called only
    when it is absent); act on a screen that moved on (every tick re-checks watch-active +
    the SAME key + no modal/PIN — the logoTarget rule, and a child switching video
    mid-schedule ends the chain by the key change); outlive its schedule
    (`BOOT_NUDGE_DELAYS_MS` [1200, 2600, 4500, 7000] — a FIXED array, the v1.0.58
    bound-the-loop rule, and the terminator line is the constant's live consumer); or run on
    any open but the boot's (armed in exactly one place, inside the once-per-process hook,
    so overlap is unrepresentable). A 'kick' keeps checking — one press can lose the same
    race again; the GOOD runs see ZERO kicks (the first tick reads 'playing' and stops), so
    the 95-version tap paths are untouched by construction as well as by scope.
  - 1 unit test (the matrix: kick/wait/stop, userPaused precedence, junk totality) + the
    v1.0.95 invariants guard extended by 7 assertions (the arm after the open, the
    terminator, both screen gates, the userPaused input, the pure routing, the
    `resumeCurrent` kick), **every one proven red on a planted regression (8 plants)**.
    **Browser-verified end to end against the real app with a stubbed engine (9 checks)**:
    a swallowed onReady play (the lost race exactly) kicked to PLAYING by the first tick
    with exactly ONE kick and a chain that stops; a good run with ZERO kicks; and a pause
    made through the real `markUserToggle` path standing through the whole schedule with
    zero kicks. **The cured intermittence itself is a DEVICE item: ~5 cold opens per
    engine (TESTING.md) — one good run proves nothing about a race.**

- v1.0.95 — **המשך ניגון בעת כניסה: THE LAST VIDEO RESUMES ON LAUNCH** (user request:
  "בעת כניסה לאפליקציה ולאחר טעינת הפרופיל הרצוי, הסרטון האחרון שנוגן יתחיל להתנגן מהנקודה
  שממנה עצרנו"), **opt-in, per profile, SYNCED, OFF unless a parent turns it on** —
  `bootResume`, the bgPlay shape. `SAFE_ON_TIE: false` and the entry is LOAD-BEARING (the
  generic string fallback answers true on a boolean tie — pinned non-vacuously, unlike
  openFullscreen's).
  - **"ENTRY" MEANS THE LAUNCH, ONCE PER PROCESS** (user decision 2026-11-03): the first
    profile activation of the process — a boot that waits on the picker included — never a
    mid-session profile switch, and never a return from the background (the v1.0.32 pause
    already holds the video there; auto-playing every background return is the
    pocket-at-night bug class v1.0.57 named).
  - **A FINISHED LAST VIDEO PLAYS NOTHING** (user decision 2026-11-03, the sharper of the
    two options): the flag RESUMES AN INTERRUPTION — it does not pick what to watch. The
    candidate is THE most recently touched video (`plan.bootResumeTarget`, pure: sorted by
    `max(playedAt, posAt)` — posAt is the fresher stamp and the only one a 🕒-off family
    had; playedAt is what keeps a video watched to the END ranked first so the answer is an
    honest nothing rather than a stale earlier video). Only DELETED records are walked past
    (bounded — `BOOT_RESUME_SCAN_MAX` findLiveByKey reads, the v1.0.58 loop rule); the
    first live record decides via `resumeStartAt({enabled:true})`, and 0 ⇒ silence.
  - ⚠️ **THE FLAG STANDS ALONE, WHICH COST FOUR GATE WIDENINGS** — the measured blind spot:
    without `resume` on, no stop point is ever SAVED, and without `recentLimit > 0` no
    `playedAt` is ever stamped, so the feature would have shipped dead for most families.
    `saveWatchPosition`, `onVideoFinished`'s ended-clear, its `finishMini` twin, and
    `stampWatched`'s gate all widened to `resumeEnabled || bootResumeEnabled`; the READ side
    widened only for the boot open (`openWatch(item, { bootResume })` → `resumeStartAt`
    enabled by either) — tile taps, the autoplay chain and pipSkip keep today's behaviour
    exactly, and the tile progress bar stays gated on `resume` alone. **The flag must be
    spelled `bootResumeEnabled`**: the v1.0.57 guard bans the lowercase substring
    `resumeEnabled` inside `stampWatched`, and the capital R is what clears it.
  - **EVERY REFUSAL ERRS TOWARD SILENCE** (`maybeBootResume`, total, in `activateProfile`
    after the share drain): a queued share, an open modal or PIN (the update prompt can land
    first — it re-offers on the next home entry, v1.0.7), a due/locked scheduled break, a
    sites/site containment, a folder lock whose candidate sits OUTSIDE it
    (`folderWithinLock` on the record), and a wrapped gift (belt — a stamp implies
    unwrapped). The screen is RE-CHECKED after every await (the logoTarget rule).
  - ⚠️ **NO USER ACTIVATION ON A COLD START ⇒ NO FULLSCREEN**: the request inside openWatch
    is refused by the platform and the video opens in the ordinary docked player (⛶ still
    enlarges; the settings hint says so). On DEVICE the audio is ALLOWED to start (Capacitor
    disables the media-gesture requirement) — ⚠️ **but the field showed it start only
    SOMETIMES**: the one-shot play races the cold boot and a lost race stayed paused, fixed
    in v1.0.96 (the play nudge — see that entry). In a desktop browser autoplay is blocked —
    verified with a stubbed engine, and **real cold-start sound is a DEVICE checklist item**.
  - 2 unit tests (`bootResumeTarget`: ordering incl. the finished-first case, Map+object,
    totality) + the settings tie (both orders) + an on-the-wire per-profile merge twin
    (gdrive) + 1 invariants guard (the v1.0.86 toggle template with inverted defaults, the
    four widened gates, the read-side opt, the hook's every refusal, the once-per-process
    latch, the bounded walk). The v1.0.25 `cancelAutoplay` guard was reshaped from a
    600-char window to the real anchor (the call before `enterPlayerFullscreen` — the window
    broke on CORRECT code when the signature grew, the exact TESTING.md trap). **Every
    guard proven red on a planted regression (13 plants).** Browser-verified end to end
    (20 checks with phases A–F): flag-off noop; a cold open landing on the LAST video at
    stop-point minus the 3s rewind (57 of 60), windowed; a finished last video playing
    NOTHING; a deleted newest candidate walked past to the next live one (87); and the real
    toggle through the real PIN gate — owner label, both messages, the synced value.

- v1.0.95 — **THE TV REMOTE'S APP BUTTONS STOP WALKING A CHILD OUT OF THE KIOSK** (field
  report: "המשתמש יכול ללחוץ בשלט על כפתור קיצור דרך של youtube או netflix … והאפליקציה
  שלנו עוברת לאפליקציה שהמשתמש לחץ ללא סיסמא"). With `exitLock` on, those buttons bypassed
  the lock entirely — **because on most TV devices the OS screen pinning the kiosk rides
  never engages at all** (no pinning support in TV settings; `startLockTask()` fails
  silently), and some firmwares launch the target app below Android.
  - **THE PLATFORM REALITY, measured in community data before designing**: the buttons send
    DIFFERENT keycodes per vendor (Netflix 181/190/191/193/199; YouTube 190 on Xiaomi; one
    Sony code shared by several apps), some arrive as ordinary KeyEvents to the focused
    app, some are intercepted by the system BEFORE dispatch, and some never reach Android
    at all. No single mechanism covers every TV — so this is TWO best-effort layers, and
    the honest bound is stated rather than papered over.
  - **LAYER 1 — `dispatchKeyEvent` SWALLOWS BY WHITELIST** (MainActivity, both copies):
    when the guard is armed, every key that is not D-pad/OK, BACK, a key that TYPES a
    character (`getUnicodeChar() != 0` — the PIN digits and the parent's text fields,
    whatever the vendor's keycode), a media key (the MediaSession owns those, v1.0.88/92)
    or VOLUME (always passed to the system) is CONSUMED — which blocks remotes whose app
    buttons dispatch to the app, and starves the system's unhandled-key fallback that
    launches apps for unconsumed shortcut keys. **The whitelist fails CLOSED**: an unknown
    OEM code is swallowed, never passed.
  - **LAYER 2 — THE RE-FRONT WATCHDOG** (`maybeReclaimForeground`, MainActivity.onStop
    AFTER `super` — the v1.0.76 PiP order pin): losing the foreground with the guard armed,
    not finishing, not entering PiP, and no legitimate departure flagged in the last 15s ⇒
    `moveTaskToFront` (+ one retry at 500ms; `REORDER_TASKS`, a NORMAL install-time
    permission — the manifest comment went FIVE→SIX, both copies). This catches
    firmware-level launches the key filter never sees. **Every deliberate way out flags
    itself** (`noteLegitLeave()`): openUrl, exitApp, shareText, shareFile,
    openInstallPermissionSettings, startInstaller, deviceAuth, `GoogleAuthPlugin.authorize`
    (the Play Services consent is its own activity — GoogleAuthPlugin **joined the
    byte-parity set** with this, the one java file that had no pair assert), and a JS
    `allowLeave` door for the two system FILE PICKERS, which open through a DOM input and
    cross no native method.
  - **THE GUARD IS ARMED BY THE SETTING, NEVER THE PIN STATE** (`setKioskGuard`, the
    setPipState static-push shape, `kioskGuardOn && isTvStatic`): on a TV the pin state is
    exactly what cannot be trusted. Pushed from `applyExitLock` (so activation, the resume
    re-arm and every caller re-push for free — and the push line must never contain the
    substring `unlockTask`, the v1.0.36 RAW-body guard), the settings toggle, and the boot
    arm (the launch-to-profile window, the v1.0.25 rule). **TV-only by construction** —
    a tablet with a Bluetooth keyboard keeps every key.
  - ⚠️ **KNOWN BOUNDS, stated in the release notes**: a firmware that handles the button
    below Android delivers no key event (layer 1 blind), and Android 12+ background-launch
    enforcement may refuse the re-front (layer 2 best-effort) — on such a device the target
    app opens and the child is pulled back only if the OS allows it. If the user's own TV
    still leaks, the next step is an AccessibilityService with system-wide key filtering
    (the remapper-app mechanism; needs a one-time manual enable in the TV's accessibility
    settings) — deliberately NOT shipped now (user decision 2026-11-03: layered first).
    **The real behaviour is a DEVICE checklist item on the family's own TV** — no test can
    press a remote's Netflix button.
  - **PURE-JAVA CORE, NO NODE TEST CAN EXECUTE IT** — so 1 invariants guard over BOTH java
    copies (comment-stripped, javaMethodBody-anchored): the push door and its OFF default,
    the TV requirement, the whitelist's every family AND its fail-closed tail, the
    watchdog's four gates, `noteLegitLeave` in all seven plugin exits + authorize +
    allowLeave, `REORDER_TASKS` in both manifests, and the three JS push sites + both
    picker flags. Java syntax proven clean (javac parse — zero syntax errors; the full
    compile gate is the release build, the v1.0.88 rule). **Every assertion proven red on a
    planted regression (11 plants, incl. the fail-open whitelist, a guard defaulting ON,
    the watchdog above super.onStop, and a single dropped departure flag).**

- v1.0.95 — **"סרטוני יוטיוב לא מורשים / bot" — WHY IT HAPPENS, AND WHY THE GOOGLE ACCOUNT
  CANNOT BE PASSED TO THE EMBED** (user question; recorded so nobody re-opens this — the
  v1.0.65 rule. **No code changed**, user decision 2026-11-03).
  - **THE ERROR IS YOUTUBE'S OWN ANTI-BOT GATE drawn INSIDE the iframe** ("sign in to
    confirm you're not a bot" class), raised against anonymous embeds. This app's embed is
    the perfect "suspicious guest": `youtube-nocookie.com` (keeps NO cookies — its whole
    point), a WebView whose third-party cookies are off (the Android default; nothing in
    MainActivity enables them), origin `https://localhost`, a stock `; wv` user agent. The
    actual trigger is usually the NETWORK's IP/ASN reputation — which is why it self-heals
    in days, and why nothing in the app can prevent it. It mostly raises NO `onError`
    (the gate is iframe UI, not a player error), so it cannot even be detected reliably.
  - **PASSING THE PARENT'S GOOGLE ACCOUNT IS IMPOSSIBLE, three hard walls** (measured in
    code, not policy preference): (1) the app holds a `drive.file` access token ONLY —
    `GoogleAuthPlugin` returns `{granted, accessToken}`, no email/id-token/identity, and an
    OAuth token is not a YouTube session and has no API that could sign an iframe in;
    (2) embed identity = google.com session COOKIES in the WebView, and Google BLOCKS
    account sign-in inside app WebViews (`disallowed_useragent` — documented in gauth.js
    since v1.0.19); (3) even if it worked, the CHILD's viewing would be written into the
    parent's YouTube history and recommendations — a safety negative, not a feature. So the
    user's own fallback clause ("אם לא הזדהה — נמשיך כמו היום") is simply the behaviour for
    everyone.
  - **WHY NOT THE COOKIE MITIGATION** (switch to `www.youtube.com` + enable third-party
    cookies so a visitor cookie builds reputation): community evidence is CONTRADICTORY
    (reports of the gate appearing on each domain and clearing on the other), the change
    touches the PUBLIC privacy policy that Google's OAuth verification points at
    (nocookie is named in docs/privacy.html), and it grazes the safety-adjacent
    youtube.com navigation swallow in MainActivity. A real cost for an unproven win —
    declined with the user, and this entry is what keeps the question answered.

- v1.0.94 — **A FOLDER OF SONGS VANISHED FROM THE CHILD'S HOME, AND IT WAS NEVER IN THE
  BACKUP** (field report 2026-10-05: "התיקיה נעלמה מהמסך הראשי ומהחיפוש, אבל במסך ההורים אני
  רואה אותה" — no app update, another device on the same account). Full record:
  [docs/V1094.md](docs/V1094.md).
  - **WHAT THE PARENT SAW**: the library list (הוספה) still held every song, grouped under
    bare **"תיקיה (15)"** sections — the title `groupLibraryByFolder` gives a `cf:` id with
    NO ROW — while the home and search had nothing: `buildFolders` makes folder tiles from
    rows alone. מקורות → "תיקיות" showed no count at all, i.e. ZERO rows.
  - ⚠️ **ROOT CAUSE, PROVEN ON THE FAMILY'S OWN BACKUP (twice): `drive.serializeDb` NEVER
    CARRIED `customFolders` OR `deletedCustomFolders`.** `pushDrive` serializes the local doc
    BEFORE it merges or uploads, so since v1.0.56 not one folder row reached Drive while every
    video did. The September and October backups both held **751 songs filed under 32 `cf:`
    folders and 0 folder rows, 0 tombstones**. The rows lived only on the device that imported
    the collection; any restore, any second device, or that device losing its local data
    ended with the songs present and the folders gone. Nothing deleted them — they were never
    anywhere else. ⚠️ **Two docs claimed the opposite** ("custom folders are serialized
    wholesale"; "it travels in the Drive doc") — both corrected in place.
  - **FIXING THE ROWS ALONE WOULD HAVE CREATED THE BUG IT FIXES**, which is why three changes
    ship together: rows + tombstones travel (`serializeDb`); placement becomes
    last-deliberate-placement-wins (`placedAt`, `normalize.settlePlacement`) — otherwise a folder
    deleted with "keep its videos" would send its TOMBSTONE to the peers while their videos
    stayed filed under it (the merge kept each device's own copy on a tie); and the three apply
    plans stop letting a stale pull revert a newer row (`drive.newerRemoteRows`) — now that
    rows travel, a rename reverted by a pull would have been the next report.
  - **THE FAMILY'S DATA HEALS ON UPDATE** (`app.repairOrphanFolders`, pure
    `plan.planOrphanFolderRepair`, a stage of the entry refresh AFTER the pull and the Drive
    refresh and BEFORE the empty-folder sweep, all index-pinned). Songs filed under a `cf:`
    folder with no row get it back **under the ORIGINAL id** — no song is rewritten, and two
    devices rebuilding independently converge on ONE row: a row this device still holds under
    another scope is ADOPTED; a TOMBSTONED folder is not resurrected — its songs go to
    "סרטונים נוספים" (the delete dialog's default), stamped; otherwise a **placeholder** named
    from its songs (`plan.placeholderFolderTitle`: the words every title shares minus a
    dangling "חלק", else the first track + "ועוד", track numbers stripped, cut on a word
    boundary), 🎵 when all-audio, flagged `placeholder: true`. **A real row from any device
    beats a placeholder** (`mergeCustomFolder`), and **a placeholder never leaves the device**
    (`travellingFolderRows`) — each device rebuilds its own under the same id. A folder whose
    every video is in the rejected archive is NOT rebuilt (nothing in it can be shown, and the
    sweep counts parked videos, so it would sit in the parent's list for ever); it comes back
    the moment one is restored. It costs NOTHING when nothing changed: a clean scan is
    remembered against `db.dataVersion()` (the buildFolders cache rule), and the scan itself is
    key-only on the `cf:` slice of `by_folder_sort` (`db.customFolderUsage`) — the reporting
    family has 14,000+ videos and this runs on every home entry.
  - **PASTING THE DRIVE LINK AGAIN RESTORES THE FOLDERS IN PLACE.** A walk used to stop at
    "already here", so a re-paste minted fresh EMPTY folders while every song stayed filed under
    the lost one. Now a Drive folder the walk finds no row for BECOMES the rebuilt placeholder
    holding most of its songs (`plan.pickPlaceholderToAdopt`, ties → the smaller id): the
    placeholder carries the ORIGINAL id every song already names, so it is upgraded in place —
    real Drive name, place in the tree, Drive link — and **not one song moves, nothing is
    emptied, swept or tombstoned**. (The first version minted new rows, moved every song and
    swept the emptied placeholders with tombstones — and a device still holding the REAL row
    under that id on an un-updated app lost it to the tombstone.) Songs whose folder is GONE
    (no row at all), and on a fresh paste the loose list, still move in (`plan.refileEligible`,
    re-checked inside the write). The 30-minute refresh adopts too, so a tree whose ROOT row
    survived heals with no re-paste at all. The outcome says so ("התיקיה שוחזרה! N קבצים חזרו
    למקומם"), a placeholder's guessed name may not push the real Drive name into "(2)", and two
    rows for one Drive folder are walked ONCE per refresh.
  - Also fixed on the way, each pinned: `importDriveFolder`'s final root stamp spread a
    snapshot from BEFORE the network-bound walk (a lost update, visible everywhere once rows
    travel — it re-reads now); a folder picture now reaches the other devices
    (`app.fetchFolderArt`, https-only, once per session — the apply-side comment had promised
    this fetch and nothing implemented it); a search result for a collection said "0
    סרטונים" (search entries now carry `children`); `localUsedAt` (the cache prune's clock)
    travelled in every backup — 13 records in the family's — because its guard banned the WORD
    from drive.js instead of checking the strip (vacuous; replaced).
  - **THE PARENT IS TOLD**: a rebuilt folder's line in מקורות → תיקיות says its name was
    guessed and that pasting the Drive link restores the real name and tree; renaming it makes
    it the parent's (`placeholder: false`, and from then on it travels).
  - ⚠️ **A FAMILY MIXING VERSIONS IS SAFE, NOT TIDY — UPDATE EVERY DEVICE.** A device still on
    ≤1.0.93 serializes no folder rows: its BLIND write (`decidePush` 'unchanged-since-our-write')
    drops every row and folder tombstone from the document until an updated device pushes them
    back, and its merge of a placement drops `placedAt` (the Drive doc's copy of a moved song
    flips between the two until it updates). Nothing local is lost on an updated device —
    absence is never a deletion — and the two hazards that WOULD lose data are closed: no
    placeholder ever reaches an old device (it would overwrite the real row), and the restore
    writes no tombstones (an old device holding the real row under the same id would delete it).
  - **THE REVIEW PASS IS PART OF THE RELEASE** (9 findings, all fixed and pinned): the re-file
    wrote whole record SNAPSHOTS back after the network-bound walk (`db.placeVideos` now); the
    per-node Drive stamps spread stale rows and bumped `updatedAt` (`db.updateCustomFolder`,
    `touch:false`); an unstamped copy could beat a deliberate placement (competes as 0 now); a
    placeholder could overwrite a real row on an un-updated device (local now) and the restore's
    tombstones could delete one (in-place now); placeholders for all-rejected folders; the repair
    re-scanning on every home entry; a second full library load per Drive walk; folder-picture
    Blobs pinned in memory for the session; and the parking rule hand-written four times
    (`normalize.placeInto`).
  - 30 unit tests (`test/folder-sync.test.mjs`) + 4 wiring guards (two of them rewritten by the
    review) + 4 reshaped ones (the entry refresh's render count 3→4, the vacuous `localUsedAt`
    guard replaced, db.js's single import, the folder apply's row builder);
    **every one proven red on a planted regression (37 before the review + 27 after)** — three
    of my own guards were caught VACUOUS or mis-planted by the cycle (a `/placedAt/` match
    satisfied by the `const` that names it; an order plant that added a call instead of moving
    it; a ban on spreading `target|row|fresh` that stayed green with the root stamp spread from
    `rootRow.existing` — now pinned by COUNT) and fixed.
    **Verified end to end on the family's REAL backup** in the browser, through the real
    `pullDrive` with a stubbed token: 3 profiles restored, 751 songs in 32 row-less folders
    (the reported state exactly) → the entry refresh rebuilt all 32 on the child's home,
    searchable, with named library sections and the parent's note → a REAL push uploaded the
    rows and no device-local stamps. The family's data was removed from the dev environment
    after. **The reviewed design was re-verified on a synthetic library of the same shape**
    (nothing sent to Google — every request answered inside the page): the repair rebuilt three
    placeholders, skipped an all-rejected folder, sent a tombstoned folder's songs to the loose
    list stamped, and still repaired an orphan written mid-session (the dataVersion gate's
    negative case); push #1 uploaded ZERO placeholder rows; re-pasting a served Drive tree
    through the real PIN gate and add form answered "התיקיה שוחזרה! 11 קבצים חזרו למקומם (3
    תיקיות) · נוסף קובץ חדש אחד" and upgraded the three placeholders IN PLACE (same ids, Drive
    names, nested under the collection, no song moved but the loose one, no tombstone, the
    refresh stamp not counted as an edit); push #2 carried the four real rows without
    `driveSyncedAt`; a pull took a newer rename and kept the local stamp, and replaced a local
    placeholder with an OLDER real row; the 📁 move, a parked move, a refused precondition and
    deleting a folder while keeping its videos all behaved, with no console error.

- v1.0.93 — **THE LINKS LIST CAN BE COPIED AS TEXT, AND IT CAN COVER SEVERAL PROFILES**
  (field report: "כפתור שליחה כטקסט לא מגיב ולא מופיע שום דבר … צריך שהכפתור יעתיק … וגם לבחור
  איזה פרופיל או מספר פרופילים לייצא"). Full record: [docs/V1038.md](docs/V1038.md) §v1.0.93.
  - ⚠️ **TWO DEFECTS WERE BEHIND "NOTHING HAPPENS", AND THE FIRST IS WHY THE BUTTON EXISTED AT
    ALL.** `Filesystem.writeFile` answers `Uri.fromFile(file).toString()`, which PERCENT-ENCODES
    every non-ASCII character — and the export's file name carries the (Hebrew) profile name.
    `fsWriteTextExternal` only stripped `file://`, so the native `shareFile` got `…%D7%A0…txt`,
    `new File(path).exists()` was false, the share sheet NEVER opened for a Hebrew profile, and
    the parent was told "לא נמצאה אפליקציה לשיתוף" — which revealed the hidden text fallback.
    `platform.fileUriToPath` decodes; the native side decodes again (`Uri.decode`) as a backstop.
  - ⚠️ **A SHARE OVER A PINNED SCREEN "SUCCEEDS" AND SHOWS NOTHING.** Android silently drops a
    new task over lock-task mode (the v1.0.36 installer lesson), so the text share resolved and
    the JS side announced "נפתחה חלונית שיתוף". Both native share methods now REFUSE first
    (`refuseUnderLockTask` → `reject("locked", "LOCKED")`), `shareFile` answers `'locked'`, the
    export says the device is locked, and `shareText` (incl. "שיתוף האפליקציה") COPIES instead.
    **Never unpin to share** — guard-pinned (unpinning raises the device keyguard).
  - **"📋 העתקת הרשימה" IS ALWAYS ON SCREEN AND COPIES THE FILE'S OWN TEXT** (user decision
    2026-10-05: same text as the file, `#` header included, so a paste into the import box on
    another device is identical to importing the file). `platform.copyText`: native
    `KidsNative.copyText` (ClipboardManager on the UI thread; no permission; no window, so the
    kiosk cannot swallow it; a too-large clip THROWS and is reported; it never reads the clip
    back — Android 12+ would toast "pasted from your clipboard") → async Clipboard API →
    `execCommand('copy')`. A failed copy is SAID and shows the list in a **selectable** box:
    the old "shown" rung was a modal, and `<body>` sets `user-select:none`, which a READONLY
    textarea inherits — it displayed the list and offered no way to take it.
  - **A LINK IS FOLLOWED BY ` ,`** (space BEFORE the first comma): linkifiers treat `,` as part
    of a URL path, so `…/UC…,קוקומלון,auto` was one broken link in WhatsApp. BEFORE, never after:
    `parseCsv` opens a quote only at a field's first character, so `link, "a, b"` splits a quoted
    title (measured). Every older app reads it unchanged — fields are trimmed. The link itself is
    now quoted when it carries a comma (a direct-file URL used to split its own line).
  - **SEVERAL PROFILES = ONE SECTION EACH** (user decision). A picker of profile chips above the
    buttons — hidden with one profile, the open one pre-ticked, session-local (never synced,
    re-seeded when the parent screen belongs to another profile), the selection decided by pure
    `plan.linksExportSelection` (nothing ticked is REFUSED, never a silent "everyone"/"the open
    one"). Pure `linksfile.serializeLinksExport`: ONE profile with content = the single-profile
    file byte-for-byte; two or more = one header with NO profile name + `# ===== פרופיל: X =====`
    per section. ⚠️ **THE `=====` IS THE COMPATIBILITY MECHANISM**: an older app's
    `profileNameFromLines` regex never matches it, so it cannot offer "a new profile named X"
    holding every child's content — it imports the whole list into the profile it is told to.
    An empty profile gets no section (it would mint an empty profile on import) and is NAMED.
    Each profile is collected from ITS OWN scopes (`collectLinksExport(prof.id)` — guard-pinned;
    reading the open profile would export one child's list N times).
  - **IMPORT OF A MULTI-PROFILE LIST ASKS ONCE** (`plan.linksSectionsConfirm`): every section to
    the profile of the same NAME (`linksfile.matchSectionTargets`, the profileNameExists
    comparison), or everything into the open profile (the deduplicated union), or nothing. ONE
    unified `linksImportFromText` over a list of targets — still exactly one denied question
    (each target against its OWN tombstones) and one `refreshAfterAdd` (the open profile's; the
    sync runs per profile, so another profile's channels fill when it is entered, and
    `linksSectionsOutcome` says so). **PULL BEFORE MINTING** (`pullPeerProfiles`, the extracted
    pull half of `profileNameClash`): a sibling that exists only on another device is imported
    INTO, never created twice (v1.0.22). New profiles are created, NOT activated. A single-
    section list (every pre-v1.0.93 file) takes the old dialog, unchanged.
  - ⚠️ **`ensureSources` BECAME `ensureSourcesFor(profileId)`** — the ONE provisional mint
    (`lib:p:<id>`, `updatedAt: 0`, the v1.0.81 rule), with `ensureSources` delegating. A profile
    never opened has no sources record, and `applyLinksPlan`'s fallback is the PERSONAL scope —
    subscriptions written there sit where the library never reads. The v1.0.81 guard was
    re-anchored deliberately and now also bans a second, private mint.
  - Also fixed: the export's "N לינקים" counted every file TWICE (`files` ⊂ `videos`, and the sum
    added both); `#links-msg` moved directly under the buttons (below the open paste box it sat
    off-screen on a phone).
  - **KNOWN BOUND** (user decision: later, separately): a Drive folder still exports one line
    per FILE — a 751-song collection is ~75K characters and WhatsApp cuts at ~65K — so the copy
    warns past `LINKS_CHAT_MAX_CHARS` (60000). Exporting a Drive folder as ONE link is its own
    future change. **Superseded in the v1.3.0 tree**: an imported Drive folder tree now exports
    as one folder link (`linksfile.driveFolderExportPlan`). A Drive file is left off the list
    only when this device's own walk of that tree saw it there; every tree is HELD (no folder
    line, one line per live file) while the profile holds any parked or deleted Drive file; and
    importing a folder line walks it under the list's one denied question — see the v1.3.0
    entry. The 60000-character warning stays for lists that are long anyway.
  - 24 unit tests (18 for the links format/sections/round trip and the sentences; 6 for
    `platform.copyText`/`fileUriToPath`/the lock refusal in the new `test/platform.test.mjs`) +
    5 invariants guards and 4 re-anchored ones; **every new guard proven red on a planted regression (24 plants)**,
    reverted with `git restore` on a committed checkpoint. Java compiles (the class carries
    `copyText`/`refuseUnderLockTask`). **Browser-verified end to end through the real PIN gate**:
    the picker (2 → 3 chips after an import), one-profile copy (the `# פרופיל:` header, ` ,`,
    quoted titles), two-profile copy (two sections, each child's OWN playlist and video), the
    failed copy showing the list fully selected with `user-select:text` under a `none` body, the
    export's four native rungs with stubbed plugins (the share received the DECODED Hebrew path;
    `locked` and a generic failure each with their own sentence), the per-profile import
    creating דני WITHOUT switching to it (`lib:p:` + `updatedAt 0`, the channel's auto flag,
    nothing in the personal scope), the merge answer creating nobody and deduplicating, cancel
    writing nothing, and an old single-profile file getting the old dialog. **The real
    clipboard, the share sheet and the kiosk refusal are DEVICE checklist items.**

- v1.0.92 — **A HEADSET'S / HANDS-FREE'S FORWARD AND BACK KEYS CHANGE VIDEO** (user request:
  "בנוסף להשהייה או המשך … גם לדלג לסרטון הבא או לקודם על ידי לחיצה על המקש המתאים קדימה או
  אחורה בדיבורית" — the v1.0.88 session gave that button pause/resume; this is the other half).
  - ⚠️ **HALF OF IT ALREADY EXISTED AND STILL DID NOT WORK, WHICH IS THE LESSON.** v1.0.84
    routed a headset's ⏮/⏭ to a real track change and v1.0.85 shipped a field fix for it —
    but that release's own note says **"DEVICE-only: a physical watch/car button cannot be
    proven by any test"**, and nobody ever pressed one. The keys fell through to
    `super.onMediaButtonEvent`, whose default dispatch gates NEXT/PREVIOUS on the actions
    the session advertises AND on framework state we do not own. **A "fix" whose only
    verification is a checklist item nobody ticked is a hypothesis, not a fix.**
  - **⏮/⏭ ARE OURS NOW** — the same three reasons v1.0.88 took over the toggle keys, reason 3
    doing the work here: owning the dispatch removes the dependence on per-OEM default
    behaviour. One code path from key to verb, no framework default in the middle.
    `onSkipToNext`/`onSkipToPrevious` STAY and are untouched: a CONTROLLER (a smartwatch UI,
    a car head unit) reaches them directly and never comes through the key handler, so
    v1.0.85's advertising fix is still load-bearing and must not be undone.
  - **⏪/⏩ (FAST_FORWARD/REWIND): A SHORT PRESS CHANGES TRACK, A LONG PRESS MOVES ±10s**
    (user decision 2026-09-10). This is the actual reported failure: **many kits label their
    forward/back keys ⏮/⏭ while sending FAST_FORWARD/REWIND**, and those went to
    `onRewind`/`onFastForward` → a ±10s seek — so the key moved ten seconds and stayed on the
    same video, which reads exactly as "the forward key does not go to the next video". The
    notification's own drawn ⏪10/⏩10 are UNAFFECTED and still ±10 (v1.0.68: the library is
    mostly long recordings) — they are custom actions and have no press duration at all.
  - ⚠️ **THE LONG PRESS IS A TIMER ARMED ON THE DOWN, NEVER `getRepeatCount()`.** An AVRCP
    hold is a press/release pair by spec and frequently produces NO Android auto-repeat, so
    a repeat-driven detector would be dead on precisely the Bluetooth devices this exists
    for. The timer also **fails toward doing something**: if the UP never arrives (a stack
    that delivers only a DOWN) it fires and the key seeks — never nothing — and it clears its
    own state so the next press is a clean short press again. It fires **ONCE per hold**: the
    v1.0.16 rule is that a held key must not scrub, because a stream of ±10s jumps runs past
    the end, YouTube fires ENDED, and the child is EJECTED from the video. A pending timer is
    cancelled in `releaseSession` (the "a control for a dead video" rule) — the command is
    retained natively and would otherwise land on the NEXT video.
  - **THE ONE-BUTTON HANDS-FREE: PRESS 1 STILL PAUSES INSTANTLY, PRESS 2+ CHANGES TRACK**
    (`togglePressVerb`, user decision). ⚠️ **AN INSTANT PAUSE AND A "CLEAN" DOUBLE-PRESS ARE
    MUTUALLY EXCLUSIVE ON ONE BUTTON** — telling one press from two REQUIRES waiting out the
    window, which is the cost v1.0.88 paid in the other direction and the user refused to pay
    back. So press 1 is dispatched immediately and the only artifact is that a double-press
    pauses for ~200ms before the next video starts, which is inaudible because the next video
    starts playing anyway. **There is deliberately NO triple-press = previous**, the usual
    headset convention: press 2 has already fired, so a triple would read pause → next →
    previous and land the child back on the video they started from. Each further press
    therefore advances one more track — monotone and predictable — and "previous" lives on the
    dedicated ⏮/⏪ keys. **The window errs SHORT** (300ms, the framework's own media
    double-tap timeout): too long and a parent who pauses and then presses again meaning
    "resume" gets the next video, while too short is merely pause+resume — the status quo,
    i.e. harmless. `SystemClock.uptimeMillis`, so a system clock change cannot widen it.
  - **A FLOATING VIDEO IS SKIPPABLE TOO** (the one JS line). A video in the v1.0.77 in-app
    mini leaves the watch view INACTIVE, so `pipSkip` refused and a headset ⏭ was **silently
    dead there**; it routes to `miniSkip` now — the track changes and the video STAYS
    floating, exactly like the mini's own ⏮/⏭, because a hardware key must not yank the child
    back onto the full watch screen.
  - ⚠️ **KNOWN BOUNDS, stated because they are real and unfixable in the app**: many
    hands-free kits swallow a double-press themselves ("redial last number") and those
    presses never reach Android; and a kit that sends only a key DOWN gets the ±10 rather
    than the track change. Both degrade toward a working button, never a dead one.
  - 2 invariants guards (the v1.0.84 order pin reshaped to an ORDER rather than a one-liner,
    the v1.0.88 toggle pin re-aimed at `togglePressVerb`), **every assertion proven red on a
    planted regression (17 plants)**. ⚠️ **ONE GUARD WAS PROVEN VACUOUS BY ITS OWN PLANT** —
    the v1.0.91 dead-constant trap verbatim: it checked that the two key codes were
    CLASSIFIED, and a plant that dropped `isSkipKey` from the branch CONDITION left the
    declaration behind and the guard GREEN, with the keys classified, dead, and back on
    `super`. It pins the live consumer now. Both java copies byte-identical; the APK compiles
    (the text-parity tests cannot see a Java syntax error).
  - **Browser-verified end to end through the real app with a stubbed bridge**, driving the
    REAL `playbackCommand` listener the native side emits into: a headset ⏭ walked
    וידאו 3 → 2 → 1 in the grid's own order and STOPPED at the end (no wrap), ⏮ walked back,
    and the answer button's toggle still paused and resumed. Then with the video FLOATING in
    the mini: ⏭ changed track twice and ⏮ once, each time staying `pw-mini` and playing, and
    the end of the list answered `null` instead of wrapping. **The key-to-verb mapping itself
    is DEVICE-ONLY** — no browser can press a Bluetooth button — and so is the ±10 half,
    which the dev server cannot show either (it serves no HTTP `Range`, so nothing is
    seekable); those verbs are unchanged v1.0.68 code that the notification's drawn buttons
    already use.

- v1.0.91 — **A BACKFILL THE CEILING LATCHED IS WALKED AGAIN, ONCE THERE IS ROOM** (the
  mechanism v1.0.90 deliberately deferred; same field report).
  - ⚠️ **THE LATCH IS WRITTEN BEFORE ANYTHING JUDGES WHAT IT FETCHED.** sync2 persists
    `backfillCursor`/`backfillDone` PER PAGE, inside the fetch loop — resumability across
    kills is the whole point (v1.0.18) — and `planMutations` only sees the candidates
    afterwards. So a library at `maxTotal` completes the walk, latches `backfillDone: true`,
    and THEN refuses every brand-new record as 'capped'. `planChannelFetch` reads that latch
    and answers 'rss' for ever: once the parent frees space the channel recovers only its
    ~15-video feed window, and the catalogue never returns. Until now the one act that
    repaired it was removing and re-adding the source (`db.deleteLibraryChannel` rearms the
    walk), which is exactly what v1.0.90's capped message tells the parent to do — a true
    instruction, and a strange thing to require of them.
  - **TWO STEPS, BECAUSE THEY CAN NEVER BE ONE RUN.** The run that reports capped drops is
    BY DEFINITION at the ceiling, so a one-shot "capped ⇒ re-arm" would fire at precisely
    the moment there is nowhere to put anything — the runaway, dressed as the fix. The loss
    is therefore REMEMBERED on the channel (`quota.planCapNote` → `backfillCappedAt`) and
    the re-arm is a separate question asked on every later run (`quota.planCapRearm`).
    Nothing else could reconstruct the fact afterwards: **a capped drop writes no record and
    no tombstone**, so if this run does not write it down, it never happened. It also means
    the run that finally recovers is producing NO drops at all — the channel is not being
    walked — which is why `recoverCappedWalks` loops over every subscribed channel and not
    just today's casualties.
  - **THE GATE IS HEADROOM (`CAP_REARM_HEADROOM` = 500), AND IT IS ONE RULE FOR BOTH CAP
    CAUSES.** The TOTAL ceiling needs room or the re-walk refills nothing and simply latches
    again; the PER-CHANNEL cap (`maxPerChannel` counts new records per RUN, so a >500-video
    channel drops its tail even in an empty library) needs room for the next slice, and the
    walk then terminates once the channel is whole. "Is there anywhere to put what we would
    fetch?" is the only question either cause actually asks. 500 = one full channel's worth,
    deliberately not a small number: a re-walk costs up to `BACKFILL_PAGE_BUDGET` (40) pages,
    so a parent deleting three videos must not buy a sweep.
  - **AND A COOLDOWN, BECAUSE A GUARD IS A THING THAT CAN BREAK** (the v1.0.58 rule: bound
    the LOOP, not just the data). The page budget is run-WIDE, so one run can never exceed 40
    pages however many channels re-arm; `CAP_REARM_COOLDOWN_MS` (24h) bounds the DAY, so a
    library oscillating at the ceiling cannot buy a sweep on every home entry. There is a
    convergence argument that makes this redundant — everything that frees space writes deny
    tombstones (`keepNewest`, 🗑️, `purgeRejected`, the rejected expiry), so a re-walk cannot
    refill what was freed — and a child's tablet should not depend on it being airtight. A
    blocked recovery KEEPS its note, so it is deferred, never lost.
  - ⚠️ **EVERY REFUSAL FAILS TOWARD THE STATUS QUO, and that direction IS the safety.**
    Re-arming wrongly costs quota and a family's mobile data on every sync, for ever;
    refusing wrongly costs nothing the parent did not already have. So: no API key ⇒ no
    re-arm (`planChannelFetch` could only answer 'rss', and the note is kept for the day a
    key arrives); an unreadable `total` or `maxTotal` ⇒ refuse rather than guess; and **a
    junk margin falls back to the CONFIGURED one, never to zero** — zero is "re-arm the
    moment one slot opens", i.e. the runaway itself, so it can only ever be a typo (the
    planRejectedPurge rule, pointed at the dangerous end).
  - **`noLongForm` IS NOT RESET.** It records a 404 on the derived long-form playlist — a
    fact about the CHANNEL, nothing to do with the cap — and clearing it would buy a probe on
    every recovery for a genuinely Shorts-only channel. (`deleteLibraryChannel` does clear
    it, correctly: an unsubscribe forgets everything we learned.) `playlistsDone` IS reset:
    the playlists tab latches identically and its output was refused just the same, and its
    stage is gated behind `backfillDone` so it would otherwise stay closed for ever.
  - **CHANNELS ONLY.** A standalone playlist (v1.0.26) already re-walks from page one every
    30 minutes — its stage gates on `lastRssCheckedAt`, not on `backfillDone` — so it has no
    latch to repair and would only collect a stamp nobody reads.
  - **BOTH STAMPS ARE PER-DEVICE** (`drive.PER_DEVICE_CHANNEL_FIELDS`, the v1.0.21 rule).
    They describe THIS device's walk against THIS device's library size, and both directions
    are wrong if they travel: a peer's `backfillCappedAt` re-arms a walk this device already
    completed, and a peer's `backfillRearmedAt` silences this device's own recovery for a day.
  - **`planMutations` NOW REPORTS `counts.total`** — the size the run leaves behind — and the
    gate reads THAT, never a recount. A second answer to "how full is the library" would let
    the cap and the thing that undoes it disagree, which is the one pair that must not
    (the pageAnyFolder/nextAfter rule).
  - 10 unit tests + 2 invariants guards, every guard proven red on a planted regression (21
    plants). ⚠️ **TWO GUARDS WERE PROVEN VACUOUS BY THEIR OWN PLANTS**, both classics of this
    file: an existence check on the stage's call was satisfied by putting `if (false)` in
    front of it (now pinned as an awaited, unconditional statement), and the dead-constant
    check was satisfied by the surviving `import` — replacing a fallback with its literal 500
    left the name in the file AND in the signature default, invisible today because the
    values are equal and silently wrong the day the constant moves (now the junk FALLBACKS
    are pinned, the one place no behaviour test can reach).
  - **Browser-verified end to end against a real 20000-record library** (the ceiling itself,
    seeded in the real IndexedDB, driven through the real `syncLibrary`): the stamps
    round-trip; a keyless run keeps the note and re-arms nothing; with a key the noted
    channel is re-armed — cursor cleared, note consumed — while a channel that lost nothing
    is untouched, and `planChannelFetch` then answers 'backfill'; the cooldown refuses a
    second recovery the same day and grants it the next; neither stamp appears in a real
    `serializeDb` nor is adopted by `mergeChannelForApply`; and THE GATE ITSELF, at the real
    boundary — **refused at 20000 (0 free) and at 19600 (400 free), recovered at exactly
    19500 (500 free)**, keeping its note through both refusals.

- v1.0.90 — **THE LIBRARY CEILING ROSE TO 20000, AND A CAPPED IMPORT SAYS THE WAY BACK**
  (field report 2026-09-09, the user's own family: "הערוץ נוסף, אבל הספרייה הגיעה למגבלת
  הסרטונים — 34 סרטונים לא נוספו" on a channel that then held exactly 2 videos).
  - **THE DIAGNOSIS WAS THE v1.0.37 MESSAGE DOING ITS JOB**: the library scope really held
    ~12000 records (`total = existing.size` in `planMutations` counts live + pending +
    rejected), every brand-new record was refused at the ceiling, and the 2 that "imported"
    were title-twin MERGES — the twin/prior branches sit ABOVE the cap checks because they
    do not create records, so a full library still absorbs duplicates. That is correct
    behaviour, worth knowing: at the cap a new channel imports exactly its overlap with
    what the family already has, which reads as "the app imported 2 videos" (the v1.0.22
    field report's shape, this time with the honest message underneath it).
  - **`MAX_ITEMS_TOTAL` 12000 → 20000 — the SAME measurement, not a new number.** 20000 is
    the highest point the 2026-08-08 measurement covers (`loadMergeIndex` 468ms @20000,
    paid once per write-generation; paging flat). Raising past 20000 requires a NEW
    measurement first — the config comment says so. The cost that keeps growing is the
    Drive doc: ~614 B/record uncompacted ⇒ ~12MB per push at this cap, so the ceiling is a
    relief valve, not the answer — **the honest long-term bound is the v1.0.39 rolling
    window (`keepNewest`)**, which the user enabled as the other half of this decision.
  - ⚠️ **A CAPPED BACKFILL IS A LATCHED BACKFILL, AND THE OLD MESSAGE'S "ונסו שוב" WAS A
    FALSE PROMISE.** sync2 persists `backfillCursor`/`backfillDone` per PAGE, during the
    fetch — BEFORE `planMutations` drops every record as capped. So after freeing space a
    plain retry recovers only the ~15-video RSS window; the full catalogue never returns on
    its own. The one act that re-arms the walk is REMOVING AND RE-ADDING the source
    (`deleteLibraryChannel` rearms the backfill, v1.0.18), and `channelAddOutcome`'s capped
    branch now says exactly that, gender-agreed per source (ערוץ/רשימה — the v1.0.26 rule).
    Capped drops write no record and no tombstone, so a re-add loses nothing.
  - NOT DONE, deliberately: auto-re-arming the backfill when a run reports capped drops.
    While the library stays full that would re-walk up to 40 pages per capped channel every
    sync, burning quota and network forever; doing it safely needs a headroom gate and its
    own decisions — a future feature, not a rider on a config change.
    ⚠️ **DONE IN v1.0.91**, with exactly that gate — see below. The re-add instruction this
    release added stays correct and stays the parent's own lever; it is no longer the ONLY
    way back.
  - 1 unit test (the capped message: count, cause, the re-add instruction in both genders,
    the partial-cap clause, junk `capped`), proven red on a planted regression (the old
    wording replanted). The caps themselves stay pinned symbolically (`effectiveCaps`
    floors at config; the dead-constant guard), so no test hardcodes the value.

- v1.0.89 — **ניגון רציף SKIPS A WRAPPED GIFT INSTEAD OF DYING ON IT** (field report:
  "למרות שהדגל ״ניגון רציף״ דולק, הסרטון הבא לא מתנגן אלא בסיומו חוזרים לתיקיה" — the flag
  was on and the chain still popped the child back to the folder).
  - **ROOT CAUSE, REPRODUCED IN THE BROWSER BEFORE ANY FIX**: the v1.0.25 stop-at-gift rule
    (`planAutoplay` → `'stop', 'next-is-gift'`) colliding with two other deliberate designs.
    `planGifts` wraps exactly the NEWEST arrivals, and channel folders render newest-first —
    so the head of every active channel folder is wrapped gifts, the very next tile after
    the video the child just watched. The chain therefore died after ONE video on precisely
    the folders a family actually uses, which is the report verbatim. Traced live:
    `next= yt:…` → `plan= {"action":"stop","reason":"next-is-gift"}` → `view-folder`.
  - ⚠️ **THIS SUPERSEDES THE v1.0.25 STOP-AT-GIFT DECISION, DELIBERATELY** (user request
    2026-09-08: "בסיום סרטון אחד יתנגן הסרטון הבא באופן אוטומטי"). The RITUAL the stop
    protected is untouched — better protected, in fact: the chain now walks PAST a wrapped
    gift, **never opening it** (the pipSkipTarget rule, v1.0.63/76: a wrapped gift is
    SKIPPED, never opened), so the tile stays wrapped for the child's own first tap while
    the music keeps playing. Stopping had protected the ritual by sacrificing the feature.
  - **PURE `playerlogic.autoplayNextTarget({ item, fetchNext, isGift, max })`** is the
    mechanism: an injectable bounded walk over `nextAfter` (one keyset read per step — the
    folder is never materialized), returning the first NON-gift or null. TOTAL, each
    failure direction chosen: a THROWING gift predicate reads as "gift" (an unknown must
    never be OPENED — fail closed; the walk moves past it), a throwing/empty `fetchNext`
    answers null (an honest end), and a nonsense `max` falls back to the default, never to
    zero (the planRejectedPurge rule — a config typo must not turn every gift back into a
    wall). The predicate app.js injects reads the SAME `giftStates` map `tileEl` renders
    by, so the chain can never disagree with what the child sees wrapped.
  - **THE BOUND IS THE GIFT SYSTEM'S OWN CEILING** (`AUTOPLAY_GIFT_SKIP_MAX` = 12):
    `planGifts` caps OUTSTANDING gifts at 12 per child, so a longer contiguous run of
    wrapped tiles cannot exist and a higher cap buys nothing. Cap SKIPS ⇒ cap+1 fetches,
    count-pinned by a unit test (the v1.0.58 Drive-walk lesson: bound the LOOP, not just
    the data — a broken predicate can only truncate, never hang).
  - **THE v1.0.25 STOP SURVIVES AS THE BACKSTOP** (the resolveCuration pattern: the pure
    helper is the mechanism, the plan rule is the second layer). `planAutoplay` still
    answers `'stop', 'next-is-gift'` for a gift that somehow reaches it, so a bug in the
    walk still cannot OPEN a gift — and the 🎁 folder itself is still never chained
    (`folderId 'new'` stop untouched). **Only gifts within the window = an honest end**:
    the chain returns to the folder with no countdown teasing a video that will not come.
  - 5 unit tests (skip, run-of-gifts, honest end, the exact fetch bound, totality incl.
    the fail-closed predicate and the nonsense-cap fallback) + 1 invariants guard (the
    wiring node cannot execute: onVideoFinished delegates to the walker — a bare
    `nextAfter` read is banned; the injected predicate is anchored INSIDE the call, because
    the backstop line below it names the same fields and an unanchored match stayed green
    with the predicate replaced by `() => false`; the backstop and its `nextIsGift` feed
    pinned; the cap pinned to a live consumer). Every guard proven red on a planted
    regression (7 plants). **Browser-verified end to end with a stubbed YT engine (12
    checks)**: וידאו 1 → countdown → וידאו 3 with the wrapped וידאו 2 skipped, never
    opened, and STILL WRAPPED back in the folder; a folder with only gifts ahead ending
    honestly at the folder with no countdown and both gifts wrapped.

- v1.0.88 — **A HEADSET'S ANSWER BUTTON PAUSES AND RESUMES THE VIDEO** (user request:
  "לחיצה על כפתור ענה בדיבורית תתחיל ניגון או תעצור בהתאמה"). The v1.0.84 session already
  routed a watch's ⏯; the single-button hands-free path rode the FRAMEWORK's default
  `onMediaButtonEvent`, and that default is what this release replaces.
  - **THE DISPATCH IS OURS NOW** (`onMediaButtonEvent` override in PlaybackService, both
    java copies), for three reasons: the default DELAYS every single press by the
    double-tap window (waiting to see whether a second press makes it a "next" — a pause
    button that answers half a second late reads as broken); it picks the toggle DIRECTION
    from the session's LAST PUBLISHED PlaybackState, which rides an async JS→bridge
    republish, so a press landing inside that window is dispatched off a stale state; and
    owning it removes the dependence on per-OEM default-dispatch behaviour.
    `KEYCODE_HEADSETHOOK`/`KEYCODE_MEDIA_PLAY_PAUSE` emit `"toggle"` immediately;
    `KEYCODE_MEDIA_PLAY`/`KEYCODE_MEDIA_PAUSE` carry their DIRECTION. Emitted on the DOWN
    with repeatCount 0 only (a held button auto-repeats — the dpad.js lesson), and the
    WHOLE key stream of handled codes is consumed so the framework default cannot
    double-handle the same press; every other key (NEXT/PREVIOUS/REWIND/FAST_FORWARD)
    falls through to `super`, keeping the v1.0.84 track-skip and ±10 callbacks.
  - **THE COST, deliberate**: a single-button headset's double-press no longer skips a
    track (it is pause+resume now). Instant, deterministic toggling is the user's explicit
    ask; headsets with dedicated ⏮/⏭ keys keep the track skip.
  - ⚠️ **A DIRECTIONAL VERB MUST NEVER INVERT, and until now every one could.** The
    session's transport callbacks all mapped to `"toggle"`, so a controller sending an
    explicit PAUSE to an already-paused session RESUMED it — and `onStop` while paused
    STARTED the video: sound beginning on the command that means "stop sound". The
    callbacks are directional now (`onPlay`→`"play"`, `onPause`/`onStop`→`"pause"`; this
    player has no teardown-by-controller, and stop must never start), and pure
    **`playerlogic.transportIntent(action, playing)`** → `'pause' | 'resume' | null` is
    the ONE rule every verb routes through in `handlePlaybackCommand` — decided against
    the LIVE `playbackState()`, never the published one; a satisfied directional verb (or
    an unknown one) answers null and does NOTHING. The v1.0.74 report-what-happened
    contract is untouched: the handler still only asks the player and lets the engine's
    own event republish, and the v1.0.84 gates (`bgPlayLive || pipEnabled`, live-session
    not setting) admit the new verbs through the same branch.
  - 1 unit test (`transportIntent`, the full matrix incl. junk) + 1 invariants guard (14
    assertions: the four key codes, toggle-vs-directional mapping, the repeat guard, the
    consume + `super` fallthrough, `onStop` never `"toggle"`, JS routing through the pure
    rule) + the v1.0.74 toggle-line pin reshaped deliberately; every guard proven red on a
    planted regression (7). Both java copies byte-identical (the parity set). **A real
    headset/hands-free button is a DEVICE checklist item** (the v1.0.85 rule — no test can
    press it); the java compile gate is the release build itself, which `release.sh` runs
    before publishing.
- v1.0.87 — **THE SEARCH SCREEN REMEMBERS THE LAST 10 SEARCHES** (user request: "אם אני
  רוצה לחפש משהו פעמיים הוא כבר מופיע לי"; the 11th search evicts the OLDEST, so the ten
  most recent always remain). Tappable 🕒 chips under the search bar, shown only while the
  input is EMPTY — results own the screen once a query exists — and hidden when there is no
  history. One history serves BOTH the home search and the v1.0.58 folder-scoped search (a
  query is a query in either scope); a chip tap fills the input and renders immediately,
  skipping the 180ms debounce.
  - **THE PURE DECISIONS LIVE IN [search.js](www/js/search.js) BESIDE THE RANKING**
    (`readRecentSearches` / `pushRecentSearch`, node-tested; `RECENT_SEARCH_MAX = 10` in
    config.js is their one cap — a guard pins that app.js delegates and never hand-rolls a
    second copy). Both are TOTAL: the list lives in Preferences, which can hold junk, and
    junk must read as "no history", never a thrown search screen. **Dedupe is by
    `normalizeTitle`, the same key the ranking matches by** — "פרפרים" and "פַּרְפָּרִים 🦋" are
    ONE intent and must not burn two of the ten slots; a repeat MOVES to the front carrying
    the newest typed form. A junk-length entry is DROPPED, never truncated (a slice can cut
    a surrogate pair in half — the normalizeProfileName lesson). "Nothing to record"
    returns the SAME array reference so the caller can skip the Preferences write.
  - **A QUERY IS RECORDED WHERE IT PROVES USEFUL, NEVER PER KEYSTROKE**: a tapped result
    (a CAPTURE listener on the grid — the tile's own handler navigates away, so the query
    must be read before anything moves), Enter (the on-screen keyboard's 🔍 — which also
    `blur()`s the input to hand the screen back to the results), and a chip tap (reusing a
    saved search refreshes its recency). The input event renders per keystroke, so
    recording THERE would fill all ten slots with prefixes of one search ("ד", "דינ",
    "דינו"…) — guard-pinned by ABSENCE in the input handler. A query below `rankItems`' own
    minLength (2, normalized) is never recorded: it can never show results, so its chip
    would run a search that finds nothing.
  - **DEVICE-LOCAL PER PROFILE** (`recentsearch:<pid>` in Preferences), the playedAt rule
    (v1.0.57): what was searched on this tablet is about this tablet, and a sibling on a
    shared account must not inherit it. An invariant pins the key out of
    drive/settings/snapshot, the `contain:` pattern.
  - **THE PAINT HIDES FIRST, SYNCHRONOUSLY** (`refreshRecentSearches`): the row is hidden
    and emptied BEFORE the async Preferences read, so a stale row — possibly ANOTHER
    PROFILE's history — can never flash on open; after the await the profile and the input
    are RE-CHECKED (the logoTarget rule: a late read never paints into a screen that moved
    on). Chips are real `<button>`s — the TV focus ring covers `button`, and a div is
    unreachable from a remote. Erasing the query brings the chips back (the input listener
    refreshes the row outside the render debounce, so they hide the instant typing starts).
  - 4 unit tests + 1 invariants guard (13 assertions), every guard proven red on a planted
    regression (11 plants: eviction, dedupe, a dead open path, keystroke recording, the
    capture flag, hide-before-read, a hand-rolled cap, the key leaking into drive.js, Enter
    silent, div chips, the profile re-check). **Browser-verified end to end on the live app
    (22 checks)**: a fresh profile, a seeded record, the result-tap recording before
    navigation, Enter recording + blurring, chips newest-first, a chip tap filling and
    rendering immediately, clearing the input restoring the row, 11 searches leaving
    exactly 10 chips with the oldest evicted, a repeat moving to the front without growing
    the list, and a 1-char query never recorded.
- v1.0.86 — **A TAP CAN OPEN A VIDEO WINDOWED INSTEAD OF FULLSCREEN** (user request): a new
  per-profile settings flag, "לחיצה על סרטון פותחת אותו במסך מלא", **ON by default** (today's
  behaviour, so a family that never opens the screen sees no change), **SYNCED** through the
  v1.0.25 channel like every control flag.
  - **IT IS THE v1.0.73 PURE DECISION, ONE PARAMETER WIDER**: `opensFullscreen(item, enabled
    = true)` — the automatic fullscreen is refused when `enabled === false`. ⚠️ **ONLY AN
    EXPLICIT false OPTS OUT**, the same fail-toward-status-quo direction as the audio rule:
    the flag rides a settings store that can be unwritten, junk, or a peer's older document,
    and every one of those must keep today's fullscreen rather than quietly open videos
    windowed. The default-`true` parameter is load-bearing — every legacy caller (autoplay
    chain, tests) keeps the shipped behaviour untouched. Audio still opts out regardless
    (v1.0.73), so the flag only ever ADDS the ability to open a *video* windowed.
  - **THE CALL SITE PASSES A CACHED MODULE FLAG** (`openFullscreenEnabled`), never an awaited
    read — `openWatch` consults it INSIDE the tap gesture and the v1.0.2 rule forbids an
    `await` before `enterPlayerFullscreen()` (it would void the user activation and the
    request would be denied). Refreshed in `loadGiftStates` (the `resumeEnabled` shape) with
    the **OPPOSITE catch direction**: a failed settings read falls back to `true`, because an
    unreadable store must never strand the child in the windowed player nobody chose.
  - **ONLY THE AUTOMATIC OPEN IS GOVERNED — ⛶ STAYS** (user decision 2026-09-07): the HUD's
    fullscreen button still enlarges by hand in either state, so "windowed" is a default, not
    a prohibition. `SAFE_ON_TIE: openFullscreen → true` (no safety asymmetry either way, so a
    tie keeps the shipped behaviour — note the generic string fallback happens to answer the
    same for a boolean tie, so the entry is pinned in invariants, not settings.test).
  - Applies on Android TV too (same call site). A peer's change lands on the next home entry,
    the resume/bgPlay latency. 1 unit test (`opensFullscreen` with the flag) + the tie pin +
    the v1.0.40/73 guard extended (the call passes the cached flag; strict-false gate) + a new
    end-to-end wiring guard + a per-profile on-the-wire merge test (the sync the user asked to
    verify), every guard proven red on a planted regression (8). **Browser-verified end to
    end through the real PIN gate and the real toggle**: default ON opened a file/video
    fullscreen and an audio file windowed; the toggle rendered checked with the child's name
    and the hint; switching it OFF wrote `openFullscreen:{v:false}` to the synced channel and
    the SAME video then opened windowed with ZERO fullscreen requests, while ⛶ still enlarged
    it.
- v1.0.85 — **A SMARTWATCH'S NEXT/PREVIOUS NOW ACTUALLY SKIPS** (field report on v1.0.84: pause
  worked from the watch, but its ⏮/⏭ did nothing). ⚠️ **A MediaController (a smartwatch, a car
  head unit) SENDS only the transport actions the session ADVERTISES.** v1.0.70 removed
  `ACTION_SKIP_TO_NEXT/PREVIOUS` from the advertised `PlaybackState` believing "hardware buttons
  arrive regardless of advertising" — TRUE for a wired headset's KEY event, FALSE for a watch
  controller. Pause worked because `ACTION_PLAY_PAUSE` is advertised; skip was silent because it
  was not. The fix re-advertises `ACTION_SKIP_TO_NEXT | ACTION_SKIP_TO_PREVIOUS` (the callbacks
  → `next`/`prev` → track skip already shipped in v1.0.84). **v1.0.70's icon concern was only
  ever about the ±10 SEEK** (a standard REWIND/FF action wears a standard triangle), which is why
  the ±10 stays a CUSTOM action; the skip triangles the system now draws correctly CHANGE TRACK.
  Invariants guard REVERSED (skip must be advertised again). Both java copies; APK compiles.
  **DEVICE-only — a physical watch/car button cannot be proven by any test.**
- v1.0.84 — **BLUETOOTH / HEADSET / WATCH / CAR CONTROL DURING ALL PLAYBACK** (user request:
  a smartwatch, headphones or a car kit should play/pause, stop and change track). The
  framework `MediaSession` (v1.0.65) already routed those, but ONLY while background playback
  (`bgPlay`) was on, only for files, and "next" meant ±10s.
  - **THE SESSION IS NOW ARMED WHENEVER A VIDEO PLAYS, ANY ENGINE** (pure
    `playerlogic.mediaSessionActive` = item && playing). This is the whole feature: an external
    controller works during ordinary viewing, not only under the opt-in setting. The session is
    the CONTROL SURFACE; `backgroundPlayDecision` is a SEPARATE question (does it keep playing
    when the screen goes off — files only). **YouTube is included** (a session while the screen
    is on) but still pauses on background, because `onAppPause` keeps reading
    `bgPlayEnabled && bgPlayLive` — broadening the session never keeps a throttled WebView
    "playing". `bgPlayLive` now means "the media session/service is live", not "background mode".
  - **A HEADSET/WATCH/CAR's ⏮/⏭ KEYS CHANGE THE TRACK** (`onSkipToNext/Previous` → `next`/`prev`
    → the same gift-skipping, no-wrap `pipSkip` the PiP window uses). The lock-screen/car DRAWN
    buttons stay the ±10s custom actions (v1.0.68 — long recordings); only the PHYSICAL media
    keys skip, and hardware buttons reach `onSkipToNext/Previous` whether or not advertised.
  - **THE TRANSPORT GATES READ THE LIVE SESSION** (`bgPlayLive`), never the `bgPlay` SETTING —
    or the controls would die outside background mode. `prev`/`next` route to `pipSkip` BEFORE
    the gate (works for PiP AND a BT skip). **No new permission**: media buttons route to the
    active session automatically.
  - ⚠️ **CONSEQUENCE (rides the release notes): the media notification now appears during ALL
    playback**, for every family, not just background mode (the user accepted this — it is also
    the lock-screen control). It has no content intent, so it is not a way out of a kiosk/lock.
  - 1 unit test (`mediaSessionActive`) + invariants (native ⏮/⏭ → next/prev in both java copies;
    `armBackgroundPlayback` arms via `mediaSessionActive` not `backgroundPlayDecision`; the
    transport gates read `bgPlayLive`; `onAppPause` still gates keep-playing on the setting),
    every guard proven red on a planted regression (3). Both java copies byte-identical; APK
    compiles. **The real BT/lock-screen/car behaviour is a DEVICE checklist item.**
- v1.0.83 — **MEDIA PLAYS ON ANY APPROVED SITE** (field report: anafeam-kids.co.il played in
  parent mode but not child mode). Confirmed live: the player is a `<video>` streaming HLS
  (`.m3u8` + segments) from a CDN on another host (`*.b-cdn.net`) — a third-party SUBRESOURCE.
  Parent mode navigates unrestricted so it played; child mode's strict subresource filter
  blocked the CDN, and because it is a subresource (not a navigation) it failed SILENTLY (no
  blocked page, so v1.0.78's per-site toggle was undiscoverable).
  - **THE SAFETY BOUNDARY GAINED ONE TARGETED RELAXATION** (user decision): a `<video>`/`<audio>`
    on an APPROVED page may stream from any https host. Pure `weblock.isMediaUrl` (extension at
    the END OF THE PATH, before `?token`/`#frag`, so `…/playlist.m3u8?bcdn_token=…` matches but a
    tracker whose QUERY merely names `video.mp4` does not), mirrored in native
    `KidsWebPlugin.subresourceAllowed` (both java copies). **Scripts, trackers, analytics pixels
    and embeds carry no media extension and stay blocked; navigation is untouched**, so the child
    can still only ever BE on an approved page. The v1.0.78 `allowExternal` per-rule opt-out
    remains for the rest.
  - Invariants pin that BOTH the JS spec and the NATIVE filter allow media (the native
    enforcement is device-only — the v1.0.78 browser-sim trap). Device-only for the real
    playback.
- v1.0.79 — ⚠️ **DISCONNECTING ONE SITE WIPED EVERY PROFILE'S LIBRARY — THE WORST
  DATA-LOSS BUG THE APP HAS SHIPPED** (field report: "באג שמחק לי את כל הרשימות של הסרטונים
  מכל הפרופילים ואני לא רואה שום סרטון בשום פרופיל"). The parent pressed a site's **"ניתוק"**
  (disconnect) button, then the **"הסר"** (remove) button, and every profile came back empty.
  - **ROOT CAUSE: `clearSiteData` CALLED `WebStorage.getInstance().deleteAllData()`.**
    `WebStorage` is a **per-app SINGLETON** shared across every WebView in the process, and
    `deleteAllData()` clears **ALL origins'** Web Storage — including the Capacitor bridge
    WebView's IndexedDB, where `db.js` keeps every profile's whole library. So "disconnect
    ONE site" silently deleted **all videos of all profiles**. Profiles, the PIN and settings
    survived only because they live in native Preferences, not Web Storage — which is exactly
    why the report was "empty profiles", not "no profiles". The culprit is **ניתוק**, not הסר.
  - **THE FIX: `clearSiteData` NOW CLEARS ONLY THE HOST'S LOGIN COOKIES, AND TOUCHES NOTHING
    ELSE.** There is NO per-host Web Storage API on Android (`deleteOrigin` is deprecated and
    does not reliably cover IndexedDB), so the honest scope of a "log out of this site" is the
    host's cookies — the primary auth — expired by name against `https://host`, `https://.host`
    and `https://www.host`, then `flush()`ed. A purely localStorage-based session may linger;
    a lingering login is incomparably smaller than erasing the family's library. The `import
    android.webkit.WebStorage;` is gone from both java copies.
  - **THE BUTTON IS RELABELLED `התנתקות` (log out), NOT `ניתוק`**, and its confirm now says
    what actually happens: "הכניסה (login) שלך ל-<host> תימחק … הסרטונים והרשימות לא ייפגעו".
    The old label + "החיבור והנתונים … יימחקו" READ LIKE A DELETE, which is how a parent
    trying to remove a site reached for the one control that could destroy their library.
  - **הסר WAS NEVER BUGGY.** The 🗑️/"הסר" button on a site row is `removeSiteEntry` →
    `db.deleteSiteEntry` — it removes ONE `siteEntries` row and writes its tombstone; it never
    touches videos. The data loss was entirely `ניתוק`; pressing הסר afterwards only removed
    the (now-harmless) site entry. There are two lists and thus three controls, deliberately:
    **התנתקות** (log out of a site — clear its login), **🗑️ on a shortcut** (remove the child's
    TILE, the address stays approved for browsing), **🗑️ on a rule** (remove the browsing
    permission itself).
  - ⚠️ **THE DOCS HAD DOCUMENTED THE CATASTROPHE AS A FEATURE.** `docs/WEBSITES.md §8` read
    "clearSiteData is not surgical … the shared DOM storage is entirely deleted" — describing
    a whole-app wipe as a known limitation of a per-site button. Rewritten as the invariant.
    (The v1.0.64 lesson, inverted: a documented failure mode was not merely not-a-success —
    it was a live data-loss path nobody had read as one.)
  - **PURE-JAVA CHANGE, NO NODE TEST CAN EXECUTE IT** — so 1 invariants guard (both java
    copies, comment-stripped): `WebStorage`/`deleteAllData` banned ANYWHERE in the plugin, and
    `clearSiteData` must still `setCookie(` (disconnect must still log out). All three
    assertions proven red on a planted regression (the wipe reintroduced, a deprecated
    `deleteOrigin` proving the `WebStorage` ban is independent, and the cookie-clear removed).
    Java recompiles. **The actual on-device disconnect is a DEVICE checklist item.**
- v1.0.78 — **A CDN-HOSTED VIDEO ON AN APPROVED SITE PLAYS NOW** (field report:
  anafeam-kids.co.il — "האתר נוסף אבל לא הצלחתי לראות שום סרטון … למרות שאישרתי את הדף ואת
  התוכן שלו").
  - **ROOT CAUSE, MEASURED IN THE BROWSER**: the site's videos are a `<video>` playing an
    HLS `.m3u8` from a CDN on ANOTHER host (BunnyCDN `*.b-cdn.net`) — so the playlist and its
    segments are third-party SUBRESOURCES, refused by the strict default. ⚠️ **Not a
    navigation** (there is no "הורים" blocked page for it) — `shouldInterceptRequest` returns
    an empty 200 and the video just silently never loads. Allowing external content per rule
    (`weblock.subresourceAllowed` → `gov.allowExternal`) is the ONLY thing needed: I
    simulated Android System WebView (no native HLS) and the site FALLS BACK TO MSE and plays
    (MSE is supported in modern WebView), so no native player is required.
  - **THE CHILD'S BLOCKED-PAGE APPROVAL COULD NOT GRANT IT.** The parent-screen add (v1.0.48)
    asked about external content, but `askSiteRuleGrain` (the "child hit a wall → הורים →
    code" door) only asked WHICH SLICE (page/section/whole-site) and called
    `addSiteRule(chosen.canon)` with no `allowExternal` — so a parent approved the page and
    the video stayed blocked. Now it adds a SECOND step (user decision 2026-09-06:
    `askKid` has only three buttons, so the two axes — slice × external content — cannot
    share one dialog): the grain, then "לאפשר סרטונים ותוכן מאתרים אחרים?".
  - **BOTH DOORS MAP THEIR ANSWER THROUGH ONE PURE DECISION** (`plan.externalContentChoice`
    → 'with' | 'without' | 'cancel') so they cannot drift; 'third' = with, 'ok' (the safe
    primary) = without, a dismiss adds NOTHING (the v1.0.23 rule). And all THREE surfaces —
    the parent-screen add, the blocked-page step, and the per-rule toggle — now word it with
    ONE shared constant (`SITE_EXTERNAL_EXPLAIN`) that **names VIDEOS first**: the toggle's
    old "רק אם האתר נראה שבור" sent a parent whose video silently would not play hunting
    elsewhere, when for a video site external content is the NORMAL requirement.
  - The existing per-rule toggle (Parent → approved sites) already fixes an ALREADY-added
    rule; it was just undiscoverable, hence the reframed wording.
  - 1 unit test (`externalContentChoice`) + 1 weblock test (the exact CDN-subresource case) +
    the v1.0.48 guard extended to pin the blocked-page door, every guard proven red on a
    planted regression (5). Browser-verified end to end through the real PIN gate with a
    stubbed viewer: the blocked-page flow's two steps, "עם תוכן חיצוני" storing a whole-site
    rule with `allowExternal:true` and reopening the viewer with it, and "בלי" storing
    `false`. **The actual video playing in the native WebView is a DEVICE checklist item.**

- v1.0.77 — **BACK FLOATS THE VIDEO INTO AN IN-APP MINI-PLAYER** (user request: keep
  browsing the app while the video plays in a small draggable window, like minimizing INSIDE
  the YouTube app). The BACK companion to v1.0.76's HOME→OS-PiP, and a genuinely DIFFERENT
  mechanism: OS PiP backgrounds the whole app; this keeps the app FOREGROUND and browsable
  with the video floating over it.
  - ⚠️ **THE PLAYER IS NOW A TOP-LEVEL LAYER** (`#player-wrap` moved OUT of `#view-watch` to
    be a child of `#app`), because it must survive navigation to float over other screens —
    and it is NEVER reparented: **a reparented YouTube iframe RELOADS.** Three CSS modes:
    `pw-docked` (positioned onto `#player-slot` in the watch view — the unchanged look),
    `pw-mini` (a fixed draggable box), `pw-hidden`. Fullscreen still works in any mode.
  - ⚠️ **DOCKED POSITIONING IS SYNCED VIA setTimeout, NOT requestAnimationFrame.** The FIRST
    openWatch after load lays the watch view out over several frames, so a one-shot sync
    misses it — and **rAF is PAUSED while the page is hidden** (a backgrounded app, or a
    hidden preview pane), which stalled a rAF loop dead (measured in the browser: the docked
    player stayed 0×0). setTimeout fires regardless of visibility. Absolute positioning
    scrolls with the document on its own, so only settling retries + resize/fullscreen-exit
    syncs are needed; `syncDock` writes only on a real rect change.
  - **THE SAFETY BOUNDARY IS PURE `playerlogic.miniEligible`** (the user's own rule): BACK
    floats only when the `pip` setting is on, NO containment lock is active, the kiosk
    exit-lock is OFF, and a video is PLAYING — so it can never be a back door out of a lock.
    The kiosk is read from a sync mirror (`kioskCached`, set in applyExitLock/refreshPipState)
    because `onBack` must return a boolean synchronously. Shares the ONE `pip` setting with
    the OS-PiP (one flag, both behaviours). Watch `onBack` arms `minimizingToMini` and
    returns FALSE so nav still pops to the previous screen; `onLeave` sees the flag and keeps
    the player ALIVE (`enterMini`) instead of tearing it down.
  - ⚠️ **A REAL LEAVE NOW HAS TO HIDE THE PLAYER EXPLICITLY** (`hidePlayer()` in the watch
    `onLeave` teardown): nav used to hide it by hiding the watch view, but a top-level layer
    is not hidden by nav — without this it floated `pw-docked` over the next screen (measured).
  - **CONTROLS** (user decision 2026-09-06): free-drag with viewport bounds (a tap that does
    not move EXPANDS; a drag moves — `TAP_SLOP_PX`, the shield's own rule); ✕ closes (stop);
    ⛶ / a tap expands back to the watch screen WITHOUT restarting playback (`expandMini`
    repaints the chrome and docks the LIVE player); ⏮/⏭ change track and STAY floating
    (`miniSkip` → `playMini` → the shared `attachPlayer`, using the SAME frozen grid order as
    the PiP skip — `pipSkipTarget`, gifts skipped, no wrap). A NEW video tapped in the grid
    goes fullscreen/docked as always (openWatch).
  - **KEEPS PLAYING, TIMER SUSPENDED** (user decision): the idle "עדיין צופים?" timer holds
    while `miniActive` (the prompt is hidden by the mini CSS and would silently park the
    video); `posTimer` keeps banking the position (guarded by `isPlayerLive()`, not
    `nav.isActive('watch')`); a floating video that ENDS just closes the mini (`finishMini` —
    the autoplay chain belongs to the full screen).
  - **TORN DOWN WHEREVER A VIDEO MAY NOT FLOAT**: the PIN gate (`startPin`), a scheduled
    break (`showLockedScreen`), a profile switch (`activateProfile`) — `teardownMini` is
    guarded (a no-op when not mini), so the calls are safe everywhere.
  - **PURE DOM/CSS/JS — NO JAVA.** Unlike the OS PiP, the whole feature is browser-testable,
    and was verified end to end at a real 364px viewport: docked exactly over the slot on the
    first play; BACK→float keeping playback while the folder/home stayed browsable; the mini
    persisting across navigation; drag (bounded, not read as a tap); tap and ⛶ expanding; ⏭
    changing track (וידאו 1→2) staying mini; ✕ closing (paused, hidden); a new video going
    docked; and the kiosk gate refusing BACK-to-float and hiding the player on leave.
  - 1 unit test (`miniEligible`, 9 assertions) + 1 invariants guard (the top-level layer, the
    gate, the onLeave branches, the teardown points, the shared skip order, the idle
    suspension), every guard proven red on a planted regression (7).

- v1.0.76 — **HOME SHRINKS THE VIDEO INTO A FLOATING WINDOW (PiP)** (user request),
  **opt-in, per profile, OFF unless a parent turns it on** — the bgPlay shape (v1.0.63),
  one surface up.
  - **THE MECHANISM IS ANDROID'S OWN PICTURE-IN-PICTURE** (API 26+): the activity shrinks
    into a floating window over the launcher. The window's X and expand are the SYSTEM'S
    OWN affordances; only ⏮/⏯/⏭ are ours (RemoteActions), and their taps ride the EXISTING
    `playbackCommand` retained-until-consumed channel — no second command path.
  - ⚠️ **ENTERING PiP FIRES THE VERY appStateChange THE v1.0.32 SCREEN-OFF HANDLER PAUSES
    ON.** Android pauses the activity when the video shrinks — so without a gate the whole
    feature is a frozen floating frame. `inPipMode` is set by the native `pipChanged`
    event, which Android fires BEFORE the onPause (onPictureInPictureModeChanged precedes
    it, and bridge events keep their order); the handler's FIRST line consults it.
    Guard-pinned as an ORDER (the gate before the save), and the event order itself is a
    device checklist item — the one link no browser can prove.
  - **THE DECISION IS PUSHED AHEAD OF THE HOME PRESS** (`setPipState`): `onUserLeaveHint`
    is synchronous and cannot ask the bridge — the v1.0.63 cached-decision shape, one layer
    down, cached as statics in the plugin. Pure `playerlogic.pipEligibility` owns the rule;
    pushed from openWatch, every onPlayState, the watch view's onLeave, the setting/kiosk
    toggles, and both containment doors (engage + clear).
  - ⚠️ **EVERY LOCK REFUSES PiP, AND THAT IS THE SAFETY HALF OF THE FEATURE**: the floating
    window sits over the LAUNCHER, i.e. HOME with PiP armed walks the child out of the app
    with the video in tow — exactly the door the kiosk (exitLock), every containment mode
    and the scheduled break exist to close. Refused in JS (`pipEligibility`: kiosk/contained)
    AND natively (`maybeEnterPip` re-checks `inLockTaskStatic` — the OS refuses under screen
    pinning anyway, but the decision must be OURS, not an OS side effect). An unreadable
    kiosk setting reads as kiosk-ON (strict), and the settings hint SAYS the window floats
    over the home screen rather than letting a parent discover it. Browser-verified: with
    the kiosk on, the pushed state was `eligible:false` while the video kept `playing:true`.
  - **YOUTUBE IS INCLUDED — THE OPPOSITE OF bgPlay, DELIBERATELY** (user decision
    2026-09-06): in PiP the activity stays VISIBLE, so the WebView is never throttled or
    evicted — the reason YouTube is excluded from background playback does not apply. The YT
    engine therefore learned to report play/pause through `cb.onPlayState` (the file engine
    has since v1.0.74; through `cb`, NEVER `opts` — reuse() swaps it, and `opts` would report
    into the PREVIOUS video's callbacks). The background service is unaffected: republish is
    gated on `bgPlayLive`, which YouTube never arms. **Nothing pinned this before** — a plant
    deleting the YT reporter left the whole suite green, so a new guard covers it.
  - **⏮/⏭ ARE REAL TRACK SKIPS** (user decision 2026-09-06 — the notification keeps its
    ±10s, v1.0.68; two surfaces, two jobs). The track is built ONCE from `pageAnyFolder` —
    THE pagination entry point (the v1.0.63 precedent, capped at `PIP_TRACK_MAX`) — so the
    window can never disagree with the grid the child last saw. **A wrapped gift is SKIPPED,
    never opened** (pure `pipSkipTarget`; a THROWING gift predicate reads as "gift" — unknown
    must skip, fail closed); **no wrap-around** (a chain that loops plays all night); and the
    state is RE-READ after the await (v1.0.57 — the command is retained natively). The verbs
    route BEFORE the bgPlay gate: PiP works with background playback off, and the window's ⏯
    is admitted by `pipEnabled` alone — while ⏪10/⏩10 stay the notification's.
  - **THE WINDOW GOING AWAY HAS ITS OWN DOOR** (`pipHidden`): the X, or the screen turning
    off over it, arrive as `onStop` with NO appStateChange (the activity already paused at
    entry). Natively a dismissal is told from an EXPAND by what follows the mode change —
    onStop within 2s = dismissed, onResume = expanded. The JS door repeats the v1.0.32
    contract exactly: save FIRST (the live playhead), consult `backgroundPlayDecision`
    (screen-off over the window must not silence a legitimate bgPlay listen), pause IN
    PLACE, never stop().
  - **"עדיין צופים?" IS HELD DURING PiP** — the prompt renders inside `#player-wrap` and a
    PiP window forwards no taps to the page, so the question would be unanswerable; the
    counter is held at NOW like bgPlay's hidden branch (v1.0.63).
  - **IN THE WINDOW THE APP STRIPS TO THE VIDEO** (`html.pip`, CSS only): the whole activity
    is scaled into ~2 inches, so the top bar, title, grid and pager would be unreadable
    confetti. A fullscreen video already fills the window through the native custom view; the
    CSS covers the windowed case (the audio scene, a windowed video).
  - ⚠️ **TWO OF THE FIRST GUARDS WERE PROVEN VACUOUS BY THEIR OWN PLANTS**, the lesson of
    this release: a whole-function match on openWatch was satisfied by the onPlayState
    callback INSIDE it (re-anchored to the arm call), and a 700-char window from
    `onPipHidden(` reached INTO the neighbouring onAppPause once comments were stripped and
    matched THAT handler's `backgroundPlayDecision` (`handlerBody` — the appPauseBody
    brace-balancing, generalized — replaced it). A char window into app.js is a guess about
    distance; a balanced body is not. A guard also fired on the icon file's own comment (the
    v1.0.69 trap, a fourth time — read comment-stripped).
  - Icons are flat white vectors (alpha-tint, v1.0.66), no raster fallbacks (nothing here
    uses an API-24 attribute, v1.0.69), unmirrored transport glyphs. `pip: false` joined
    SAFE_ON_TIE — a tie that answers "on" quietly opens a door out of the app.
  - 2 unit tests (23 assertions) + 2 invariants guards (42 assertions), every guard proven
    red on a planted regression (12). APK builds and both PiP-touching java files are
    byte-identical across copies (KidsNativePlugin joined the parity set); the four drawables
    are confirmed PACKAGED. Browser-verified with a stubbed bridge on a real audio record:
    eligibility pushed on play for BOTH engines, the pause gate keeping the video playing on
    PiP entry, `pipHidden` pausing in place, ⏮/⏭ walking the real grid order with no
    wrap-around, a wrapped gift skipped, ⏯ working with bgPlay off, the idle prompt held, and
    the kiosk refusing PiP mid-play. **Real PiP — the window, its buttons, the event order,
    YouTube's behaviour inside it — is a DEVICE checklist item.**

- v1.0.76 — **THE APPROVED-SITES VIEWER GAINS BROWSER BACK/FORWARD** (user request: "כפתורים
  ימינה ושמאלה … כמו שיש בדפדפן אינטרנט"). Two buttons at the RTL-LEFT of the viewer bar
  (opposite the 🏠 pill), driving the WebView's OWN history (`goBack`/`goForward`).
  - **THE GLYPHS ARE THE APP'S OWN PAGER LANGUAGE** (`ui/pager.js`): ▶ = "previous" (back),
    ◀ = "next" (forward), mirrored for RTL — so a child meets ONE arrow convention across
    the whole app, and it matches Android's own RTL browser.
  - **GREYED WHEN DEAD** (`updateNavButtons`, `canGoBack`/`canGoForward` → `setEnabled` +
    35% alpha): a child must not tap an arrow that does nothing. Refreshed from open() and
    from EVERY history hook — `onPageStarted`, `onPageFinished` (where `canGoForward` flips
    to false once a new nav commits) and `doUpdateVisitedHistory` (a same-document pushState
    that `onPageStarted` misses).
  - ⚠️ **NOT A HOLE IN THE SAFETY BOUNDARY.** `goBack`/`goForward` reach only history
    entries that `shouldOverrideUrlLoading` ALREADY vetted when they first loaded, and a
    site lock rebuilds the overlay (mode change → forceClose → fresh WebView, empty history),
    so an in-lock history holds only in-lock pages. History navigation does not re-run the
    URL filter and does not need to. `weblock.js` is untouched — this is pure chrome.
  - Fields, not locals (the history hooks reach them), nulled in `forceClose` beside
    `titleView`. Both java copies; the ⚠️ guard's per-hook check is BRACE-BALANCED
    (`javaMethodBody`) after a fixed char window bled into the next hook and passed with a
    deleted call — the handlerBody trap, a third time.
  - **DEVICE-ONLY**: the viewer is a native overlay that does not exist in a browser, so the
    whole feature is a device-checklist item. 1 invariants guard (both copies), proven red
    on four planted regressions; APK compiles.

- v1.0.76 — **AN ACTIVE LOCK CAN BE RE-LOCKED, NOT ONLY RELEASED** (field report: "בפעם
  הראשונה שואל לכמה זמן, בפעם השנייה שאני רוצה לנעול — החלונית לא מופיעה").
  - **ROOT CAUSE: WITH ANY LOCK ACTIVE, EVERY PADLOCK TAP WAS RELEASE-ONLY** — the active
    branch of both `onLockTap` and `onSiteLockTap` did the code, cleared the lock, and
    RETURNED. So the "how long?" dialog appeared on the FIRST lock and never again: a parent
    who had locked a SITE and then wanted to lock the APP tapped the app padlock, met the
    code, and the lock simply released — there was no path to set a second lock, or to change
    a duration, without releasing first. Reproduced in the browser exactly (the PIN title
    read "קוד הורים לשחרור הנעילה" and the lock dropped to 🔓 with no dialog).
  - **THE FIX IS A CHOICE AFTER THE CODE** (pure `plan.relockChoice`, the user's decision
    2026-09-06): 'ok' = release (the primary button — the common intent when a 🔒 shows),
    'third' = re-lock with a FRESH duration, anything else = leave it be. Re-lock uses the
    scope of the padlock the parent tapped (so a site-locked parent tapping the app padlock
    gets an APP lock) and NEVER asks for the code twice — they just entered it. The mapping
    is pinned so a swapped pair cannot hand a child a release where the parent meant re-lock.
  - **THE FRESH-LOCK PATH IS UNCHANGED**: with no lock active the padlock still asks the code
    THEN the duration, straight through, no choice. `engageLock` (the shared duration-dialog
    opener) sits INSIDE `onSuccess`, never before the PIN — a guard pins that, because moving
    it out would drop the code gate on the first lock.
  - `computeLockTarget` is the ONE place that resolves a tapped padlock to {mode, fid,
    siteUrl} (or refuses an undescribable site / a folder with no folder), so the engage and
    re-lock paths can never compute the target differently.
  - This is also the mechanism feature 4 ("צלילה פנימה" — lock a deeper page) needs: a
    re-lock while a site lock is active is exactly how a parent narrows to a sub-page.
  - 1 unit test (`relockChoice`) + 1 invariants guard (both padlocks), every guard proven red
    on a planted regression (6). Browser-verified end to end through the real PIN gate: a
    second lock now opens the duration dialog pre-filled with the remembered value, re-lock
    engaged a new 45-min timer, release still cleared the lock, and a fresh lock still asked.

- v1.0.76 — **THE PARENT CAN LOCK A CHILD ONTO ONE PAGE'S URL-PREFIX, AND DIVE DEEPER**
  (user request: "לנעול דף ספציפי … הילד יוכל לגלוש בכל הכתובות עם התחילית … ולצלול פנימה
  ולשמור תתי-דפים").
  - **A PAGE LOCK IS A SITE LOCK, JUST NARROWER** — so it is a `siteGrain` FLAG on the
    existing 'site' mode, not a new mode. That one decision keeps every `mode === 'site'`
    check (the chrome, the boot reopen, the wasLocked branch, the exit/back handling)
    untouched: only the rule-narrowing reads the grain. `'host'` (the v1.0.67 behaviour, and
    the safe default) keeps the whole approved site; `'prefix'` keeps the locked page and its
    sub-pages.
  - **THE NARROWING IS PURE `weblock.rulesForLockedPage`**, the narrower sibling of
    `rulesForLockedSite`: it keeps ONE synthetic rule — the locked page's full path — so the
    child may navigate only to that prefix and DEEPER. ⚠️ **IT CAN ONLY NARROW, NEVER
    GRANT**: `matchRule` guarantees the governing rule's segments are a PREFIX of the page's,
    so the synthetic rule (the page's full segments) is a SUBSET of what the child could
    already reach. Comparison stays BY SEGMENT (`/abc/1/efg` never admits `/abc/1/efgX`), and
    it inherits the governing rule's `allowExternal`. An unmatched page yields `[]` → the
    caller refuses to engage (fail strict).
  - **NO JAVA CHANGE**: a prefix rule is just a longer-segment `{host,port,segments}` rule,
    and the native side already compares by segment. `openLockedSite` picks the narrowing by
    `containState.siteGrain` and hands over the result exactly as before.
  - **THE 🔒 ASKS THE GRAIN** (`plan.siteLockGrain`, user decision 2026-09-06): after the
    code, "כל האתר / רק הדף הזה". 'ok' = whole site (the primary button, the safe default),
    'third' = this page, else = backed out. **DIVING IN** rides feature 3's re-lock: navigate
    deeper inside the locked prefix, tap 🔒 → re-lock on the CURRENT page (`lockCandidateSiteUrl`,
    not the originally-locked one) → a narrower prefix. The grain is PERSISTED
    (`contain:<pid>:sitegrain`) so a page lock survives a restart as a page lock, and
    `evalContainment` defaults any unwritten/corrupted grain to `'host'` — the wider,
    already-shipped behaviour, never silently pinning a child onto one page.
  - ⚠️ **AND IT FIXES A LATENT v1.0.67 onDone BUG.** `onSiteLockTap`'s onDone used
    `if (!settled …)`, but `consumePinDone(true)` fires onDone BEFORE `pinOnSuccess` runs, so
    `settled` was still false on success and the site was reopened on TOP of the duration
    dialog. onDone now reads the SUCCESS BOOLEAN it is passed (`(ok) => { if (!ok) … }`), the
    pattern the share flow already used — reopen only on a real cancel.
  - 6 unit tests (`rulesForLockedPage` × 3, `siteLockGrain`, `evalContainment` grain, the
    page/site confirm text) + 1 invariants guard, every guard proven red on a planted
    regression (6). Browser-verified end to end through the real PIN gate with a stubbed
    viewer: the grain dialog, a page lock storing `prefix` and reopening with rules narrowed
    to `['abc','1','efg']` (sub-pages allowed, siblings/root/`efgX` blocked), a whole-site
    lock storing `host` with segments `[]`, and release from a page lock. **The site viewer
    itself is a DEVICE checklist item.**

- v1.0.75 — **A PAGE TURN NO LONGER FLASHES THE PAGE YOU LEFT** (field report: "אחרי
  שמדפדפים יש ריצוד ולרגע הדף הקודם מוצג, וכל הדפדוף לא חלק").
  - **ROOT CAUSE: THE ORDER IN `clearDrag`, AND THE COMMENT ON THE COMMIT PATH ALREADY
    PROMISED THE RIGHT ONE.** It read "the real render happens behind a grid already sitting
    where the ghost was, so the swap itself is never seen" — while the code removed the
    ghost, zeroed the transform, and only THEN ran the page turn. `renderHome` /
    `renderFolderView` / `renderWatchGrid` are all async, so for the frames until the render
    landed the grid sat at rest still holding the previous page. **The intent was documented;
    the sequence was inverted.**
  - **THE FIX IS TO RENDER WHILE THE GRID IS STILL OFF-SCREEN.** The settle leaves the grid
    translated a full page away with the ghost covering the viewport; the turn now runs
    there, and only when its promise resolves is the ghost removed and the transform
    cleared — one frame, nothing to see. Every `onSwipe` RETURNS its render so the swap
    waits on the new content rather than on a timer.
  - ⚠️ **MEASURED, NOT REASONED.** Sampling every 20ms did NOT reproduce it — the window is
    shorter than a sample. A `MutationObserver` on the grid's `style` fires as a MICROTASK,
    i.e. before paint, and caught it exactly: with the old order, **2 frames** about to paint
    at rest with the ghost gone and the old page still in the grid; with the fix, **0**. The
    first attempt to "verify the negative" was too coarse and would have passed a broken fix.
  - **THE FAST-FLIP FLUSH (v1.0.62) SURVIVES**: the pending turn is still run when a new
    gesture cancels the settle — it is now run *before* the reset rather than after, and the
    reset is skipped entirely if a newer gesture has taken the grid (`token !== seq`), while
    the old ghost is removed by reference either way.
  - 1 invariants guard extended (the v1.0.62 cleanup test now pins the ORDER and that all
    three callbacks return their render), proven red on a planted regression.

- v1.0.74 — **THE LOCK SCREEN SHOWED ⏸ OVER A TRACK THAT HAD FINISHED** (field report, with
  a screenshot reading 57:06 of 57:06 and a pause button).
  - **ROOT CAUSE: THE SESSION STATE WAS PUBLISHED ONLY WHEN THE NOTIFICATION'S OWN BUTTONS
    WERE PRESSED.** `armBackgroundPlayback` published `playing: true` at open, and the
    toggle/seek handlers republished on their own taps — so a pause from the SCREEN, a pause
    by a call, or a track simply ENDING changed nothing, and the widget kept advertising
    `STATE_PLAYING` for ever. The icon is drawn from that state, which is why it offered to
    pause a silent track.
  - **THE STATE NOW FOLLOWS THE PLAYER**: `playItem` gained `onPlayState`, fired from the
    file engine's own `play`/`pause`/`ended` listeners — the same three the audio scene
    already used (v1.0.70). Files only, which is exactly right: YouTube is excluded from
    background playback by design, so there is no second engine to teach.
  - ⚠️ **IT REPORTS WHAT HAPPENED, NOT WHAT WAS ASKED FOR.** The notification's ⏯ now just
    calls `pauseCurrent()`/`resumeCurrent()` and lets the player's event do the publishing:
    `resumeCurrent()` can be REFUSED by the browser (no user activation, a device still
    holding audio focus), and publishing "playing" straight after the call would leave the
    widget claiming a silent track is running — the same bug, one layer up. Guard-pinned by
    the ABSENCE of a publish in the toggle branch.
  - **EVERY PUBLISH GOES THROUGH ONE HELPER** (`republishBackgroundState`), count-pinned at
    two call sites — the arm and the helper. The artwork guard (v1.0.66) follows it there,
    which makes "the picture is re-sent on every publish" true by construction rather than
    per-caller.
  - **`ended` IS THE CASE IN THE REPORT**, and it now does both things: corrects the state
    AND reaches the disarm, so a finished track leaves no notification behind at all.
  - 1 invariants guard (10 assertions), proven red three ways. Browser-verified with a
    stubbed bridge on a real audio record: play, pause and ended each produced a republish,
    and `ended` was followed by the service stopping.

- v1.0.73 — **AN AUDIO FILE PLAYS IN THE ORDINARY PLAYER, NOT FULLSCREEN** (user request).
  - Fullscreen exists so a video fills the screen. An mp3 has no picture of its own — it
    plays behind the CSS music scene (v1.0.56) — so filling the screen with that scene hides
    the seek bar, ⭐ and the way back for no gain at all. ⛶ is still there for a child who
    wants it.
  - ⚠️ **ONLY A KNOWN `media: 'audio'` OPTS OUT, AND "UNKNOWN" IS TREATED AS VIDEO.** That
    field is null for a record nothing has enriched yet (a share, a links-file row, a peer on
    an older app) and is only CORRECTED at `loadedmetadata` from `videoWidth` — long after
    the tap. Reading null as audio would open real videos windowed; reading it as video keeps
    exactly today's behaviour, which is the safe direction for a guess. Pinned by the shape
    of the test, not just its presence.
  - **A VIDEO THAT TURNS OUT TO BE AUDIO KEEPS THE FULLSCREEN IT WAS GIVEN.** Dropping out of
    fullscreen a second later, when `loadedmetadata` corrects the field, is a jump the child
    did not ask for — and the scene it would reveal is the same one either way.
  - **THE v1.0.2 RULE IS UNTOUCHED**: the call stays SYNCHRONOUS and unawaited inside the tap
    gesture (an await first voids the user activation). A conditional costs nothing, and the
    v1.0.40 guard that pins the no-await prelude was extended to pin the condition too.
  - 1 unit test + the v1.0.40 guard extended, every guard proven red on a planted regression
    (3). Browser-verified on the real library: tapping a song made **zero** fullscreen
    requests and showed the music scene windowed, while the YouTube video still requested it.

- v1.0.72 — **A CALL RESUMES ONLY WHAT A CALL STOPPED** (field report: "עצרתי את השמע
  ועברתי להתעסק עם משהו אחר, וכשסיימתי שיחה השיר חזר להתנגן").
  - **THE RULE WAS ALWAYS WRITTEN DOWN AND ENFORCED IN ONLY ONE OF THE TWO DOORS.** v1.0.57's
    own entry says the watcher "arms only if the video was actually PLAYING (otherwise a
    video the child had paused before the call resumes after it)" — and the LIFECYCLE door
    does exactly that (`onAppPause` reads the playhead before pausing). But the **POLL** —
    which exists precisely because a heads-up call fires no lifecycle event at all — saw only
    `!st.playing` and could not tell a call's pause from a deliberate one. So the guarded
    door was the one calls rarely use, and the unguarded one was the common path.
  - **THE DISTINCTION CANNOT BE INFERRED, SO IT IS RECORDED.** A video paused by a call and
    one paused by a child are identical from outside. `player.markUserToggle` marks the
    pause at the surfaces a person actually presses — the centre tap, the TV remote's OK and
    the notification's ⏯ — and `playbackState()` carries it to the watcher.
  - ⚠️ **AN APP-INITIATED PAUSE MUST NOT MARK**, and a guard pins that by ABSENCE: screen-off,
    a scheduled break and the call's own pause are exactly the ones a call may legitimately
    resume from. Marking them would silently delete the whole feature — proven by planting it.
  - **CLEARED WHEREVER THE VIDEO PLAYS AGAIN** (`resumeCurrent`, and every new `playItem`), or
    a stale mark would block the NEXT real call — the mirror-image bug, also plant-proven.
  - The rule lives in `planCallResume`, not in its callers: two callers with one rule between
    them is how this bug happened the first time.
  - 1 unit test (the reported scenario, plus the whole matrix) + 1 invariants guard, every
    guard proven red on a planted regression (5, covering BOTH directions). Browser-verified
    on the live player: a centre-tap pause sets the mark, playing again clears it.

- v1.0.71 — **A CENTRE TAP SAYS WHAT IT DID** (user request: the same YouTube feedback the
  ±10 seek already gave). The ±10 badge has existed since v1.0.9, so the gesture a child uses
  MOST — pause and resume — was the one with no confirmation at all.
  - **ONE ELEMENT AND ONE TIMER FOR BOTH KINDS** (`#seek-feedback`, `flash(txt, kind)`): a
    seek landing on top of a pause would otherwise leave two badges fighting over the middle
    of the video. Count-pinned.
  - **THEY ARE TOLD APART BY SHAPE, NOT BY TEXT.** The seek is a pill saying a number; the
    toggle is a ROUND glyph. The child this is for cannot read the number, so the difference
    has to be something they can see at a glance.
  - ⚠️ **THE STATE IS READ BEFORE THE TOGGLE.** `togglePlay()` starts an ASYNCHRONOUS play on
    both engines, so asking afterwards can still answer "paused" — the badge would contradict
    the thing that just happened. What the child DID is what gets shown, which is also what
    YouTube shows. Guard-pinned and proven red on exactly that inversion.
  - **BOTH SURFACES WITH NO VISIBLE CONTROL USE IT**: the centre tap and the TV remote's OK.
    The HUD's own play/pause button deliberately does NOT — that button is already the
    indicator, and flashing a badge over it would say the same thing twice.
  - ⚠️ **TWO GUARDS IN THIS ONE TEST USED A CHARACTER WINDOW AND BOTH WERE WRONG.** One
    missed a declaration sitting 10 characters past a 200-char guess (a guard failing on
    correct code); the other matched a `border-radius: 50%` belonging to a LATER rule and
    stayed green with the badge planted square. Both are anchored to the CSS rule's own
    braces now. A window into a stylesheet is a guess about formatting.
  - 1 invariants guard (9 assertions), proven red three ways. Browser-verified on the live
    player at a real 820px viewport: ⏸ on pause, ▶ on resume, the video really stopping and
    starting, and a double-tap right still showing the PILL "10 ⏩" while moving exactly 10s.

- v1.0.70 — **THREE FIELD REPORTS, AND THE FIRST WAS A FEATURE THAT COULD NEVER BE TURNED
  ON.** All three are the same shape: correct-looking code on a surface no browser renders.
  - ⚠️ **THE SITE LOCK WAS UNREACHABLE.** v1.0.67 emitted `webLockRequest` from exactly two
    places, and BOTH sat inside `if (childLocked)` — so a lock could only be released, never
    ENGAGED. Reported as "אני לא רואה שיש נעילה לאתר אינטרנט ספציפי", and that is precisely
    what it was: nothing to see. The browser verification covered the SITES lock end to end
    and never touched the SITE lock, because the viewer is a native overlay — **a
    device-only surface hid a dead feature, not merely an unverified one.** The viewer's bar
    now carries a dedicated 🔓/🔒 button, and the ⏎ close button is hidden while locked.
  - ⚠️ **THE LOCK SCREEN DRAWS THE SESSION'S ACTIONS, NEVER THE NOTIFICATION'S.** v1.0.69
    gave the notification its ring-with-10 icons and the lock screen kept showing the
    system's ⏮/⏭ triangles, because `ACTION_SKIP_TO_NEXT/PREVIOUS` were advertised in the
    `PlaybackState` and **a standard action can only ever wear a standard icon**. They are
    gone from the advertised set, and ⏪10/⏩10 are published as **custom actions**, which is
    the one mechanism that carries an app's own drawable onto the lock screen and a car
    display. The callbacks stay: a steering wheel's physical ⏮/⏭ keys arrive whether or not
    the action is advertised — advertising decides what is DRAWN.
  - **THE AUDIO SCENE HOLDS STILL WHEN THE SOUND DOES** (user request). A picture that keeps
    bobbing over a paused track is the only moving thing on the screen, and movement reads
    as "still playing". `animation-play-state: paused` FREEZES mid-cycle rather than
    resetting — `animation: none` would snap every element back to its start, a visible jump
    on every pause. Driven by the media element's OWN play/pause/ended events, so it follows
    every source at once: the shield, the HUD, the notification's ⏯, a call, screen-off. The
    class is cleared on teardown for the same reason `is-audio` is — the wrap is shared, and
    a stale one would freeze the NEXT track's scene.
  - 1 invariants guard (11 assertions) + the v1.0.65 action guard reshaped, every guard
    proven red on a planted regression (4 — one of which reproduces the original dead
    feature exactly). Browser-verified for the half a browser can see: the scene runs, then
    freezes with the animation still applied rather than reset.

- v1.0.69 — **THE SEEK BUTTONS WEAR A RING WITH "10" IN IT** (user request, with a
  screenshot of Spotify's ⟲15 sitting directly beside our plain rewind triangle).
  - ⚠️ **A `VectorDrawable` HAS NO `<text>` ELEMENT**, so the digits cannot be written — the
    "1" and the "0" are hand-built PATHS. Verified by rasterising the artwork at **24px and
    magnifying it ten times**, because a path that parses is not a path that reads (the
    `ic_notification` lesson, v1.0.66, one icon over).
  - Flat white on transparent: a notification action icon is drawn from its ALPHA channel and
    tinted, so any colour is discarded. Guard-pinned, along with the four shapes the artwork
    needs (ring, arrowhead, and both digits) and a ban on the system triangles returning.
  - **NO RASTER FALLBACKS HERE, AND THAT IS NOT AN OVERSIGHT.** `ic_notification.xml` gets
    PNGs because it uses `android:fillType`, an API-24 attribute, which makes AAPT emit them
    and move the vector to `drawable-anydpi-v24`. Nothing in these two needs it: VectorDrawable,
    arc path commands and `strokeLineCap` are all API 21+ and minSdk is 22. Said out loud in
    the drawables themselves so the difference is not read as a mistake.
  - ⚠️ **AND IT REMOVED A LATENT CRASH ON THE APP'S OWN MINIMUM.** `iconOf()` built an
    `Icon`, whose `Notification.Action.Builder` overload is **API 23+**, while the app
    declares minSdk 22 — and `buildNotification` runs OUTSIDE the try that guards
    `startForeground`, so on a 5.1 device that was a `NoSuchMethodError`, not a missing
    icon. The int-based builder works on every version and is what both the seek icons and
    the play/pause glyph use now.
  - ⚠️ **A GUARD FIRED ON ITS OWN COMMENT FOR THE THIRD TIME THIS SESSION**: the drawable's
    comment explains that there is no `<text>` element, and the guard banning `<text>`
    matched that sentence. It reads the file comment-stripped now.
  - 1 invariants guard extended (8 assertions), proven red three ways. APK builds and both
    drawables are confirmed PACKAGED.

> ⚠️ **VERSION NOTE (2026-08-31): 1.0.67 WAS NEVER CUT** — the third deliberate skip, after
> 1.0.61 and 1.0.65. The website locks (labelled `v1.0.67`) and the notification seek
> (`v1.0.68`) were merged back to back, so ONE release carries both: 1.0.66 → **1.0.68**.
> The standing rule: cut the HIGHEST label in the tree, so no comment in the source ever
> names a version that has not shipped.

- v1.0.68 — **THE NOTIFICATION SEEKS TEN SECONDS INSTEAD OF SKIPPING TRACKS** (user
  request, from a screenshot of Spotify's own ⟲15/⟳15 sitting directly above ours).
  - **WHY IT IS THE RIGHT TRADE FOR THIS LIBRARY**: the content is mostly long recordings —
    45-minute discs, not three-minute songs — and moving INSIDE the track is what a parent
    reaches for. The cost is real and worth stating: **there is no longer any way to change
    track from the notification**; that needs the app.
  - **THE STEP IS `SEEK_STEP` (10s), THE SAME ONE A DOUBLE-TAP ON THE VIDEO GIVES**, so the
    notification and the screen can never disagree about what a skip means.
  - ⚠️ **THIS IS A THIRD SEEK SURFACE, AND THE CLAMP IS NOT OPTIONAL.** `player.seekRelative`
    goes through `tvKeyIntent`, which clamps: an unclamped forward seek runs past the end,
    the engine fires ENDED → `finish()` → `onExit`, and the child is EJECTED from the video —
    the v1.0.22 bug this app has already paid for once, on the TV remote.
  - ⚠️ **AND THE FIRST GUARD FOR IT WAS VACUOUS.** The unit test covers `tvKeyIntent`, which
    proves the DECISION clamps and says nothing about whether the caller uses it: planting a
    hand-rolled `c.getTime() + 10` inside `seekRelative` left the whole suite GREEN. The
    guard now pins the WIRING — where the bug actually lives — and is proven red on exactly
    that plant.
  - **A CAR'S OWN ⏮/⏭ MAP TO THE SAME TEN SECONDS** rather than sitting dead: a head unit
    renders what the `PlaybackState` advertises, and the alternative is two buttons that do
    nothing. `ACTION_REWIND`/`ACTION_FAST_FORWARD` are advertised alongside them.
  - **THE SEEK REPUBLISHES THE STATE**, or the car's progress bar keeps extrapolating from
    the position before the jump (the v1.0.65 rule: the position is published, never ticked).
  - **THE SKIP MACHINERY IS REMOVED, NOT LEFT DANGLING**: `bgTrack`, `buildBackgroundTrack`,
    `playerlogic.backgroundSkipTarget` and `BG_TRACK_MAX` each had exactly one consumer, and
    a constant with no consumer is a lie (the v1.0.37 rule). Two tests that pinned the old
    buttons were updated deliberately rather than deleted.
  - 1 unit test + 1 new invariants guard (plus the v1.0.63 button pin reshaped), proven red
    on a planted regression (3 — one of which is what exposed the vacuous guard). APK builds.

- v1.0.67 — **THE LOCK REACHES THE WEBSITES TOO: ONTO THE LIST, AND INTO ONE SITE** (user
  request: "לנעול את הילד בתוך האתר, הילד יוכל לגלוש כרגיל אך לא לצאת ממנו").
  - **TWO NEW MODES, ONE MECHANISM.** `CONTAIN_MODES` grows to `['app','folder','sites','site']`.
    `'sites'` is the exact sibling of `'folder'` one surface over — the child is held on the
    websites screen and may open any approved site and come back (the user's decision), but
    not return to the videos and not leave the app. `'site'` holds them INSIDE one site.
  - **A `'site'` LOCK WITHOUT A URL IS OFF**, exactly as `'folder'` is without a folderId: an
    active-but-targetless lock holds a child somewhere undefined. https only — the weblock rule.
  - **"BROWSE NORMALLY BUT NOT LEAVE" IS TWO NARROWINGS, and neither weakens the safety
    boundary.** `weblock.rulesForLockedSite` keeps the locked page's own rule plus any rule
    for the SAME host (so a site whose sections are separate rules still works end to end)
    and drops the rest — an approved link to ANOTHER site can no longer carry the child out
    (the user's decision 2026-08-31). It can only ever REMOVE reach, so `matchRule` keeps one
    implementation. The second narrowing is native: the viewer will not close for the child.
  - ⚠️ **THE VIEWER'S CLOSE SPLITS IN TWO, AND THAT SPLIT IS THE FEATURE.** `closeOverlay()`
    is the CHILD asking — refused under a lock, and it asks JS for the parent code instead;
    `forceClose()` is the APP demanding, and it always works. v1.0.45's own comment calls the
    screen-time close "the one wiring step that decides whether the browser respects screen
    time at all", so a site lock holds the child in and never the app. Guard-pinned both ways.
  - **HARDWARE BACK STOPS FALLING THROUGH.** Inside the viewer back means: leave fullscreen →
    walk the site's history → close. Under a lock that last step is swallowed. And the bar's
    button becomes **🔒 הורים**: leaving a "חזרה" label on a control that refuses to go back
    is how a child learns the app is broken.
  - **THE CODE SCREEN CANNOT BE SHOWN UNDER THE VIEWER** — it is a native overlay laid over
    the whole app — so the padlock closes the viewer first, and **backing out REOPENS the
    site**. Without that, tapping the padlock and changing your mind would itself be the way
    out. The PIN is never verified in Java (guard-banned): one implementation, in JS.
  - **BOTH LOCKS SURVIVE A RESTART**, because force-closing the app is the first thing a child
    tries. A `'site'` lock REOPENS the site (the user's decision) — landing on the list would
    let the child simply not tap it and sit outside the lock.
  - ⚠️ **AND IT FAILS OPEN, IN THIS ORDER.** If the parent deleted the site, or the viewer is
    unavailable at all, the lock RELEASES itself and says so. Measured in the browser: with
    the availability check written first, an orphaned lock never reached the release and the
    child sat on a locked screen with no 🏠 holding a lock on a site that could never open.
    Containment errs strict everywhere else; a lock nobody can identify errs open (v1.0.56).
  - ⚠️ **`renderSitesView` IS SYNCHRONOUS, AND `await f().catch()` ON IT THROWS.** The
    exception escaped `activateProfile`, the boot's own catch fired, and a locked child's
    relaunch landed on the PROFILE PICKER — outside the lock the persistence exists to
    enforce. 732 green tests, a built APK and `node --check` all passed on it; only running
    the real boot with a lock engaged showed it.
  - ⚠️ **A GUARD OF MINE TRIPPED ON CORRECT CODE**: `/\bpin\b|PIN/i` bans the parent code from
    Java, but the second alternative has no word boundary and fired on `lastActivityPing`. A
    guard that trips on what it is meant to permit trains you to delete it; bounded now, and
    re-proven against a real `pin` field planted in Java.
  - 3 unit tests + 2 invariants guards, every guard proven red on a planted regression (5).
    Java compiles. Browser-verified end to end through the real code gate: the sites lock
    engaging, its 🏠 refusing even when clicked, hardware back swallowed, exit and chip gone
    while the site tile stayed tappable, a relaunch landing inside the lock fully painted, the
    release restoring every door, and an orphaned site lock releasing itself with an honest
    message. **The site viewer itself is a DEVICE checklist item** — the native overlay does
    not exist in a browser.

> ⚠️ **VERSION NOTE (2026-08-31): 1.0.65 WAS NEVER CUT** — the same deliberate skip as
> 1.0.61. The MediaSession (labelled `v1.0.65`) and the notification artwork (`v1.0.66`)
> were merged back to back, so ONE release carries both: 1.0.64 → **1.0.66**. The rule this
> repo now follows is to cut the HIGHEST label in the tree, so no comment in the source ever
> names a version that has not shipped — the direction that cannot mislead.

- v1.0.66 — **THE NOTIFICATION SHOWS THE SONG'S PICTURE AND THE APP'S OWN MARK** (user
  request, with a screenshot of the row sitting anonymously under Spotify's).
  - **TWO DIFFERENT ICONS, and only one of them existed.** The **small icon** is the
    status-bar glyph — v1.0.63 used the generic `android.R.drawable.ic_media_play`, which is
    why the row was unidentifiable. The **large icon** is the big square picture Spotify
    shows, and it was **never set at all**.
  - ⚠️ **THE SMALL ICON MUST BE A FLAT WHITE SILHOUETTE, NEVER `@mipmap/ic_launcher`.**
    Android draws it from the ALPHA channel only and tints it, so the coloured launcher icon
    arrives as a featureless blob. A dedicated vector (`ic_notification.xml`) draws a screen
    with a play triangle — verified by extracting the COMPILED png from the APK and looking
    at it at 96/48/24px, because a vector that parses is not a vector that reads.
  - ⚠️ **AN AUDIO FILE NEVER HAS A PICTURE OF ITS OWN, WHICH IS THE WHOLE PROBLEM HERE.**
    `captureFrame` returns null for a track with no video (v1.0.56) — and background
    playback is *for* mp3s. Measured on the real library: **0 of the audio records carry a
    thumbId**. So the FOLDER's picture is the fallback that actually shows: the parent chose
    it, and it is what the child saw on the tile they tapped. Then the app icon.
  - ⚠️ **AND ON A DRIVE-IMPORTED COLLECTION THERE IS USUALLY NO FOLDER PICTURE EITHER** —
    measured: 0 of 34 imported folders had one (an import gives them 📂, not art). So for a
    typical music library the app icon is what appears, until the parent sets a picture with
    the v1.0.58 🖼️ editor. Said plainly rather than promising artwork that will not come.
  - **THE PICTURE CROSSES THE BRIDGE AS BASE64** because it lives in IndexedDB inside the
    WebView, which the service cannot open — the same wall that makes full Android Auto a
    second playback engine (v1.0.65). Byte-identical round trip verified in the browser.
    Capped (`BG_ART_MAX_BYTES`), decoded with `inSampleSize`, cached against its own string
    so a play/pause tap does not re-decode, and TOTAL — a bad image is "no artwork", never a
    crashed playback service.
  - **RE-SENT ON EVERY PUBLISH**: the service rebuilds the whole notification, so omitting
    the artwork on a play/pause tap would blank the picture. Guard-pinned.
  - Album art is set in TWO places for the same reason the actions are: `setLargeIcon` feeds
    the notification, `METADATA_KEY_ALBUM_ART` feeds the lock-screen widget and the car.
  - 1 invariants guard (12 assertions), proven red five ways. APK builds, and the drawable
    is confirmed PACKAGED (a vector in the wrong folder fails silently, not loudly).

- v1.0.65 — **A REAL `MediaSession`, SO A CAR CAN CONTROL THE MUSIC** (user request: "האם
  תוכל לספק תמיכה ב-android auto… לבחור שיר מהצג של הרכב?").
  - ⚠️ **VIDEO ON A CAR SCREEN IS IMPOSSIBLE, and not for want of effort.** Android Auto
    permits third-party apps in fixed categories only (media=audio, navigation, messaging);
    there is no video surface at all. Video exists on Android Automotive OS — an OS built
    INTO the car, not a phone projection — and is blocked there while driving. Recorded so
    nobody re-opens this as a feature request.
  - ⚠️ **"MIRROR THE APP LIKE SPOTIFY" IS A MISREADING OF WHAT SPOTIFY DOES.** Auto renders
    ITS OWN UI from a content tree the app serves through a `MediaBrowserService` /
    `MediaLibraryService`. Nothing is mirrored, and there is no cheaper path: a UI the app
    designs would never pass Auto's distraction rules. Browsing the library from the car
    therefore means ExoPlayer + a library service + exporting the library where native code
    can read it — the whole library lives in **IndexedDB inside the WebView**, which a
    service running with no Activity cannot open. That is a SECOND playback engine, and the
    user declined it (2026-08-31).
  - **WHAT WAS BUILT INSTEAD**, and it is the prerequisite either way: the framework
    `android.media.session.MediaSession` (API 21+, **no new dependency** — androidx.media
    would have pulled in a library for something the platform already has). It gives the
    car's steering-wheel and head-unit buttons over Bluetooth, the standard lock-screen
    media widget instead of a custom notification, and the track name + a progress bar on
    the car display.
  - **THE ACTIONS A CAR RENDERS COME FROM THE `PlaybackState`, NOT from the notification's
    own action list** — two separate surfaces that must advertise the same three controls or
    a button exists on one and is dead on the other. Guard-pinned, both halves.
  - **THE POSITION IS PUBLISHED, NEVER TICKED.** The system extrapolates from the position
    and the playback SPEED, so a car's progress bar advances with no timer of ours — on a
    child's tablet a per-second bridge call is a wake-up paid for nothing.
  - **THE SESSION IS RELEASED IN `onDestroy`**: one that outlives its service keeps taking
    the car's media buttons for a video that is not playing — the "a control for a dead
    video" rule this feature follows everywhere else.
  - The subtitle is the FOLDER'S name, from `folders` — the same list the home renders — so
    the notification, the lock screen and the car can never disagree about where a song is
    from.
  - 1 invariants guard (9 assertions), proven red four ways (an inactive session, a
    notification not backed by it, a dead skip callback, and a session outliving the
    service). Java proven to COMPILE. **The car itself is a device checklist item.**

- v1.0.64 — **THE PLAYBACK NOTIFICATION NEVER APPEARED, AND THE REASON IS A ONE-LINE
  MISUNDERSTANDING** (field report on the v1.0.63 release: "שמעתי שיר ולחצתי על כפתור
  הבית, השיר המשיך להתנגן — יופי. אבל לא הופיע לי כפתור").
  - **ROOT CAUSE: `POST_NOTIFICATIONS` IS A RUNTIME PERMISSION ON ANDROID 13+, AND A
    MANIFEST ENTRY ONLY MAKES IT REQUESTABLE.** It is DENIED by default. v1.0.63 declared it
    and nothing ever called for it, so on every modern device the foreground service started
    (the audio kept playing, which is why the feature looked half-alive) and the notification
    was silently suppressed.
  - ⚠️ **THE DOCS DESCRIBED THE BUG AS A FEATURE.** v1.0.63's own entry says "if
    POST_NOTIFICATIONS is denied the service still runs and the parent simply loses the
    visible control" — written as a graceful degradation, and it was in fact the ONLY
    behaviour, because the code to ask was never written. A documented failure mode is not
    evidence that the success path exists.
  - **ASKED WHEN THE PARENT TURNS THE SETTING ON**, which is the one moment it has context:
    they have just said they want playback to continue with the screen off, and the
    notification is how they control it. Not at launch (a prompt with no context on a child's
    tablet) and not when the screen goes off (a dialog nobody is there to see).
  - **A DENIED ANSWER IS SAID**, and it needed a new `.form-msg.warn` style: the file had
    only `.ok` (green) and `.err` (red), so the message would have rendered colourless — i.e.
    read as "nothing happened", which is exactly the silence this fix is about.
  - **GUARD**: any runtime-gated permission the manifest declares must have a
    `requestPermissionForAlias` + `@PermissionCallback` in BOTH java copies, and the feature's
    own toggle must ask. Proven red three ways (no request, no ask, no colour).

- v1.0.63 — **THE MUSIC CAN KEEP PLAYING WITH THE SCREEN OFF** (user request), **opt-in,
  per profile, OFF unless a parent turns it on.**
  - ⚠️ **THIS TAKES THE APP FROM 2 PERMISSIONS AND 0 SERVICES TO 5 AND 1.** All three new
    permissions (`FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MEDIA_PLAYBACK`,
    `POST_NOTIFICATIONS`) belong to this one feature, and the manifest comment that promised
    "exactly two" is rewritten rather than quietly deleted. A family that never opens the
    setting gains no service and no notification.
  - ⚠️ **ANDROID CANNOT TELL THE POWER BUTTON FROM `HOME`.** `appStateChange` carries no
    reason, so the setting really means "keep playing when the app goes to the background",
    and a child who taps HOME keeps hearing it. That cannot be fixed — only said, which the
    setting's own hint does.
  - **YOUTUBE IS EXCLUDED BY DESIGN** (the user's decision): the IFrame player is a WebView
    Android may throttle or evict the moment the app is not foreground, so "background
    YouTube" would be a promise the app cannot keep. Own audio/video files only.
  - ⚠️ **THE SERVICE IS STARTED IN `openWatch`, WHILE THE APP IS PROVABLY FOREGROUND.**
    Since API 31 a backgrounded app may not start a foreground service at all, so arming
    when the screen goes off is too late on every modern device — the feature would look
    implemented and never work. That is also why the notification appears during ordinary
    viewing: it IS the control, and every media app behaves this way.
  - **THE DECISION IS MADE FROM CACHED STATE** (`bgPlayEnabled`, refreshed in
    `loadGiftStates` beside `resumeEnabled`). `onAppPause` reads the live playhead and must
    stay a synchronous arrow (invariant-pinned); by the time an awaited settings read
    returned, the video would already be paused.
  - ⚠️ **THE CALL WATCHER STAYS ARMED EVEN WHEN THE VIDEO KEEPS PLAYING.** A call takes
    audio focus and the WebView pauses its own media regardless of our service, so an early
    `return` for the background case would leave a background-playing video stopped for good
    once the call ended. Guard-pinned by the ABSENCE of that return.
  - **⏮/⏯/⏭ ON THE NOTIFICATION** (the user's decision 2026-08-31). The skip list is the
    ORDER THE CHILD IS LOOKING AT — built once from `pageAnyFolder`, THE pagination entry
    point (the v1.0.58 precedent) — so the notification can never disagree with the grid
    under the player. `nextAfter` was NOT mirrored: it walks forward from a cursor and has
    no reverse, and writing one would be a second answer to "what is in this folder, in what
    order" (the v1.0.21 bug). No wrap-around: a chain that looped would play all night.
  - **A WRAPPED GIFT IS SKIPPED, NEVER OPENED** (`backgroundSkipTarget`): its whole ritual is
    that the FIRST TAP unwraps it and deliberately does not play (v1.0.25), so starting it
    from a notification would consume the video while leaving the tile wrapped forever.
  - ⚠️ **THE NOTIFICATION HAS NO CONTENT INTENT, DELIBERATELY.** Tapping it must not open
    the app: under a containment lock that would be a way out of a locked folder, and on a
    kiosk tablet a way back into a session the parent ended. Three transport buttons and
    nothing else; guard-pinned against `setContentIntent`.
  - **TORN DOWN AT EVERY DOOR** (each guard-pinned): leaving the watch view, a profile switch
    (`bgPlay` is a per-profile answer and a sibling's song must not follow the next child),
    and a **scheduled break — which also PAUSES**: screen time that leaves a song playing is
    not a break, and the notification would hand the child a ⏭ button for its whole duration.
    The teardown sits AFTER `showLockedScreen`'s parent-screen guard, for the same reason
    that guard exists.
  - **THE IDLE "עדיין צופים?" TIMER IS SUSPENDED** while playing hidden (the user's
    decision): it exists for a child asleep IN FRONT OF a screen, and there is no screen to
    show the prompt on. The counter is held at NOW rather than paused, so the full window
    restarts when the app returns.
  - The channel is `IMPORTANCE_LOW` with no sound and no vibration — a media notification
    that chimed on every song change is a tablet that wakes a sleeping child. `START_NOT_STICKY`:
    a service the SYSTEM restarted would show a control for a video that is not playing,
    with a JS side that no longer exists.
  - If **POST_NOTIFICATIONS is denied** on Android 13+ the service still runs and the parent
    simply loses the visible control — said out loud rather than degrading in silence.
  - ⚠️ **PROCESS, PAID A THIRD TIME**: a `git checkout www/js/app.js` during a plant cycle
    destroyed the whole settings toggle AND the `onAppPause` branch, because at that moment
    they were still UNCOMMITTED. Commit BEFORE planting. It was caught only because a new
    guard asserted the handler consults the decision — by a test written for the feature,
    not by re-reading the diff.
  - ⚠️ Two existing guards over `onAppPause` extracted its body with a non-greedy
    `([\s\S]*?)\}\);`, which ends at the FIRST `});` — so the moment the handler called
    anything with an object literal, the body was truncated and both guards claimed it had
    "stopped pausing the player". A guard that breaks on correct code trains you to edit the
    test until it passes. Extraction is brace-balanced now (`appPauseBody`).
  - 4 unit tests + 2 invariants guards, every guard proven red on a planted regression (7),
    and the debug APK BUILDS — the text-parity tests cannot see a Java syntax error.
    Browser-verified with a stubbed bridge: the setting persisting and naming the child,
    both messages, the service arming on a real audio file with its real title, a YouTube
    video never arming, and the service stopping when the watch view is left.
    **Real background playback, the notification, its three buttons and the permission
    prompt are DEVICE checklist items** — no browser can prove them.

> ⚠️ **VERSION NOTE (2026-08-30): 1.0.61 WAS NEVER CUT.** The three v1.0.61 trains (the
> channel-sync dialog, re-adding removed content, nested Drive folders) and the v1.0.62
> swipe feedback were merged together, so ONE release carries all four: 1.0.60 → **1.0.62**.
> The number was skipped deliberately rather than repeating the v1.0.57 mistake in reverse —
> this way no label in the code names a version that has not shipped, which is the direction
> that cannot mislead. A skipped number costs nothing: `update.parseVersion` compares three
> components, so 1.0.60 → 1.0.62 is an ordinary upgrade, and the what's-new screen simply
> has no 1.0.61 to show.

- v1.0.62 — **THE PAGE FOLLOWS THE FINGER, AND THE NEXT PAGE COMES IN WITH IT** (user
  request: "משוב, על ידי הזזת הדף ביחס להזזת האצבע, למשתמש לדעת שהוא מזיז את הדף לדף הבא").
  v1.0.57 turned pages on RELEASE with nothing visible until it happened — the child had to
  learn that the gesture existed. Now the grid tracks the finger 1:1 and the neighbouring
  page slides in beside it.
  - **FOUR USER DECISIONS** (2026-08-30): a real **carousel** (the neighbour is visible, not
    just the current page moving); a **rubber band** at the first/last page; the turn decided
    by **relative distance** (⅓ of the width) rather than the old fixed 56px; and **only the
    tile grid moves** — the folder name, 🏠, 🔍 and the pager stay put.
  - **THREE PURE DECISIONS** (`plan.swipeDragArm` / `swipeDragOffset` / `swipeDragCommit`,
    node-tested; a second copy of any is invariant-banned alongside `swipePageAction`).
    ⚠️ **ARMING HAPPENS DURING THE MOVE, WHICH IS WHAT THIS FEATURE COSTS.** v1.0.57 could
    decide "swipe or scroll?" at leisure on release; here a wrong answer is VISIBLE while it
    happens, so `SWIPE_ARM_PX` (18) must clear `TAP_SLOP_PX` (14) — a tap that nudges the
    whole screen reads as a bug — and the `SWIPE_RATIO` test runs at the same instant, or the
    grid jitters sideways during every vertical scroll (the v1.0.52 collision, made visible).
  - **THE COMMIT IS RELATIVE BECAUSE THE FEEDBACK IS**: past a third of the width the next
    page is already more than half revealed, so releasing there must complete the turn —
    "what you see is what happens" is the only rule that cannot surprise. `SWIPE_MIN_PX`
    survives as the floor for the FALLBACK path, which is why both constants still exist.
  - **THE LIVE TRACK IS AN ADDITION, NEVER A REPLACEMENT**, and that is a safety property:
    `renderPage` is async (it reads the database with the finger already moving), a viewport
    can be missing, and a ghost may never arrive — every one of those falls through to the
    v1.0.57 flick, which is also what a mouse and a TV remote still use. Guard-pinned.
  - ⚠️ **`overflow: hidden` IS APPLIED ONLY WHILE `.swiping`.** Permanent `overflow-x: hidden`
    turns the OTHER axis into `auto` per spec, making the viewport a scroll container and
    taking vertical scrolling away from the document — the exact class of bug v1.0.50/51/52
    chased around this app three times. During a gesture there is nothing to scroll inside it
    (the grid is its only in-flow child and exactly fills it), so the clip is safe there.
  - **THREE WAYS TO LEAVE A CHILD'S GRID STUCK TRANSLATED, all closed and each guard-pinned**:
    `pointercancel` SPRINGS BACK rather than only dropping the start (the OS steals drags —
    the v1.0.22 seek-bar invariant); a grid rebuilt UNDER the finger by a sync or a Drive pull
    fires `kp:gridrender` and drops the drag; and a **FAST FLIP MUST NOT LOSE A PAGE** —
    a child swiping again inside the 220ms settle cancels it, so `clearDrag` FLUSHES the
    committed turn it was carrying. Without that flush the faster they swipe the more pages
    silently vanish.
  - The `kp:gridrender` event is dispatched on the **GRID**, never its viewport: events bubble
    UP, and on the watch screen the swipe host IS the grid, so a viewport-level event would
    never reach the listener. Guard-pinned by that reasoning.
  - The ghost render is **`silent`**: it must not move the pager, or the page would read as
    already turned before the child committed to anything.
  - ⚠️ **TOOLING, AGAIN** (the v1.0.57 lesson, paid twice): in a HIDDEN Browser pane
    `setTimeout` is throttled ~6× and CSS transitions may not run at all, so a settle that
    takes 220ms can measure as seconds. The first reading of "the release did not commit" was
    a sample taken too early, not a bug — poll for the change instead of sleeping once.
  - 4 unit tests + 2 invariants guards, every guard proven red on a planted regression (7).
    Browser-verified on all three grids at a real 820px viewport: the transform tracking the
    finger 1:1 from 20px to 300px, the ghost carrying the NEXT page's real tiles, a release
    past ⅓ committing and below it springing back, the rubber band capped at exactly 12% of
    the width with no ghost rendered, a 45px sideways drift during a vertical scroll never
    arming, a tap moving nothing, a fast double-flip landing BOTH turns (3/3 → 1/3), the
    post-swipe click swallowed while a later tap still worked, a mid-gesture re-render
    leaving nothing stuck, and the player's shield and wrap untouched throughout.

- v1.0.61 — **A DRIVE TREE NESTS, EXACTLY AS IT DOES IN DRIVE** (user request, with a
  screenshot of 32 disc folders spread over 8 pages of the child's home).
  - ⚠️ **THIS REVERSES A v1.0.58 DECISION, DELIBERATELY.** That release flattened the tree
    into sibling `cf:` rows and said so in five places (plan.js, config.js, this file twice)
    — because the app had no folder-inside-a-folder screen and gaining one was out of scope.
    The user's decision on 2026-08-30 is the opposite, so every one of those statements and
    both machine guards were rewritten, not deleted quietly. **The cost lands on the child**:
    a disc used to be one tap from the home and is now two. The win is a home of ONE tile.
  - **`parentFolderId` ON THE `customFolders` ROW IS THE WHOLE DATA MODEL** — a `cf:` id, or
    null for a root. **No `DB_VERSION` bump** (the store is schemaless per row and a row
    without the field reads as a root), and it travels for free: custom folders are
    serialized wholesale and merged LWW by `updatedAt`. ⚠️ **v1.0.94: THAT SENTENCE WAS
    FALSE until v1.0.94** — `drive.serializeDb` never carried `customFolders`, so no folder
    row ever reached Drive (see the v1.0.94 entry). **The walk has always returned
    `parentId`; nothing ever persisted it**, which is the entire reason the tree arrived flat.
  - **A FOLDER THAT HOLDS ONLY FOLDERS NOW GETS A ROW.** v1.0.58 dropped it ("a folder of
    folders is not a folder here") and was right to: flattened, such a row could never be
    opened. Nested, it is exactly the row the parent taps. It survives if it holds media OR
    any descendant does, and hidden-at-zero (v1.0.21) counts CHILDREN as well as videos —
    otherwise the collection the user wants on the home is the one thing hidden.
  - **`pageAnyFolder` AND `nextAfter` DID NOT CHANGE, AND A GUARD PINS THAT.** The child
    tiles are concatenated onto the page in `renderGridPage` through pure
    `folderPageSlots`/`folderPageTotal` — folders first, **ONE pager** (32 discs need paging
    themselves, and a 5-year-old cannot be asked to tell two pagers apart). A page filled
    entirely by folder tiles asks `pageFolder` for `limit: 0` and MUST still call it —
    `res.total` sizes the pager, and the v1.0.58 zero-limit fix is what makes that safe.
  - **THE STACK ENTRY IS THE AUTHORITY, NOT THE MODULE GLOBAL.** `folder` now sits on the
    stack more than once, so `onEnter` reads `entry.params.folderId` and the page rides
    `entry.params.page` — without it a back-pop repaints the disc the child just left. And
    **the header moved out of `openFolder` into the render** (`paintFolderHeader`): a
    back-pop never runs `openFolder`, so the collection's discs appeared under the DISC's
    name. Both found in the browser; the grid was right and the header lied.
  - **THE FOLDER LOCK IS AN ANCESTRY TEST** (`folderAncestry` / `folderWithinLock`, pure,
    cycle-guarded because `parentFolderId` is merged LWW per row and two devices can
    briefly produce a chain that points at itself — a lock that hangs is a child stuck).
    Equality would lock a child into a collection's front door and refuse every disc inside
    it. **`containmentChrome.hideHome` became conditional** for the same reason: 🏠 is
    hidden only AT the lock's own folder, and inside a subfolder it reappears as the way
    back up — its handler already pops to the parent, so showing it is the entire fix.
  - **DELETING A COLLECTION DELETES THE FOLDERS INSIDE IT** (the user's decision: it works
    like Drive). `folderSubtreeIds` is the downward twin of `folderAncestry` and the ONE
    walk the cascade and the search scope share. Every child row gets its own `cfDel:`
    tombstone (absence alone is re-added by any peer that has not pulled — v1.0.36), the
    confirm NAMES what it takes ("ואת 32 התיקיות שבתוכה"), and both answers reach every
    video in the subtree — a move that re-homed only the top folder would orphan 751 songs.
  - **THE EMPTY-FOLDER SWEEP LEARNED TWO EXEMPTIONS**, and the second is a bug fix that
    predates nesting: a folder with CHILDREN is not empty, and **ANY Drive-backed row is
    exempt, not just the root anchor** — `planDriveFolderImport` counts DENIED files as
    media present, so a swept disc returns on the next refresh with a NEW id, and the sweep
    and the refresh would tombstone-and-mint against each other every 30 minutes, on every
    device.
  - **THE SNAPSHOT WAS ALREADY DROPPING THE TREE**, which nesting only made visible:
    `driveFolderId`/`driveRootId` were absent from the whitelist, so a restored folder never
    refreshed again. All three fields travel now, and `parentFolderId` is VALIDATED (an
    untrusted string from a file that the ancestry walk follows; a row naming ITSELF as its
    parent would vanish from the home forever).
  - **THE MIGRATION IS THE IMPORT ITSELF**: an existing row is matched by `driveFolderId`
    and gains its parent IN PLACE, so a flat tree nests itself on the next add or refresh —
    no dataver step. An older app on the same account ignores the unknown field and shows
    every folder on the home (degraded, never broken), and `homeFolderRows` falls back to
    the home for a child whose parent row is GONE: worse placed, never invisible.
  - ⚠️ **TWO DEFECTS THE BROWSER CAUGHT AND 707 GREEN TESTS COULD NOT**, both "the feature
    does nothing" (the v1.0.59 lesson, again): `homeFolderRows` read only `folderId`, but
    the home renders TILE objects whose id field is `id` — so every parent lookup missed
    and all 32 discs stayed on the home; and the parent's folder list told a parent that
    the row holding 32 discs was "ריקה — לא מוצגת לילד" while it sat on the child's home.
    A third was caught by a PLANT: the first version of the pagination guard checked only
    that the helpers were CALLED, and stayed green with the child lookup replaced by `[]`.
  - 6 unit tests + 5 invariants guards, every guard proven red on a planted regression (7).
    Verified in the browser against the REAL 32-disc collection: 751 files in 32 discs under
    ONE home tile reading "32 תיקיות"; the collection opening onto 3 pages of discs; a disc
    opening onto its songs; back returning to the right page AND the right header; search
    from inside a disc finding 4 hits across the collection; a lock on the collection
    letting its discs open while hiding 🏠 only at the top; a relaunch landing inside the
    lock fully painted; the sweep run an hour into the future deleting NOTHING; and the
    cascade taking 34 folders to 1 with 33 tombstones while all 751 songs moved unharmed.

- v1.0.61 — **CONTENT THE PARENT REMOVED CAN BE ADDED AGAIN, AND EVERY DOOR ASKS** (user
  request: "תוכן זה הוסר בעבר, האם להוסיף אותו שוב כעת?").
  - **THREE PATHS ALREADY ASKED AND THREE REFUSED IN SILENCE.** Paste, YouTube search and a
    single Drive file have gone through `plan.deniedReAddPrompt` since v1.0.38. A **share**
    answered `'denied'` and stopped; a **Drive folder import** skipped the files and said so
    only when NOTHING else arrived; a **channel add** offered `offerDeniedRestore` only when
    the channel imported ZERO videos — so a channel where 12 of 40 had been removed here
    imported the 28 and reported the 12 **nowhere** (`channelAddOutcome` returns from its
    `if (n)` branch long before it reaches the denied clause). That gate is now gone from
    both the channel and the playlist branch.
  - ⚠️ **THE SHARE ASKS *AFTER* THE PARENT CODE, AND THAT ORDER IS THE WHOLE SAFETY
    PROPERTY.** A share arrives from any app, on a tablet a child is holding. Asking at the
    deny check — where the refusal used to live — would hand the child a one-tap way to
    revoke a deletion tombstone by sharing the video back, and **a revoked tombstone travels
    to every device**. So `routeShare` now only *computes* `denied` there and puts the
    question below `decision`, where a parent has provably passed the PIN. With **no**
    interactive handler (browser preview, a thrown handler) nobody has authenticated and the
    old refusal stands. Guard-pinned by INDEX, not by presence.
  - **THE DRIVE IMPORT ASKS ONCE FOR THE BATCH** (the links-file precedent): a tree walk can
    meet dozens of removed files, and dozens of dialogs is a parent tapping "yes" without
    reading. The keys come from the PLAN (`planDriveFolderImport`/`planDriveTreeImport` now
    return `deniedKeys`, not just a count) because the caller cannot recompute them — the
    walk that produced them is a network operation — and the plan is **re-run** after the
    revoke, so nothing downstream needs to know this happened. Only on a FIRST import
    (`&& first`): the 30-minute refresh runs unattended and must never raise a dialog at
    nobody.
  - ⚠️ **THE PLURAL SENTENCE WAS THE LINKS-FILE COPY, VERBATIM** — it told a parent importing
    a FOLDER of songs about "מהלינקים בקובץ", a file they never opened. Found in the browser,
    not by reading. `deniedReAddPrompt` takes a `source` now and the noun follows the door
    (the v1.0.27 rule: the words ARE the feature).
  - The v1.0.38 rule is unchanged and still holds: un-denying is **never automatic** — every
    one of the five paths is an explicit parental answer, and the guard that every `unDeny`
    in the UI layer sits next to a question covers the two new ones.
  - 4 unit tests + 2 invariants guards (plus the v1.0.37 restore guard deliberately flipped),
    every guard proven red on a planted regression (6 — one of which was caught VACUOUS by
    its own plant: `plan = planDriveTreeImport(` also matched the import's own opening
    declaration, so the guard stayed green with the entire re-run deleted). Browser-verified
    end to end through the real PIN gate and a REAL 23-file Drive folder: a share of a
    deleted video asking only after the code and adding it on "החזרה"; the same share
    declined leaving the tombstone and storing nothing; three deleted songs re-offered as one
    question with the honest count and restored; and two declined, staying removed with
    "לא נוסף כלום — 2 קבצים בתיקיה הוסרו כאן בעבר".

- v1.0.61 — **"⚙️ איך לסנכרן את הערוץ?" ACTUALLY ASKS NOW** (field report with a screenshot:
  tapping it hid the row and asked nothing, and the channel stayed un-synced until the
  parent ticked auto-approve by hand in the list below).
  - **ROOT CAUSE: THE BUTTON WAS ASKING THE WRONG QUESTION.** It delegated to
    `offerChannelApproval`, which asks about the BACKLOG — and that function returns
    `{count: 0}` **before opening any dialog** when the pending queue is empty.
    `decideNewChannel` then read `count === 0` as "the tap was the review", called
    `markChannelDecided` (which writes **`decidedAt` ONLY, never `autoApprove`**) and showed
    a 4-second toast. The row left "ערוצים חדשים" with nothing decided.
  - **SIX STATES REACH AN EMPTY QUEUE**, and only one of them is the intended
    Shorts-only case: a peer's row this device has not synced yet, an auto-approved
    `defaultAutoApprove`, a pending record parked in the PROFILE scope (`pendingKeysOfChannel`
    reads ONE scope, unlike `pendingTotal`), `pagePending`'s 5000 cap — and **a null
    `libScope`**, which is the exact failure `test/invariants.test.mjs` already carries a
    guard about for the sibling functions. A seventh silent path: `askKid` answers
    `'dismiss'` instantly when another modal is open (modals never stack), which the old
    code could not tell from a real "אחר כך".
  - **THE FIX IS A DIFFERENT QUESTION, NOT A PATCHED GUARD.** A sync MODE is a property of
    the SUBSCRIPTION and can always be asked; the backlog is a consequence, and the same
    answer settles it. `plan.channelSyncModeDialog` is raised on every tap regardless of the
    queue, and the answer writes **both** `autoApprove` (which IS the ✅ in the channel list)
    and `decidedAt` (which is only what clears the row out of the section), plus
    `autoApproveSource:'ui'`. "אוטומטי" also approves any backlog; "ידני" opens the picker
    when there is one.
  - **"אחר כך" AND A DISMISS WRITE NOTHING** — the row stays where the parent can find it,
    which is the v1.0.23 rule ("אחר כך" is deliberately not a decision) now applied to the
    accidental-dismiss case too. A null scope says so instead of deciding.
  - The ADD flow's own three-way dialog is untouched: there the parent has just pasted a
    channel and the backlog IS the question.
  - 3 unit tests + 1 invariants test (5 wiring halves), every guard proven red on a planted
    regression (5). **`decideNewChannel` had ZERO test coverage before this** — the empty-queue
    branch was described only in a CLAUDE.md paragraph that called it intended behaviour.
    Browser-verified through the real PIN gate on a planted empty-queue channel: the dialog
    opens, "אוטומטי" saves `autoApprove:true` + `decidedAt` and ticks the ✅ in the list
    below, "אחר כך" leaves the row untouched, and both survive a reload.

- v1.0.58 REVIEW PASS — **THREE DEFECTS REACHED MAIN, AND A FOURTH WAS BORN FIXING THEM.**
  Found by reading the shipped diff with fresh eyes; every one is now guard-pinned and
  proven red on a planted regression. **All four are the same shape: a green suite over code
  no node test can execute.**
  1. **A FOLDER HOLDING ONLY PARKED VIDEOS WAS DELETED AS EMPTY.** `db.countFolder` ranges
     `by_folder_sort`, and a video awaiting approval carries `folderId: '~pending'` with the
     real folder in `homeFolderId` — so it counts as ZERO. A parent can put one there on
     purpose (`moveVideoToFolder` writes exactly that field for a parked record). Approving
     it afterwards filed the video under a folder that no longer existed: invisible on every
     screen, forever — the precise failure `deleteCustomFolderFlow`'s own comment exists to
     prevent. The sweep now counts pending AND rejected records by their `homeFolderId`.
  2. **THE CACHE SWEEP COULD DELETE A LIVE CACHED FILE.** It owned files by re-deriving the
     name from the record, but `cacheExtFor` reads `media` and **v1.0.56 CORRECTS `media` at
     `loadedmetadata`** — so a Drive file with no extension in its URL flips `.mp4` → `.mp3`
     after its first play, stops matching any record, and is deleted as an "orphan". The
     name now comes from `localPath`, THE PATH ACTUALLY WRITTEN. Measured live: the two
     names really do differ, and the sweep now deletes nothing.
  3. **OPENING THE PICTURE EDITOR AND SAVING WIPED THE PICTURE.** `fpArtChoice` starts null
     every time the editor opens, so the `else` branch fired for a parent who opened 🖼️,
     looked, and tapped שמירה. Its comment claimed "an emoji was chosen" and **nothing
     checked it** — the class of bug this review exists to find. Only an explicit emoji tap
     drops the art now, and the flag is cleared per folder so one edit cannot wipe the next.
  4. ⚠️ **THE FIX FOR (1) SHIPPED DEAD FOR ONE ITERATION**: `db.pagePending`/`pageRejected`
     answer `{ items, total }`, and spreading the OBJECT throws "not iterable" — **after**
     the promise's `.catch` has had its chance, so the throw escaped to the caller's
     `.catch(() => {})` and the whole empty-folder sweep silently did nothing. The suite
     stayed green. Caught by verifying in the browser that the CONTROL folder was actually
     deleted, not by trusting that the guarded case passed. **A feature that "does nothing"
     is the signature of a swallowed throw — verify the negative AND the positive.**

- v1.0.58 — **SEARCH INSIDE A FOLDER** (user request: like the home's search, but over the
  current folder and everything nested in it).
  - ⚠️ **"NESTED" HAS EXACTLY ONE MEANING IN THIS APP, and the phrase suggests otherwise.**
    There is no folder hierarchy: folders are flat (`ch:` `cf:` `grp:` `pl:`) and there is
    no folder-inside-a-folder screen — this feature deliberately does not add one. The ONLY
    parent/child relation in the data is what an imported Drive tree leaves behind, where
    every folder of one import carries `driveRootId` pointing at its root (v1.0.58).
    ⚠️ **SUPERSEDED BY v1.0.61**, which nests an imported Drive tree for real
    (`parentFolderId`) and gives it a folder-inside-a-folder screen. The search scope is
    the SUBTREE now; the paragraph below — standing in a disc searches the whole
    collection — is unchanged and still the reason.
  - **INSIDE AN IMPORTED COLLECTION THE SCOPE IS THE WHOLE COLLECTION** (user decision
    2026-08-30), not just what hangs below the current folder. The reason is structural: the
    root row is HIDDEN from the child whenever it holds no songs of its own, so a strictly
    downward reading would leave no place from which the other 31 discs could ever be
    searched. The folder the child is standing in is searched FIRST — its own songs are the
    likeliest answer. Anywhere else the scope is the folder itself, which is what "search in
    this folder" means when nothing nests.
  - **THE CANDIDATES COME FROM `pageAnyFolder`, NOT FROM A SECOND READING OF THE FOLDER
    RULES.** That function is THE pagination entry point and already knows every folder kind
    — the 🎁/⭐/🕒 views that carry no `folderId` at all, a channel's absorbed singles, the
    trimmed loose list. Filtering the merge index by `folderId` instead would have been a
    second answer to "what is in this folder", and the two would have disagreed exactly
    where it hurts (the v1.0.21 bug that cost the child every way out of a gift). The search
    therefore sees what the folder shows BY CONSTRUCTION, and is bounded by config caps so
    it can never become "load the family's whole library".
  - **A FOLDER LOCK NARROWS IT TO ONE FOLDER, ALWAYS, AND SUPPRESSES FOLDER RESULTS.** The
    home's search is hidden while such a lock is on, and its own comment says why — "search
    reaches ANOTHER folder". A scoped search may stay (the user's decision: a child locked
    into a 700-song folder should still be able to find a song) only for as long as it
    cannot do that, and a sibling folder's result IS a way to reach that folder's grid
    through the watch screen's under-player pager.
  - Nested folder NAMES are results too (user decision), folders first — in a 32-disc
    collection, typing the disc's name should open it in one tap. Never the folder the child
    is already in, and never under a lock.
  - ONE screen and ONE ranking: it reuses `view-search` and `search.rankItems`; only
    `searchFolderId` differs, and the home's search clears it so the two can never blur.
  - ⚠️ **FOUND IN THE BROWSER AND NOWHERE ELSE**: the edit that adds the two caps to the
    config import silently did not apply (the line had moved in an earlier change), so both
    were `undefined` — a ReferenceError swallowed by the caller's `catch`, which showed as a
    search that found nothing and said nothing. `node --check` passes on that, and no node
    test executes app.js at runtime. **An unasserted string replace is how this happens; the
    fix asserts the constants landed in the import.**
  - 3 unit tests + 1 invariants test (5 wiring halves), every guard proven red on a planted
    regression (8). Verified in the browser against the real 32-disc collection: "קדיש" from
    inside disc 9 found 4 songs across the collection, a disc NAME opened that folder in one
    tap, the home's search stayed global — and with a real folder lock engaged the same
    query returned exactly 1 result, from the locked folder, with no folder results at all.

> ⚠️ **NAMING NOTE (2026-08-30): everything labelled `v1.0.58` below SHIPPED IN v1.0.57.**
> The three v1.0.57 features and both v1.0.58 trains were merged and released together, so
> `npm version patch` cut one release — 1.0.56 → **1.0.57** — carrying all of them. The
> `v1.0.58` labels in the code, the tests and the entries below are therefore the FEATURE
> TRAIN's name, not the version a family runs. Left as they are on purpose: renaming ~80
> comments would churn the whole diff for a cosmetic gain, and publishing a duplicate
> release would have shown every parent the same what's-new text twice. The next version to
> be cut is 1.0.58 and it will contain none of this.

- v1.0.58 — **THE TABLET STOPS FILLING UP, AND A FOLDER CAN CHANGE ITS FACE** (four user
  requests in one release).
  - ⚠️ **NARROWED BY v1.5.0**: a folder made in the "תיקיות וסדר" tab (`keepEmpty`) and a
    folder that holds a nested channel are NOT swept. The rule below still holds for a
    folder made while adding a video.
  - **AN EMPTY FOLDER IS DELETED, NOT HIDDEN.** v1.0.56 deliberately kept the row (the
    parent could still rename it and file videos into it); the user asked for the opposite,
    so pure `plan.planEmptyFolderSweep` now names them and the sweep deletes them **with the
    ordinary tombstone** — absence alone is re-added by any peer that has not pulled (the
    v1.0.36 rule). Two exemptions, both load-bearing: a **DRIVE ROOT ANCHOR** is empty BY
    DESIGN (it is the row the nested refresh walks — deleting it silently stops a folder
    from ever picking up a disc added later, so the user chose to keep it), and a folder
    born in the last ten minutes belongs to a parent who is still working on it (the
    destination picker creates the row BEFORE the add finishes). The home still hides a
    zero-count folder, because a row can exist for the moments before the sweep runs.
  - **A FOLDER PICTURE HAS THREE DOORS, AND CAN BE CHANGED AFTERWARDS.** The name search
    already existed (v1.0.56); this adds the **pasted https link** and a **🖼️ button on the
    parent's folder row**. The editor REUSES the creation chooser — same doors, same byte
    cache, same rules — and only hides the destination list and the name field, which is why
    `renderFolderPick` must put both back (guard-pinned: an art edit could otherwise leave
    the next add with a picker that has nothing to pick from). `folderart.artUrlCandidate`
    is pure and https-only for the reason `weblock` is: these bytes are fetched by the app
    and land on a CHILD's screen. ONE renderer serves search results and pasted links,
    because "what if the picture will not load" is a load-bearing answer (a candidate that
    cannot render is removed, so the parent never picks a picture the folder can never show).
  - **DELETING A VIDEO CAN DELETE ITS DOWNLOADED COPY** (user request). Nothing ever did
    before, so every deletion since the app existed leaked a file into private storage.
    Asked **ONCE per batch and only when a copy is really on the device** (the user's
    decision): a download only happens after streaming fails, so most deletions raise no
    dialog at all, and a 40-video rejection raises one question rather than forty.
    `plan.deleteLocalChoice` decides; `askDeleteLocalCopies` is the one helper every
    deletion surface goes through (count-pinned), and **cancelling deletes nothing**.
    **GOOGLE DRIVE IS NEVER TOUCHED** — the text says so, and a guard bans the remote
    surfaces from that code path.
  - **THE CACHE PRUNES ITSELF, PER FILE, BY LAST PLAY** — the user chose this over their own
    "wipe everything monthly" idea once the cost was named: a blanket sweep deletes the one
    song the child plays every day, and the tablet re-downloads it on the family's mobile
    data. `localUsedAt` is the only honest clock (stamped where a cached copy is actually
    SERVED, in `prepareStreamSrc`) and is DEVICE-LOCAL like `localPath` itself — a guard
    bans it from the Drive document.
    ⚠️ **A FILE WITH NO STAMP IS GIVEN A FULL WINDOW, NEVER DELETED ON SIGHT.** Every file
    downloaded before this version has none, and reading "no stamp" as "never used" would
    wipe the whole cache the first time the sweep ran — exactly the blanket behaviour the
    decision rejected. **An ORPHAN (a file no record owns) always goes**: that is the only
    thing that can free what earlier versions leaked, and it is also what cleans up after a
    parent who answered "רק מהאפליקציה".
  - **BOTH SWEEPS RUN AFTER THE PULL AND THE DRIVE REFRESH, NEVER BEFORE** (index-pinned):
    those two ADD content, and a sweep that ran first would judge a folder empty a second
    before its videos arrived — deleting a folder full of songs, on every device.
  - **THE MANUAL CLEANER NOW MEASURES WHAT IT FREED.** It counted RECORDS holding a
    localPath and called everything "קבצי וידאו", so a parent could free 300 MB and be told
    "נמחקו 0" — audio has been cacheable since v1.0.56, and a file left behind by a deletion
    has no record at all. It reads the DIRECTORY before wiping and reports files + bytes.
  - 13 unit tests + 3 invariants tests, every guard proven red on a planted regression (16 —
    one of which fired on its own function name and had to be sharpened). Verified in the
    browser against the real app: the old empty folder swept while the Drive anchor and a
    fresh folder survived; a simulated device where the 40-day-old file and an orphan were
    deleted while the freshly-played one kept its copy; the daily throttle refusing a second
    sweep; the cleaner reporting "נוקו 3 קבצים · 5.7 MB"; a real file deletion clearing its
    record's `localPath`; and the 🖼️ editor refusing plain http, accepting an https link,
    caching its BYTES onto the folder, and handing the picker's chrome back to the next add.

- v1.0.58 — **A DRIVE FOLDER MAY CONTAIN FOLDERS OF SONGS** (user request), **and the
  "התיקיה ריקה" it used to answer was never about an empty folder** (same report).
  - ⚠️ **THE BUG FIRST, because it is the one that lied.** A folder of 28 mp3s answered
    "התיקיה ריקה". Measured against the reported folders before changing anything: the link
    parsing, BOTH network doors, the HTML parser and the media classifier were all correct,
    and four user-agents (Dalvik included) get the identical page — so it was **NOT** the
    v1.0.32 mobile-page trap. The defect is in `fetchDriveFolder`: **`files.list` answers
    200 with an EMPTY LIST — not an error — when the API key may not see into a folder
    shared "anyone with the link"**, and the keyed branch returned that as
    `{ok:true, files:[]}` from inside its own pagination loop. So the app reported an empty
    folder and **never tried the public page that CAN read it**. The interpretSheetResponse
    doctrine one level deeper: **emptiness may only be reported by a door that actually saw
    the contents** — the keyed branch now returns only when it read something, and an empty
    answer falls through. Pinned by shape (exactly one keyed return, gated on `out.length`,
    keyless door after it) and proven against a simulated empty keyed answer.
  - **A SUBFOLDER IS TOLD BY ITS LINK, NEVER BY ITS ICON.** The keyless page gives a folder
    row `<a href=".../drive/folders/<id>">` and **no `/type/<mime>` icon at all**, so the
    icon-only reading answered `mimeType: null` for every subfolder — which is why the
    parser's own header comment claiming folders were "skipped here" had never been true.
    The rule is now the same one `classify.driveFolderId` uses for a pasted link: the two id
    spaces are identical and only the URL shape separates them. `DRIVE_FOLDER_MIME` /
    `isDriveFolderEntry` are the single name for it (invariant-banned elsewhere).
  - **THE TREE IS FLATTENED INTO A LIST OF ORDINARY CUSTOM FOLDERS — one per Drive
    subfolder that holds media** (user decision 2026-08-30). The app has no
    folder-inside-a-folder screen and deliberately gains none: each row is a plain `cf:`
    folder carrying its own `driveFolderId`, so paging, search, the watch-grid chain,
    deletion-with-tombstones and the Drive sync all keep working with **no new branch
    anywhere** (invariant-pinned on `pageAnyFolder` and `nextAfter`).
  - **THE ROOT ALWAYS GETS A ROW, EVEN WITH NO MEDIA OF ITS OWN.** It holds nothing, so the
    child never sees it (0 videos = hidden, the v1.0.21 rule) — but it is what **ANCHORS THE
    REFRESH**, and the user asked for a disc added in Drive later to arrive on its own.
    Without that row nothing would ever re-walk the tree.
  - **THE REFRESH WALKS ROOTS ONLY.** Every folder of a tree carries its own
    `driveFolderId`, and the root's walk already re-lists all of them — so refreshing the
    descendants too would list a 33-folder tree **33 times over, every half hour**, on a
    family's mobile data. A descendant whose root row the parent DELETED refreshes itself
    again, or the remaining folders would silently stop updating.
  - **BREADTH-FIRST, and that is not a style choice**: the caps cut the walk off, and a
    depth-first walk would spend them on one deep branch while the parent's top-level discs
    went missing. An unreadable **ROOT** aborts (check the sharing); an unreadable **CHILD**
    sets `partial` and the walk carries on — the import is ADDITIVE, so what we could read
    is still worth having. Both facts are said out loud (the v1.0.37 rule), as is a walk cut
    short by a cap.
  - ⚠️ **A GUARD IS A THING THAT CAN BREAK, so the walk is bounded by LISTINGS PERFORMED as
    well.** Planting the removal of the `seen` cycle guard did not turn a test red — it made
    the walk **run forever**, because a Drive shortcut pointing at an ancestor re-queues an
    id that never grows `seen`, so the folder cap is never reached. A frozen app on a
    family's tablet is far worse than importing less than the folder holds; the loop now
    counts listings, so the worst a broken identity check can do is truncate.
  - Identity is the `driveFolderId`, never the title: a folder the PARENT renamed keeps its
    name across every refresh instead of being duplicated under the Drive name. Two discs
    that genuinely share a name get " (2)" (`plan.uniqueFolderTitle`, deterministic so a
    re-import lands on the same title instead of drifting a suffix upward).
  - Files route through the SAME `planDriveFolderImport` the flat import uses, so "which
    files are media / already here / removed before" keeps exactly one answer.
  - 11 unit tests + 1 invariants test (5 wiring halves), every guard proven red on a planted
    regression (15 — one of which is what exposed the infinite walk). Verified against the
    REAL reported folder through the real add form: **751 files in 32 folders in ~8s**, the
    root row hidden at 0, natural song order, 🎵 badges; the reported "flat" folder alone →
    28 files; and then the tree ON TOP of it reusing that row instead of duplicating it
    (723 new + 28 existing = 751).

- v1.0.57 — **A PAGE OF TILES TURNS WITH A FINGER** (user request: keep the blue arrows,
  and also swipe left/right on the app screen).
  - **THE ARROWS STAY, and that is not politeness**: a TV remote produces NO pointer
    events at all, so they are the only pager on Android TV — and they are what tells a
    child another page exists. The flick is added beside them, never instead.
  - **RTL: A SWIPE TO THE RIGHT IS THE *NEXT* PAGE.** The pager puts `prev` first in the
    DOM and `dir="rtl"` mirrors the row, so the ◀ "next" button sits on the LEFT: the next
    page lives there, and the finger drags the current page rightwards to bring it in — a
    Hebrew book, and Android's own RTL ViewPager. Backwards is invisible to every other
    test (the app would page fine and feel wrong), so the direction itself is pinned.
  - **ONE PURE DECISION** (`plan.swipePageAction`, node-tested; a second copy anywhere is
    invariant-banned) with four refusals: the whole TAP band (every tile is a `<button>`
    and `SWIPE_MIN_PX` must clear `TAP_SLOP_PX` by a wide margin), a vertical scroll that
    drifts sideways (the v1.0.52 collision from the other side), a finger that was parked
    on the screen, and **the first/last page, which absorb the gesture silently** — the
    arrows are `disabled` there and a page that "flips" to itself reads as broken.
  - **THE HOSTS ARE `touch-action: pan-y`, NEVER `none` AND NEVER LEFT AT `auto`.** With
    `auto` the browser claims a slightly-diagonal flick as a scroll and cancels it, so the
    feature would work only for a perfectly straight finger; with `none` the page could not
    scroll from the grid at all — the exact v1.0.50/51 bug on a new surface.
  - **THE WATCH VIEW BINDS ITS GRID ALONE**, never the view: the player owns centre-tap
    pause and double-tap seek, and a page turn must not become a fourth meaning for a
    finger crossing it. Verified: a swipe over the shield leaves the grid's page alone.
  - **A CAPTURE-PHASE CLICK SWALLOW** — the flick ENDS on a tile, so without it turning the
    page also opens that video (guaranteed with a mouse, WebView-dependent on touch). It is
    a DEADLINE, not a flag: a gesture that produces no click must not leave a live trap that
    eats the child's next real tap (proven both ways in the browser).
  - ⚠️ **TWO DEFECTS THE BROWSER CAUGHT AND THE GREEN SUITE COULD NOT**, both the kind that
    makes an app feel broken rather than wrong:
    1. **THE TIME CEILING REFUSED REAL SWIPES.** It started at 900ms as a "flick" test.
       The app flips on RELEASE and cannot track a drag live, so DISTANCE is the whole
       intent test — and a 5-year-old drags slowly and means it. Now 2500ms, documented as
       a sanity ceiling (a parked finger that wanders off a tile), not a flick detector.
    2. **A LOST GESTURE END ATE THE NEXT SWIPE.** `pointerdown` dropped the gesture whenever
       a start was still standing — written for a second finger, and in practice it
       swallowed every other swipe once an end went missing. Ends go missing for ordinary
       reasons: the grid re-renders under the finger (a sync landing, a Drive pull applying)
       so the pointerup fires on a detached node and never reaches the host, or an incoming
       call backgrounds the app mid-touch. `pointerdown` now always starts fresh, and
       multi-touch is refused by the pointerId check on the RELEASE, where it cannot poison
       the gesture that follows.
  - ⚠️ **TOOLING LESSON**: in a HIDDEN Browser pane `setTimeout` is throttled ~6× (a 150ms
    sleep measured as 937ms), which is what made defect 1 visible. Any gesture timing read
    in that pane is wall-clock inflated — measure `dt` inside the handler, never assume the
    sleep you asked for. And `git restore` during the plant cycle destroyed both fixes
    because they were UNCOMMITTED (the v1.0.56 lesson, paid twice): commit BEFORE planting.
  - 6 unit tests + 1 invariants test (7 wiring halves), every guard proven red on a planted
    regression (12). Browser-verified end to end on all three grids: both directions, the
    bounds absorbed, a vertical scroll and a tap-sized move ignored, the click swallow both
    ways, the player isolated, and a swipe right after an ABANDONED gesture still working.
    Real gesture ARBITRATION (does `pan-y` actually scroll under a finger) stays a device
    checklist item — no synthetic pointer event can prove it.
- v1.0.57 — **🕒 "נצפה לאחרונה": THE LAST X VIDEOS THIS CHILD WATCHED** (user request: a
  folder for quick access back to what they were watching, IN ADDITION to where the video
  really lives, newest first, and the parent picks X in the settings — default 10).
  - **THE THIRD DERIVED FOLDER**, built exactly like ⭐ (v1.0.40): no record carries
    `folderId:'recent'`, so it is resolved from the profile's own state map — no new store,
    no new index, **no `DB_VERSION` bump**. `playedAt` rides the `profileVideoState` row that
    already carries the gift rank, the unwrap, the resume position and the ⭐.
  - **THE NUMBER SYNCS, THE STAMPS DO NOT** (user decision 2026-08-30). `recentLimit` is a
    parenting choice and travels; `playedAt` is about the tablet in the child's hands, so
    `drive.serializeStateEntry` never emits it and **`mergeAppliedState` PRESERVES the local
    one** — that second half is load-bearing: the fold REPLACES the row, so without it every
    pull emptied 🕒 for any video the other device had touched. The resume position's rule,
    replayed, and both halves are behaviour-tested.
  - **WATCHED = 10 SECONDS OF PLAYBACK POSITION, or a video that ENDED.** Position, not
    elapsed wall-clock: it survives a pause, ignores a video sitting still on screen, and a
    resumed video is already past it (which is right — they are watching it again). The
    'ended' path is `force`d because a 6-second clip can never reach the threshold and the
    player is already torn down there. Stamped ONCE per opening: the tick fires every few
    seconds and **every write bumps `db.dataVersion()`**, which the home's folder cache keys
    off — re-stamping would rebuild the home every 5 seconds for the whole video.
  - **NEWEST FIRST — THE OPPOSITE OF ⭐, AND EACH ORDER FORBIDS THE OTHER.** ⭐ appends
    because a pre-reader navigates by POSITION; 🕒's whole promise is "what I was just
    watching is at the front". The cost is real: **THE FOLDER REORDERS ITSELF AFTER EVERY
    VIDEO**, which is why the watch screen FREEZES a snapshot on entry (`watchCtx.recent`)
    and carries it across video→video switches. A live re-read makes the chain rock: enter
    at [A,B,C], watch B → B moves to the front → "next after B" is A → watch A → "next after
    A" is B, forever. Measured in the browser: the under-player grid kept [3,2,1] while the
    live order had already become [2,3,1].
  - **`recentLimit` IS PART OF THE FOLDER-CACHE KEY**, for the same reason `profileId` is: it
    is a SETTING, so it lives in Preferences and changing it does NOT move
    `db.dataVersion()`. Without it the parent sets 🕒 to 0 and the child's home keeps the
    folder until some unrelated write happens to bump the counter. The cache key must name
    everything the derivation reads.
  - **ITS MEMBERS ARE PROTECTED FROM THE ROLLING WINDOW** (user decision) — for the active
    child AND every sibling reading a shared library, each with their OWN limit (the keys are
    computed at the call site for exactly that reason; unioning "every video ever watched"
    would gut the window). This also repairs v1.0.39's documented weakness: `posSec` is
    CLEARED by a video watched to the END, so the most-rewatched video — the one that whole
    rationale is about — carried no signal at all. A watch stamp does.
  - ⚠️ **TWO ADJACENT DEFECTS, BOTH THE SAME CLASS: a row shared by four features, rebuilt by
    a writer that knew about two.**
    1. **`db.clearPlayPosition` ATE ⭐.** It deleted the row whenever it carried no `giftRank`
       and no `unwrappedAt` — written in v1.0.32, before favourites existed, and never
       revisited when v1.0.40 put `favAt`/`favOffAt` on the same row. So a starred,
       never-gifted video watched to the END with resume on lost its star **silently**, and
       wrote no `favOffAt` either, so a peer's copy could later re-star it. The predicate is
       now pure, shared and names every field: `normalize.stateRowIsSpent`. The next feature
       to share this row extends THAT function.
    2. **THE SNAPSHOT IMPORT BLIND-PUT A TWO-FIELD RECORD OVER THE LIVE ROW**, erasing the
       child's ⭐, their resume position and their 🕒 for every video the file mentioned —
       the bug `drive.mergeAppliedState` exists to prevent on the sync path, on the path
       nobody had looked at. It folds onto the existing row now. The device-local fields are
       deliberately NOT taken from the file (the same rule the Drive doc follows).
  - ⚠️ **DEFAULT ON AT 10 — this arrives with the update for every existing family** (the
    `SCREEN_OFF_DEFAULT_MIN` precedent) and MUST ride the release notes.
  - 10 unit tests + 1 invariants test (7 wiring halves), every guard proven red on a planted
    regression (11). Browser-verified end to end through the real player and the real PIN
    gate: the stamp landing from both paths, the tile appearing after 🎁 and hidden at zero,
    the newest-first order, the frozen snapshot while the live order moved, 10 → 2 shrinking
    the folder on the child's home (which is the cache-key fix), 0 removing it, and a ⭐
    SURVIVING a video watched to the end with resume on.
- v1.0.57 — **A CALL PAUSES THE VIDEO, AND THE END OF THE CALL RESUMES IT** (user request).
  - **CALLS ONLY** (user decision 2026-08-30). Every other pause — the power button, HOME,
    the app switcher, the child's own tap — keeps the v1.0.32 behaviour exactly: the video
    waits paused and the child presses play. Auto-resuming any backgrounding would start a
    video in a pocket, in a bag, and in the middle of the night.
  - **THE LIFECYCLE CANNOT TELL A CALL FROM ANYTHING ELSE**, so the signal is the device's
    AUDIO MODE (`platform.audioMode` → new native `KidsNative.audioMode` →
    `AudioManager.getMode()`). Chosen over `TelephonyManager` for two reasons and both are
    guard-pinned: it needs **NO PERMISSION** (READ_PHONE_STATE is a runtime prompt on a
    child's tablet, to resume a video), and it catches **VoIP** — WhatsApp and friends report
    `MODE_IN_COMMUNICATION`, which a telephony listener never sees, and a tablet with no SIM
    has no other kind of call. Polled, not pushed: `OnModeChangedListener` is API 31+.
  - **TWO DOORS, AND THE SECOND IS NOT OPTIONAL.** On a modern Android an incoming call is a
    heads-up notification: the ringtone takes audio focus, the WebView pauses its own media,
    and **no `appStateChange` fires at all**. So the app watches on the lifecycle (arming at
    `onAppPause`, resuming at `onAppResume`) AND on a short poll that exists only while a
    paused video is waiting on a call. Verified live with a stubbed bridge: armed and
    resumed with no lifecycle event and no user input.
  - **ONLY AN AFFIRMATIVE `'normal'` RESUMES.** The first version read "not a call mode ⇒ the
    call ended", which quietly made `'unknown'` — a failed bridge, an APK built before the
    native method existed, a browser — mean "play it", so ANY pause would have resumed.
    Caught by RUNNING the decision matrix, not by reading it. `'other'` (call screening among
    them) is not evidence either. Both the JS wrapper and the Java default answer `unknown`,
    never `normal`.
  - **THREE MORE WAYS A VIDEO COULD HAVE STARTED ITSELF, all closed and each guard-pinned:**
    the state is re-read AFTER the bridge `await` (the child can leave, the video can change,
    a scheduled break can take the screen during it); `onAppPause` reads the playhead BEFORE
    pausing and arms only if the video was actually PLAYING (otherwise a video the child had
    paused before the call resumes after it); and the idle "עדיין צופים?" park is MARKED
    (`idleParkedAt`), so a later call cannot un-park a video the app stopped because nobody
    was watching — the empty room that feature exists to protect.
  - **ON RESUME THE SCHEDULED-LOCK CHECK RUNS FIRST**, and the order is index-pinned: a break
    that matured during the call resets nav to the lock screen, and `planCallResume` then
    answers `'disarm'` because the watch view is gone. Resuming first would leave a video
    playing behind the lock.
  - The intent is ONE-SHOT and expires after `CALL_RESUME_MAX_MS` (15 min): past that the
    call is no longer "what just interrupted us", and starting the video is a surprise noise
    rather than a convenience. Leaving the watch view drops the intent AND its poll.
  - ⚠️ **TOOLING**: a hidden Browser pane throttles `setInterval` hard (Chrome backgrounds
    them to ~1/min), so a poll-driven feature can look dead there. Read the poll's own log
    line before concluding anything — the first "it did not resume" was a missing tick, not
    a bug.
  - 3 unit tests + 2 invariants tests (7 wiring halves + java parity + the permission ban),
    every guard proven red on a planted regression (11). Java proven to COMPILE (debug apk
    built) — the text-parity tests cannot see a syntax error. A REAL call stays a device
    checklist item; the browser proved the machinery with a stubbed bridge.

- v1.0.56 — **THE PARENT CAN LOCK THE CHILD INTO THE APP, OR INTO ONE FOLDER** (user
  request: a padlock beside the home button; code to lock, code to unlock; and a timer
  whose last value is remembered).
  - **TWO MODES, ONE MECHANISM.** App mode: every folder stays open, but there is no way
    out of the app and no profile switch. Folder mode: the child sees only the folder they
    are in. Pure `plan.containmentChrome` answers ONLY containment's half of each control,
    so it can never silently cancel the kiosk out (`hideExit` is OR-ed with `exitLockOn`).
  - **HIDING BUTTONS IS NOT ENFORCEMENT.** Hardware back is swallowed in the locked folder
    and never offers the exit dialog on the home; **`openFolder` itself REFUSES any folder
    but the locked one** — a relaunch paints the home for an instant, a TV remote reaches a
    tile, and a search result carries a folder id; the watch screen's 🏠, the search
    launcher and the sites launcher all close under a folder lock; and the scheduled BREAK
    returns INTO the locked folder instead of the gallery.
  - **0 IS A REAL ANSWER ("until I unlock it"), which is why `normalizeLockMinutes` checks
    for UNSET BEFORE COERCING.** `Number(null) === 0` would turn a never-written value into
    an explicit lock-forever and silently discard the remembered default — the same trap
    `plan.screenOffMinutes` documents. Caught by its own unit test, not by reasoning.
  - **DEVICE-LOCAL, and it SURVIVES A RESTART.** Same rule as the scheduled break: a lock
    is about the tablet in the child's hands, and syncing "locked until X" would lock a
    sibling's device (an invariant bans `contain:` from drive/settings/snapshot). The mode
    and `until` stamps are read on boot, on profile activation and on resume, so a
    force-close is not an escape.
  - **THE OS PIN FOLLOWS OWNERSHIP** (`containPinHeld`, the v1.0.55 pattern) and **never
    unpins a kiosk session** (v1.0.36 — `stopLockTask` raises the device keyguard). The 5s
    tick re-asserts it, because the hold-back+recents gesture unpins with NO lifecycle
    event at all.
  - **A CORRUPTED LOCK FAILS OPEN** — deliberately the opposite of the kiosk's strict
    direction. This state is written by one device and read on every render, so junk must
    not strand a child behind a lock nobody can identify; the kiosk still contains them
    independently, so nothing is lost by erring open here.
  - ⚠️ **THREE BUGS THE BROWSER CAUGHT THAT THE GREEN SUITE COULD NOT**, each now pinned:
    a relaunch landed on the HOME with every other folder tappable (and, once fixed, landed
    in the folder with a BLANK header because `folders` was not built yet — the landing now
    awaits `renderHome` and goes through `openFolder`); releasing the lock **stranded the
    parent on the PIN screen** (`startPin`'s default onSuccess navigates by itself, so a
    handler that only does work never leaves); and the exit button was hidden ONE-WAY, so a
    kiosk-off family lost it permanently after ever using a lock.
  - ⚠️ **PROCESS LESSON, paid for in lost work**: a plant cycle was run on UNCOMMITTED
    changes and the first `git restore` destroyed ~250 lines of finished feature code.
    `git restore` is only safe on a file whose good state is already committed — check
    `git status` BEFORE the cycle. Two guards in this feature were also caught VACUOUS by
    their own plants (an `onBack` existence check that `() => false` satisfied, and a
    windowed match that reached into the NEXT `nav.register`) — both re-anchored to the
    registration's own body and re-proven.
  - 7 unit tests + 1 invariants test (12 assertions), every guard proven red on a planted
    regression (5). Browser-verified end to end through the real code gate: engage on a
    folder, hardware back refused, the watch screen's 🏠 gone and back returning to the
    folder, a relaunch landing inside it fully painted, a different folder's tile
    redirecting to the locked one, the app-wide mode keeping every folder open with the
    remembered 15 minutes pre-filled, and a release restoring every control.

- v1.0.56 — **A WHOLE DRIVE FOLDER IS A SELF-REFILLING FOLDER** (user request: paste a link
  to a shared Drive folder and its files arrive as a folder named after it; files added
  there later flow in on their own).
  - **IT IS A CUSTOM FOLDER THAT KNOWS HOW TO REFILL ITSELF** (`driveFolderId` on the row).
    No new folder kind, no new store, no new prefix — paging, parking, search, the
    watch-grid chain, deletion-with-tombstones and the Drive sync all keep working
    untouched. An invariant pins that `pageAnyFolder` never grew a Drive branch.
  - **ADDITIVE ONLY** (user decision 2026-08-29): a file the parent removes in DRIVE is
    never removed from the child's library — only an explicit in-app deletion does that.
    An unreadable listing **ABORTS and says so**; treating it as an empty folder is the
    exact shape that deleted families' libraries in the sheet era. Guard-pinned: the
    importer may not call ANY delete.
  - ⚠️ **WHICH DOOR RUNS IS AN OPERATOR SETTING, and both are measured.** On 2026-08-29
    both `files.list` and `files.get` answered `403 API_KEY_SERVICE_BLOCKED` — the KEY's own
    restriction (it was YouTube-only), not a Google-wide block, which is what
    `reason: API_KEY_SERVICE_BLOCKED` distinguishes. The project key was widened on
    2026-08-30 and re-measured: `files.get` on a bogus id now answers 404 "File not found"
    and `files.list` returns real children with sizes in ~650ms, so the KEYED path is live
    and paginates. A key that is not widened, and every keyless build, still work through
    `embeddedfolderview`; one refusal sets a SESSION memo (`noteDriveKeyRefused`) so later
    folders skip the dead keyed attempt instead of walking the whole transport ladder again
    — found by watching a real add crawl in the browser, not by reasoning.
  - ⚠️ **`files.list` ANSWERS THE CHILDREN ONLY — NEVER THE FOLDER'S NAME.** The keyed path
    therefore fetches it separately (`keyedFolderName` → `files.get` on the FOLDER id,
    which answers a folder exactly like a file). Widening the key ACTIVATED this gap: until
    then only the scrape ran, and its `<title>` carried the name for free. Without the extra
    call every API-imported folder would have been titled by the generic fallback instead of
    what the parent named it in Drive — the user's explicit requirement. Count-pinned.
  - **THE PUBLIC PAGE GIVES MORE THAN EXPECTED**: its `<title>` IS the folder's own name
    (the tile has no other keyless source for it), and each row's icon URL carries the real
    `mimeType`, so audio-vs-video needs no filename guessing. **Parsed PER ENTRY BLOCK** —
    zipping three global matches shifts every later name onto the wrong file the moment one
    entry lacks a title (proven with a planted regression). An EMPTY folder and an
    UNREADABLE page are told apart by the container class the real page always carries;
    note `"flip-entries"` does NOT contain `"flip-entry"`, which is what made the first
    version of that check answer null for an empty folder.
  - **Natural name order** (`plan.naturalCompare`), so a numbered album plays 1, 2, 10 —
    never 1, 10, 2. Subfolders and non-media are filtered.
  - **A ZERO NAMES ITS CAUSE** (the v1.0.37 rule): "no media here", "these were removed
    here before", "nothing new", "the folder is empty" and "we could not read it — check
    the sharing" are five different facts and five different sentences, test-pinned distinct.
  - `classifySourceRow` learns `kind:'drivefolder'`; a folder link can NEVER reach
    `classifyLink` — file and folder ids are identical and only the URL shape separates
    them. The old test that pinned a folder link as `'invalid'` was pinning the missing
    feature (the v1.0.26 playlist lesson) and was updated deliberately.
  - Two count-pins raised with their reasons: `refreshAfterAdd` 8→9 (a new add path) and
    `entryRefresh`'s shared render 2→3 (a third branch that writes records).
  - 5 unit tests + 1 invariants test, every guard proven red on a planted regression (4).
    Browser-verified against a REAL public Drive folder (listing, name, MIME types, and the
    honest "no media" outcome for its PDFs) and, through the same real importer with a
    served listing, the media half: natural order, correct kinds, then a refresh that took
    a NEW file while two files deleted in Drive correctly SURVIVED.

- v1.0.56 — **THE PARENT CAN MAKE FOLDERS** (user request: until now every single video
  landed in the one fixed "סרטונים נוספים" list; now each manual add ASKS where it goes,
  and a folder can be created on the spot).
  - **THE FOLDER ROW IS METADATA; MEMBERSHIP IS THE VIDEO'S OWN `folderId`** (`cf:<id>`).
    That one decision is why nothing else needed a new branch: `by_folder_sort` ranges over
    it, `db.pageFolder` pages it, `pageAnyFolder`/`nextAfter` fall through to their default
    branch exactly as `pl:` does (invariant-pinned: a `cf:` case appearing in either is a
    REGRESSION), parking via `homeFolderId` works, and the watch-grid chain follows it.
  - **THE DEFAULT IS ALWAYS FIRST AND ALWAYS 'sheet'** (`plan.folderPickOptions`): a parent
    who taps the top button gets exactly the behaviour every earlier version had. Asked on
    the three paths where the parent is STANDING THERE — paste, YouTube search, a single
    Drive file — and only AFTER every refusal (duplicate, deny-tombstone) has passed, so
    nobody picks a folder for a video that is not going to be added. **Backing out CANCELS
    the add**: it is a question, and no answer is not "the default".
  - **`nav.register('folderpick')`'s `onLeave` is what resolves the awaiting add** — every
    exit (button, hardware back, a navigation from elsewhere) settles it exactly once, or
    the caller hangs forever holding a half-finished add (the v1.0.23 chooseShareProfile
    lesson). Guard-pinned.
  - **DELETING A FOLDER ASKS ABOUT ITS VIDEOS, AND THE DEFAULT MOVES THEM.** `planOrphanGC`
    never touches a record with no `channelId` — i.e. every manual single — so a folder
    deleted without re-homing its contents leaves them filed under a folder that no longer
    exists: invisible on every screen, forever, and NOT cleaned up by anything. The purge
    answer writes **tombstones** (`deleteVideosWithTombstones`), because a raw delete is
    pure absence and every Drive merge is a union (the v1.0.39 rule).
  - **The convergence trio is copied line-for-line from `siteEntries`** (`mergeCustomFolder`
    / `mergeDeletedCustomFolders` / `customFolderOutlivesTombstone` / `planCustomFolderApply`),
    tombstone written FIRST, `preserveTimestamp` on apply, **both `buildLocalDoc` branches
    carrying the keys present-and-empty** (the v1.0.45 measurement: an absent key reads as
    "unknown", not "none"), and `purgeProfile` taking `cfDel:` with it. A second pattern here
    would be a second set of bugs.
  - **THE PICTURE IS SEARCHED, THE PARENT CHOOSES, AND THE BYTES ARE CACHED**
    ([folderart.js](www/js/folderart.js), user decision 2026-08-29). An arbitrary image
    search on a 5-year-old's tablet cannot be made safe by a query parameter, so the module
    may only PROPOSE — an invariant bans it from writing anything, and it imports platform
    alone. **Provider order is a MEASUREMENT, not a preference** (2026-08-29, live): Wikimedia
    Commons resolves the CONCEPT across languages ("דינוזאורים" → Dinosaur-plateau / Pinata /
    cake), while Openverse matched only Hebrew METADATA ("דינוזאורים" → Israeli archive photos
    of Haifa; "מכוניות" → naive paintings of Luna Park). Re-measure before reordering. The
    chosen image is stored as BYTES in the thumbs store (`cfart:<folderId>`) — the v1.0.32
    logo lesson: a stored URL 404s on a rebrand, needs the network on every render, and
    cannot work offline. `artThumbId` never travels (it names a local blob); a peer's folder
    shows its emoji until this device fetches the picture itself.
  - **`groupLibraryByFolder` gives an UNKNOWN `cf:` folder its own section**, never folding
    it into "סרטונים נוספים": a peer's folder whose metadata has not synced yet would
    otherwise tell the parent those videos live somewhere they do not, and the section would
    disagree with the child's home.
  - **A `📁` "move to folder" button on the parent's library rows** is the door for content
    that did NOT arrive through the add form (a share from YouTube, a links-file import, a
    pre-v1.0.56 library). Offered ONLY for loose/custom-folder records — a channel's video
    cannot be filed by hand, because the sync owns `ch:<id>` membership and would put it
    straight back.
  - ⚠️ **`DB_VERSION` 2 → 3.** Every `createObjectStore` sits inside its `if (from < N)`
    guard, and the invariants test now walks each guard's REAL BRACE RANGE rather than a
    fixed look-behind window (the `from < 1` block alone creates nine stores, so the first
    version of that guard failed on correct code). Verified in the browser on a real v2
    database: it opens at v3 with 11 stores and no `ConstraintError`.
  - The links file deliberately does NOT carry folder assignment (no second grammar, no
    second parser — the v1.0.38 promise); it travels in the Drive doc and the snapshot.
    ⚠️ **v1.0.94: the Drive-doc half was FALSE until v1.0.94** — the videos travelled, each
    naming its `cf:` folder, and the folder rows never did (`serializeDb` dropped them).
  - **CENTERING: `#view-folderpick` is the third user of the `.wn-wrap` skeleton and hit the
    exact bug its comment warns about** — measured pinned to the RTL right edge, fixed, and
    re-measured centered (353px both sides).
  - 12 unit tests + 3 invariants tests; browser-verified end to end through the real PIN gate:
    the v2→v3 upgrade, a folder created from a live Hebrew image search (6 relevant
    candidates, 34KB cached), the video filed into it, the tile + header art + search all
    finding it, and a delete that MOVED the video instead of orphaning it.

- v1.0.56 — **AUDIO (mp3) IS CONTENT, AND A DRIVE FILE KNOWS ITS OWN NAME** (user request:
  add a Drive link to an audio or video file and it reaches the child). Half of this
  already existed and was quietly poor: `classifyLink` has accepted Drive links since the
  beginning, `media.js` streams them and falls back to a download cache — so an mp3 from
  Drive already played, as a **black rectangle with no caption**.
  - **`media: 'audio'|'video'|null` RIDES THE RECORD**, and null is a legitimate value —
    a share, a links-file row and a peer on an older app all produce one. It is set from
    a direct link's EXTENSION, from a Drive file's fetched `mimeType`, and **corrected at
    `loadedmetadata` from `videoWidth > 0`, which is the only source that cannot be wrong**.
    It survives `mergeVideoRecord` (`s.media || l.media` — the `keepForever` lesson: `out =
    {...s}` drops the enrichment whenever the other copy wins) and the snapshot.
  - ⚠️ **`captureFrame` BURNED A BLACK JPEG ONTO EVERY AUDIO TILE, PERMANENTLY.** It sized
    the canvas `video.videoWidth || 320`, and an audio element reports 0 — so it painted
    nothing onto a 320×180 canvas and `persistThumb` stored the result, which it then
    **never retries** (`if (item.thumbId || item.thumbUrl) return`). No video track ⇒ no
    frame ⇒ null. The guard bans a NUMERIC fallback specifically: the correct early-return
    itself contains `videoWidth ||`, and the first version of that guard tripped on its own
    fix (caught by running it — the vacuous/self-tripping trap in both directions).
  - **THE AUDIO SCENE IS A CLASS ON THE SHARED WRAP** (`.is-audio` → `#audio-scene`, CSS
    only, no assets): `pointer-events:none` ALWAYS (the HUD-container invariant — proven,
    not assumed: `elementFromPoint` over the scene's centre answers `tap-shield` during
    real playback) and `z-index:1`, under the HUD and every overlay. **`cleanup()` always
    clears it** — the wrap is shared with the YouTube engine, which never touches this
    class, so a file that left it behind would cover the NEXT video.
  - **A DRIVE LINK CARRIES NO FILENAME**, so `titleFromFileUrl` was captioning tiles with
    the literal path segment (`"view"`). It now answers `''` for a Drive link, and
    `titleFromFileName` (new) names a file from its METADATA instead.
  - **[gdrivepub.js](www/js/gdrivepub.js) IS THE ONE PUBLIC-DRIVE MODULE** (the ytsearch
    precedent: an undocumented/keyed Google surface gets exactly one blast radius). It
    **never imports gauth and never sends an Authorization header** — `drive.file` is the
    only OAuth scope, it cannot read a parent's own files, and it must never grow
    (v1.0.19). Everything here works ONLY on a file shared "anyone with the link", which
    playback on the child's tablet already requires — **so an unreadable answer is ALSO
    the honest signal that the file is probably not shared, and the add says so instead of
    a reassuring ✅**. Keyed `files.get` first, the public `/view` page scraped second
    (keyless builds); both parsers TOTAL — an error envelope or a sign-in page answers
    null, never a caption. ⚠️ The shared API key needs **Google Drive API** added to its
    API restrictions (GOOGLE_CLOUD_SETUP שלב 5); a YouTube-only key answers 403 and falls
    back to the scrape — degraded, never broken.
  - **THE CACHE EXTENSION FOLLOWS THE FILE** (`media.cacheExtFor`): Android guesses a
    `file://` src's MIME from its extension, so the old hardcoded `.mp4` on an mp3 was a
    decode gamble. `LOCALPATH_RE` (the snapshot's untrusted-path whitelist) widens in
    lockstep and stays anchored.
  - **AUDIO BEHAVES EXACTLY LIKE VIDEO** (user decision 2026-08-29): screen-off/background
    pauses it, and "עדיין צופים?" applies. True background audio needs a native foreground
    service and is deliberately a separate future feature, not a silent half-implementation.
  - 13 unit tests + 2 invariants tests; every guard proven red on a planted regression (10
    plants, reverted with `git restore` — never a line-global regex).

- v1.0.45 — **APPROVED WEBSITES: a restricted browser inside the app** (user request).
  Full record: **[docs/V1045.md](docs/V1045.md)**; the maintainer's map (what lives where,
  how to extend it, the five things that break in silence): **[docs/WEBSITES.md](docs/WEBSITES.md)**
  — read that one BEFORE touching `weblock.js` or `KidsWebPlugin.java`. Until now every item a child could see
  passed `classifyLink`, one narrow boundary; this puts a BROWSER on a 5-year-old's
  tablet, so most of the work is what gets BLOCKED.
  - **TWO LISTS, AND THE SPLIT IS THE FEATURE.** One store, `siteEntries`, discriminated
    by `kind`: a **`shortcut`** (url+title+icon) is what the child sees as a tile; a
    **`rule`** (a canonical prefix) is where they may navigate and is **NEVER rendered** —
    a rule is often a sub-path or a different site entirely. Navigation is checked against
    ALL rules, so one approved site may link to another. **Adding a shortcut auto-creates
    the matching rule**, or the first link tap inside it is blocked and the site reads as
    broken rather than as an unmade setting. Scope is the PROFILE (`prof:<id>`).
  - **[weblock.js](www/js/weblock.js) IS THE SAFETY BOUNDARY** — the `classifyLink` of this
    feature, pure, one module, invariant-pinned. A `startsWith` is NOT a prefix check:
    `example.com/kids/` would admit `example.com/kids-adult/`, `good.com` would admit
    `good.com.evil.com` and `good.com@evil.com` (userinfo). So https ONLY, userinfo
    refused, host lower-cased sans `www.`, port normalized, **path compared BY SEGMENT**,
    each segment `decodeURIComponent`-ed and THEN `.`/`..` refused — that order because
    `Uri.getPathSegments()` decodes on its own, so `%2e%2e` reaches Java already as `..`.
    `matchRule` returns the LONGEST match, so a broad rule added later cannot loosen a
    section the parent kept strict.
  - **THE RULE LIVES IN TWO LANGUAGES, SO JS NORMALIZES AND JAVA ONLY COMPARES.**
    Enforcement is `shouldOverrideUrlLoading`, which the node suite cannot execute; JS
    hands over `{host, port, segments[]}` already canonical and `KidsWebPlugin` must never
    parse a prefix itself.
  - **AN `<iframe>` CANNOT ENFORCE THIS** (same-origin blocks reading `location` or
    intercepting navigation, and much of the web sends `X-Frame-Options: DENY`), and
    Custom Tabs has no hooks. Hence a native WebView — added to the decor view, NOT a
    second Activity, so lock-task (the kiosk lock) and immersive mode are unaffected.
  - **NINE DOORS, EACH A ONE-GESTURE ESCAPE**, all pinned in BOTH java copies: non-https
    schemes (`intent://` `market://` `tel:` `mailto:` open ANOTHER APP), subresources
    (ads/trackers/embedded players), downloads (an APK), `onCreateWindow`, camera/mic/
    geolocation, the long-press menu, `startActionMode` (text selection → "Web search"),
    `file://`, and mixed content. **Third-party content is STRICT by default** — same host
    or subdomain, or another approved rule's host — with a per-RULE opt-out behind a
    warning.
  - **THE PASSWORD IS TYPED ONCE**: cookies + DOM storage persist, and
    **`CookieManager.flush()`** runs on close and on `onPause` — without it the login dies
    with the process and "once" silently becomes "every time". ⚠️ SSO to another host is
    blocked by the rules, so the login door is **parent mode**: `parentMode:true` navigates
    UNRESTRICTED, behind the PIN, with a differently-coloured bar; the child inherits the
    session. Not a new capability — the parent screen already opens any URL via
    `openExternal`. An invariants guard pins that no child path can reach it.
  - **A BLOCKED PAGE IS A FIX, NOT A DEAD END**: a calm message plus a discreet "הורים"
    button → `webAddRequest` → **`startPin` in JS** → pick the grain (whole site / this
    section / this page, defaulting to the SECTION, never the whole site) → reopen on the
    blocked page. **THE PIN IS NEVER VERIFIED IN JAVA** — that would be a second
    implementation of the one check guarding the whole parent surface; an invariant bans
    the word.
  - ⚠️ **`DB_VERSION` 1 → 2, AND THE UPGRADE HANDLER WOULD HAVE BRICKED EVERY INSTALL.**
    It created all 9 stores UNCONDITIONALLY — harmless only while the version never moved.
    Measured in the browser: an unguarded bump throws `ConstraintError`, aborts the
    version-change transaction, and the app cannot open its database AT ALL. Every
    `createObjectStore` now sits inside `if (ev.oldVersion < N)`, pinned by a test.
  - ⚠️ **`buildLocalDoc` HAS TWO BRANCHES AND THE SECOND IS THINNER.** Sites are
    profile-scoped, and the `prof:<id>` pseudo-library is built separately (it already
    omitted `deletedChannels`) **and only `if (pv.length)`** — so a child with approved
    sites and no personal videos would have synced NOTHING, silently, while every local
    screen looked right. Both branches carry the collection now; guard-pinned.
  - Deletion is a **tombstone written FIRST** (`meta['siteDel:<scope>']`, max-merge, strict
    outlives, **tie = deleted**) — the v1.0.36 lesson: absence alone is re-added by any
    peer that has not pulled. `purgeProfile`'s `metaKeys` loop was filtered to `lib:`
    scopes and would have stranded these; fixed.
  - **SCREEN TIME, or the browser is a hole in it**: `armScheduledLock()` on site open;
    **`showLockedScreen` closes the viewer BEFORE `nav.reset('locked')`** (a native overlay
    would otherwise hide the lock while the child kept browsing); taps inside a native
    WebView never reach `window`, so the plugin emits a throttled `webActivity` that feeds
    `idleLastInputAt`; `tickIdleSleep` counts `siteViewerOpen`. There is deliberately NO
    "עדיין צופים?" prompt for a site — it lives inside `#player-wrap`, under the WebView —
    so the idle path just closes the viewer and hands control back to the app.
  - `sitesEnabled` is per-profile and synced, **ON unless written** (tie → off). The
    launcher shows only when it is on AND at least one shortcut exists (v1.0.21), and never
    on TV — a remote cannot drive an arbitrary website. `refreshSitesLauncher` RE-READS
    rather than trusting a cache: measured in the browser, a peer's change was otherwise
    invisible until the profile was switched.
  - **THE VIEWER IS DEVICE-ONLY AND THE BROWSER SAYS SO** rather than half-working with an
    iframe. All the chrome is browser-verifiable; the viewer is a device-checklist item.
  - The links file is deliberately untouched (its promise is "no second parser, no second
    safety boundary"). 18 weblock unit tests + 8 Drive/snapshot tests + 13 wiring
    invariants; every guard proven red on a planted regression — and the first three fired
    on their own COMMENTS, so the Java guards read comment-stripped source.

- v1.0.54 — **A FULLSCREEN VIDEO PLAYS LANDSCAPE, ALWAYS** (user request, phone report:
  with the system rotation lock on — the common phone default — fullscreen played
  PORTRAIT. Browsing not rotating on that phone is the SAME system lock and is left
  alone deliberately: the app has rotated freely since v1.0.2, and fighting the system
  outside the player would be a regression, not a feature). Decision 2026-08-25: every
  handheld device, phone and tablet alike — all content is 16:9 long-form (Shorts are
  excluded by design), so landscape is always the video's shape. A TV is excluded (no
  sensor, landscape by construction; pure helper answers null and nothing is touched).
  - **The WebView cannot override the system rotation lock; only the ACTIVITY can** —
    new `KidsNative.setOrientation`: `setRequestedOrientation(SENSOR_LANDSCAPE)` (both
    ways of holding the device) entering fullscreen, `UNSPECIFIED` (back to the system's
    own rule) leaving it — exactly what YouTube itself does. The manifest's
    `configChanges` already includes `orientation|screenSize`, so the rotation resizes
    the live WebView without recreating the activity mid-video.
  - **ONE hook covers every door**: the existing `fullscreenchange` listener (both vendor
    names) — the tile tap's auto-fullscreen, ⛶, hardware back, and a video that ENDS.
    The decision is pure `playerlogic.fullscreenOrientation({ fullscreen, tv })` →
    `'landscape' | 'auto' | null`.
  - ⚠️ **THE 'auto' RESTORE RUNS BEFORE THE WATCH GUARD, and that ORDER is the
    invariant** (index-pinned in the handler): `leaveWatch` (a video that ended) exits
    fullscreen and then navigates away, so a restore gated on `nav.isActive('watch')`
    would leave the WHOLE APP stuck sideways after every finished video, on every
    rotation-locked phone.
  - Exiting on a rotation-locked phone lands back in portrait — the system's rule, like
    every other app. Both java copies carry the method (parity-pinned: SENSOR_LANDSCAPE,
    UNSPECIFIED, runOnUiThread); `platform.setOrientation` is bridge-gated and never
    throws (browser dev = silent no-op; embedded panes deny fullscreen anyway, so the
    visible behavior is a device-checklist item). Java proven to COMPILE (debug apk
    built) — the text-parity tests cannot see a syntax error. 1 unit + 1 invariants test
    + the reshaped v1.0.43 pin, every guard proven red on a planted regression (5).
- v1.0.53 — **THE FULLSCREEN PLAYER SAYS WHAT IS PLAYING** (user request: like YouTube —
  tap the screen and see the video's name, and beneath it the channel it comes from).
  Two user decisions shaped it (2026-08-19): **FULLSCREEN ONLY** — everywhere else the
  title already sits under the player (`.watch-title`, F5) and covering the video twice
  buys nothing — and **logo + name** for the channel line (the avatar bytes are already
  cached device-side since v1.0.32; a child who cannot read gets more from the picture).
  - `#player-topbar` lives INSIDE `#player-wrap` (the fullscreen element), fades with
    `.hud-on`, and is `pointer-events:none` ALWAYS — the HUD-container invariant. The
    visibility gate is CSS-only: BOTH vendor fullscreen pseudo-classes + `.hud-on`. A
    bare `.hud-on` rule is banned by the invariants test — it would show the overlay in
    the small player too, against the decision.
  - **Driven from `openWatch`/`setWatchTitle`, never from player.js**: openWatch runs on
    every open AND every video→video switch — including the YouTube reuse path, which
    never re-runs setupHud — and the async oEmbed title fallback already carries the
    stale-fetch guard both titles need (`setBoth`). player.js touching `np-title` is
    invariant-banned.
  - **Pure `playerlogic.nowPlayingChannel(rec, folders)`** decides the channel line: the
    family's OWN folder title first (`ch:`/`grp:` folders both carry `channelId`), then
    `srcChannelTitle`, else NO line ("במידה והוא חלק מערוץ" — the user's own condition).
    **No name ⇒ no line, even with an id**: an unlabeled logo tells the child nothing.
    A playlist video names its OWNER (the v1.0.26 channelId rule); the `pl:` folder can
    never match because its channelId slot holds the playlist id, not a UC id.
  - **The logo rides the v1.0.32 byte cache** (`mountChannelLogo`): `dataset.logoChannel`
    + `planLogoDelivery` keep a slow video-A fetch out of video B's overlay, and
    `setWatchChannel` empties the host AND deletes the dataset before every mount (the
    leak guard, test-pinned). CSS `.np-logo-host:empty { display:none }` hides the circle
    until real bytes paint — late IDB/network delivery un-hides it by re-mounting.
  - Verified in the browser: both titles mirror and update through the REUSE path
    (Baby Shark → Number song, channel line followed), opacity 0 outside fullscreen, and
    `elementFromPoint` over the overlay area answers `tap-shield` — hit-transparency
    proven, not assumed. The overlay VISIBLE in real fullscreen is a device-checklist
    item (embedded panes deny fullscreen). 3 unit tests + 1 invariants test, every guard
    proven red on a planted regression (5 plants).
- v1.0.52 — **LANDSCAPE CAN FINALLY SCROLL THE WATCH PAGE** (field report, the THIRD scroll
  fix: "מסך מאוזן, יוצאים ממסך מלא, אי אפשר לגלול מטה"). v1.0.50 made the document able to
  grow and v1.0.51 landed the fullscreen exit at the top — and the report came back anyway,
  because in LANDSCAPE the player (64vh tall, centered) IS most of the screen, and the
  `.tap-shield` covering it said `touch-action: none`: the surface a finger naturally swipes
  scrolled NOTHING (portrait never showed it — the player is ~35% there and the grid below
  is the natural swipe area). Worse, the swipe's pointerup on the shield read as a TAP —
  no movement threshold existed — so a center release PAUSED the video mid-attempt.
  - **The shield is `touch-action: pan-y` now**: vertical swipes over the player scroll the
    page; taps/double-taps stay with the shield (a pan the browser claims ends in
    pointercancel, which can never reach `onTap`). In fullscreen nothing is scrollable, so
    behaviour there is unchanged.
  - **A tap is a press that did not move** — pure `playerlogic.isTapGesture` (`TAP_SLOP_PX`
    14, Euclidean, not per-axis: a diagonal must not slip through), consulted FIRST in
    `onTap`. Missing coordinates fail OPEN (an odd WebView must not lose every tap; a
    wrongly accepted tap is just the old status quo). Kills the horizontal-swipe and
    in-fullscreen-swipe pause class too.
  - **The child's finger disarms the v1.0.51 pin**: the pin exists to defeat the WebView's
    PROGRAMMATIC scroll restore, which arrives with no pointer event — but for 700ms it
    also snapped the child's own scroll back to the top ("I swipe and it bounces back").
    Any `pointerdown` (window, capture, passive) zeroes the window; every gesture that can
    trigger the exit itself (⛶, system back) completes before `fullscreenchange` fires, so
    a pointerdown seen while pinned is always a NEW, deliberate gesture.
  - **Fixed overlays got the .tour-wrap treatment** — every VIEW grows with its content
    (v1.0.50) but `position:fixed` cannot: a `.modal` card taller than a short landscape
    viewport was clipped at BOTH ends by the flex centering, buttons unreachable. `.modal`
    scrolls (`overflow-y:auto`, `overscroll-behavior:contain`, 14px padding), the card
    centers by `margin:auto`, the scrim went `position:fixed` so scrolling never uncovers
    the page behind. `.preview-bubble` is height-capped (`100dvh`-based) with
    `overflow-y:auto`, its children `flex: 0 0 auto` so the video is not squished instead.
  - Verified in the browser at 1280×800, 767×500 and 500×767 against the LIVE player: the
    shield computes `pan-y`; tap toggles play, vertical/horizontal swipes never pause,
    double-tap still seeks +10; a 613px modal on a 500px viewport keeps its top visible and
    scrolls to its buttons; every screen (home/folder/watch/pin/parent×3/profiles/search/
    guide) either fits or scrolls fully in BOTH orientations. Gesture-level pan and the
    on-device fullscreen exit remain device-checklist items (docs/TESTING.md). 5 unit tests
    + 2 config pins + 2 invariants tests, every guard proven red on a planted regression
    (8 plants).
- v1.0.43 — **LEAVING FULLSCREEN LANDS ON THE TOP OF THE WATCH PAGE** (user request). Exiting
  fullscreen is NOT a navigation: `nav.handleBack` answers `'exit-fullscreen'` and returns,
  and the HUD's ⛶ does the same — so nothing ever scrolled, and the child came back to
  wherever they had scrolled to, usually the under-player grid with the small player
  off-screen above. `nav.go` has guaranteed a top landing since the F4 fix; this is the one
  way out that never goes through nav.
  - The scroll runs **TWICE, and both are load-bearing**: immediately, because
    `requestAnimationFrame` callbacks are **SUSPENDED while the document is hidden**
    (measured — fullscreen exiting as the app backgrounds would otherwise leave the page
    scrolled), and again after `nav.transition`'s proven double rAF, because the reflow as
    the element leaves fullscreen lands after an immediate scroll and would undo it.
  - `nav.isActive('watch')` is checked at event time AND inside the deferred callback:
    `leaveWatch` (a video that ENDED) exits fullscreen and then `nav.back()`s into the
    folder, restoring its scroll — a late scroll-to-top would drop the child at the top of a
    folder they were half-way down. Verified in the browser: scrolled to 280 → exit →
    top; and a LATE event after the navigation left the folder's position alone.
  - Both vendor event names are bound (older WebViews fire only `webkitfullscreenchange`).
  - **v1.0.51: the double rAF was NOT enough on device** — Android's WebView RESTORES the
    pre-fullscreen scroll offset as the native custom view tears down, after both rAFs.
    A `scroll` listener now PINS the top for `FS_EXIT_PIN_MS` (700ms) after the exit
    (same three guards: window expired / re-entered fullscreen / left the watch view).
    Never fix this class of race with a longer timer — the pin reacts to the restore
    whenever it lands. See docs/V1045.md §18.

- v1.0.44 — **THE SHEET SUNSET IS DELETED, a month before its deadline** (user request). The
  v1.0.38 migration's whole job was one final read of the family's sources sheet plus the
  deletion of that file; `test/sunset.test.mjs` carried the seven-step checklist and all of it
  is done. What that removes from the app: the **only** Google Sheets call and the **only**
  HTTP DELETE it ever made — both now banned by an invariant, because either one coming back
  would also bring back a Google capability the app does not need.
  - **DEVIATION FROM MY OWN CHECKLIST, deliberate**: step 4 said to delete
    `migrate.planMigration`'s `legacySheetMigrated` along with `sheetUrl`/`sheetHash`. It has a
    LIVE consumer — `sync2`'s quarantine reads it to route a legacy family's unknown keys to
    `'pending'` instead of resurrecting videos they deleted in the pre-overhaul app. `sheetUrl`
    had to go (nothing clears it once the sunset is gone) and `sheetHash` was already
    vestigial; the flag stays, and does not depend on a sheet existing.
  - `sunset:<pid>` meta rows are left behind on devices that ran the migration. Deliberate: a
    dataver step to sweep a few dead bytes per profile is more machinery than the tidiness is
    worth, and nothing reads them.
  - ⚠️ **THE EARLY REMOVAL'S COST, stated because it is real**: a family that never launched
    v1.0.38–v1.0.43 three times will now never have its sheet read. The failure mode is NOT
    destruction — with the migration gone nothing deletes their sheet either, so the file
    stays in their Drive and its rows can be re-imported through the links-file paste. What
    they lose is the automatic fold of rows the sync had not already stored.

## Verification workflow

**Full guide: [docs/TESTING.md](docs/TESTING.md)** — including what a green suite does NOT
prove, and the device checklist. The short version:

1. `npm test` after any logic change.
2. Browser (`npm run serve`): full UI flows; IndexedDB migration works in-browser; sync runs against
   the real sheet through `/__proxy`. Escape = hardware-back stand-in. Fullscreen is DENIED in
   embedded panes — not an app bug.
3. Device (`npm run apk` → the `.dev` app): back button, native fullscreen, keep-awake,
   share-from-YouTube, Drive sign-in, updater. NEVER install a debug build over the release app.

## Configuration — one file

[www/js/links.js](www/js/links.js) (`LINKS`) is the SINGLE place for every external
address: donation links (`donate.paybox` / `donate.paypal` — empty string = method not
offered, both empty = donation block hidden), developer contact mail + cc + subject,
the public site (GitHub Pages from `docs/`, used by Google OAuth verification AND the
About tab's privacy button), and `updateRepo` for the updater. `donate.js`, `update.js`
(`UPDATE_REPO`) and `app.js` all read from it — never hardcode an address again; a test
pins that the consumers follow the config and that every address is well-formed.

## Current state pointers

- All 14 overhaul features are implemented (see git log stages 0-7 + fix commits).
- v1.0.55 — **THE CODE KEYPAD IS SILENT, AND THE CODE CAN BE TYPED** (user request: the
  child watches the parent enter the code, so no key may change color or stand out when
  pressed; and on TV the remote's digit buttons should type it directly).
  - **NO pressed feedback on `.key`, deliberately** — the `.key:active` rule is DELETED
    and invariant-banned (`:hover` too). The ONLY feedback is the dots row, which says
    how many digits, never which; `-webkit-tap-highlight-color` was already transparent
    globally. This is a privacy rule, not styling drift — never re-add it.
  - **Typed digits ride the SAME `onKey` pipeline** as taps. Pure `plan.pinKeyAction`
    maps `e.key` (top row AND numpad both arrive as '0'-'9' — that is why it reads
    `e.key`, never `e.code`), Backspace/Delete → ⌫, and refuses everything else so
    Enter stays with the D-pad manager (it activates the focused control — accepting it
    would double-type) and Escape stays the hardware-back stand-in. The listener is
    gated on `nav.isActive('pin')` AND `!isModalOpen()` — the recovery flow stacks
    confirm dialogs over the PIN screen, and digits must not leak into the buffer
    behind them — and never consumes out of a text field.
  - **The on-screen pad STAYS on TV** (user decision 2026-08-28): many Android TV
    remotes carry no digit buttons at all, and hiding the pad would lock those parents
    out of the parent screen forever. The D-pad focus ring on the pad therefore stays
    too (a remote cannot walk an invisible pad) — typing is how a TV parent enters the
    code without the child seeing which keys light up.
  1 unit test + 1 invariants test, every guard proven red on a planted regression.
- v1.0.55 — **THE BREAK CAN LOCK THE WHOLE TABLET** (user request: in the scheduled-lock
  settings the parent chooses whether the child may leave to OTHER APPS while the app is
  locked — today's behaviour — or the whole tablet locks until the break ends, and only
  a parent with the code can exit the app or cancel the wait).
  - **`lockTablet` — per-profile, SYNCED, OFF unless written**: a family that never opens
    the settings keeps today's behaviour exactly. Tie → true (`settings.SAFE_ON_TIE`, the
    exitLock direction — containment errs strict); junk reads as OFF (the exitLockOn
    `=== true` precedent — a corrupted value must never lock a tablet nobody locked).
  - **The mechanism is the kiosk's own OS screen pinning**, and pure
    `plan.lockScreenContainment({ kiosk, lockTablet })` is the ONE place that knows how
    the two settings interact: `hideExit` (the kiosk hides the door entirely — the
    v1.0.31 rule, unchanged), `gateExit` (the full lock keeps the door VISIBLE but behind
    the parent code), `pinTask` (pin while the break screen shows — placed AFTER
    showLockedScreen's parent-screen guard, so the OS pinning ceremony never runs over a
    parent mid-configuration), `unpinOnClear` (release when the break ends — **NEVER
    under the kiosk**, the v1.0.36 rule: a kiosk session stays pinned).
  - **THE RELEASE FOLLOWS OWNERSHIP, NEVER A RE-READ OF THE TOGGLE** (`breakPinHeld`,
    process-local, set only by a SUCCESSFUL native pin): the lockTablet setting can flip
    mid-break — settings sync — and a release gated on the setting stranded the pin for
    good when a parent toggled it off during a break (review finding). `clearScheduledLock`
    releases when the break HOLDS the pin AND pure `unpinOnClear` (= the kiosk veto,
    v1.0.36: a kiosk session stays pinned) allows it; the flag then always drops — under a
    kiosk veto the pin's ownership passes to the kiosk. The pin-release points (amends
    v1.0.36's "exactly three"): the code-gated exits — **one shared `pinGatedExit`
    ceremony** (code → unpin → exit; askExit and the break door are its ONLY two callers,
    count-pinned) — the settings toggle, the native installer, and `clearScheduledLock`.
  - **EVERY teardown goes through `clearScheduledLock`, including phase-'off'** (review
    finding): a parent zeroing `lockAfterMin` on another device syncs here, and
    `evalScheduledLock` answers 'off' BEFORE it ever reads `lockedUntil` (test-pinned) —
    the old bare `leaveLockedScreen()` left the tablet OS-pinned with a stale `until`
    stamp that would re-lock the child the moment the feature was ever re-enabled.
  - **The tick RE-APPLIES containment every 5s while the break screen is up**
    (`refreshLockContainment` — exit-door visibility AND the pin, one helper over ONE
    settings read via `settings.getSettings` + `breakContainment`, idempotent, gated
    natively by v1.0.36's `inLockTask`), for two measured reasons: the hold-back+recents
    gesture unpins WITHOUT backgrounding the app, so the kiosk's resume re-arm never
    fires and the tick is the only chance; and the settings SYNC, so a parent flipping
    them on another device mid-break otherwise leaves a STALE exit door until the next
    break — found in the browser, not by reasoning. **A code screen stacked over the lock
    keeps the re-assert alive** (review finding): showLockedScreen bails on its pin-view
    guard, so without the tick's `pin`+`breakPinHeld` branch a child could tap 🚪, leave
    the code screen up, gesture-unpin and walk out for the rest of the break — while a
    parent-gate PIN with no break pin held still never gets the OS ceremony.
  - **Two code-gated doors on the break screen** (user decision 2026-08-28), both
    STACKED, never `replace` (review finding: replace made CANCEL land on the gallery
    until the next tick — a spammable hatch): 'פתיחה להורים' (code → cancels the break)
    and '🚪 יציאה מהאפליקציה' — FREE when only the app locks (today's families keep
    their exit), `pinGatedExit` when the tablet locks — **and the break keeps RUNNING
    for the child**: the `:until` stamp persists, so reopening the app lands back on the
    lock. The door reads the FULL containment AT TAP TIME and SELF-HEALS under the kiosk
    (re-hide, no exit) — a tap beating the 5s refresh after a remote kiosk-flip must not
    exit through a stale button.
  - ⚠️ Known bounds, stated in the settings hint: unpinning can raise the DEVICE's own
    lock screen ("ask for PIN before unpinning", a system setting the app cannot read —
    the askExit consequence, except here it can land with nobody present when the break
    expires by itself); a REBOOT escapes any screen pinning (Android — the lock
    re-engages when the app reopens, the same bound the kiosk always had); and turning
    the toggle OFF mid-break deliberately does NOT unpin (strict direction) — the pin
    releases at break end or through the code-gated exit.
  - **THE REVIEW PASS IS PART OF THE RELEASE** (8 finder angles + verification over the
    full diff; every fix below is guard-pinned and its guard proven red):
    - Two GLOBAL-REGEX plant-reverts had corrupted UNRELATED lines and shipped green —
      `refreshDonateUi` gained a `contain.hideExit` free variable (a swallowed
      ReferenceError that killed the help block + the 30-day donate nudge forever) and
      `enterParent` gained `|| isModalOpen()` (a CORRECT code entered while an update
      prompt resolved mid-await was silently eaten, buffer consumed). Both reverted;
      an invariant now pins that enterParent never consults isModalOpen. LESSON: revert
      a planted regression with git restore or an anchored whole-file substitution,
      NEVER a line-global regex — and re-read the full diff after any plant cycle.
    - The first ordering guard anchored `indexOf` on a COMMENT (the v1.0.45 comment
      names `nav.reset('locked')` before the call does) and the release guard's
      `/unlockTask/` was satisfied by a comment — both vacuous, the exact trap
      TESTING.md names. The lock guards now read COMMENT-STRIPPED source (`CODE`)
      through anchored `fnSlice` (a rename fails as "lost the anchor", never as a
      phantom regression).
    - A held remote digit (~30/s auto-repeat, the dpad.js lesson) could fill BOTH setup
      steps and silently mint '7777' as the family code — `e.repeat` is refused.
    - The stale-door paint (containment resolved AFTER `nav.reset`), the phase-'off'
      teardown, the pin-over-code-screen suspension, and the mid-break toggle-off
      stranding — all above, each with its own guard.
  1 unit + 1 settings-tie + 1 invariants test (10 wiring halves), plus getSettings and
  evalScheduledLock-off pins; across both v1.0.55 features every guard was proven red
  on a planted regression (26 plants total, incl. the review pass).
- v1.0.40 — **⭐ מועדפים: THE CHILD'S OWN MARK** (user request 2026-08-11: any video the child
  taps ⭐ on appears in its own folder at the top of the home, IN ADDITION to where it lives,
  and is never deleted automatically; a second tap removes it).
  - **IT ALSO FIXES v1.0.39's WEAKEST POINT.** The window's automatic belt was `posSec`, and
    a video watched to the END clears its position — so the most-rewatched video carried no
    signal at all. A star is a STATEMENT, not a guess, and it is now the strongest member of
    `protectedWindowKeys`.
  - **`favAt` + `favOffAt`, AN LWW-ELEMENT SET** (`plan.favActive`, the `db.denyActive`
    pattern). A removal is an EVENT, never a cleared field: with a single `favAt`, un-starring
    on the tablet would be undone by the phone's stale copy and the video would walk back
    into ⭐. Later event wins; a TIE is NOT a favourite (a star the child taps again is a
    shrug, a video that refuses to leave is the app disobeying them). `mergeFavState` is
    max-per-field, so it is commutative and idempotent.
  - **TWO FUNCTIONS WOULD HAVE DROPPED IT IN SILENCE**, and the feature would have looked
    device-local: `drive.serializeStateEntry` was an if/return chain ("whichever field
    wins"), so a star on an already-opened video — i.e. almost every one — never reached the
    document; and `mergeAppliedState` returned `null` unless the REMOTE carried an
    `unwrappedAt`, so a favourite-only entry was discarded on pull. Both now carry the
    favourite half, and the fold preserves the local position AND a local `giftRank`.
  - **NO NEW INDEX AND NO `DB_VERSION` BUMP**: the ⭐ folder is derived from the profile's
    state map, which `loadGiftStates` already holds in memory for every render. `db.setFavourite`
    is a read-modify-write on ONE row so it cannot disturb the gift/unwrap/resume fields.
  - **ORDER IS `favAt` ASCENDING — a new star is APPENDED** (the user's decision). A
    5-year-old navigates by POSITION, not by title; newest-first would move every video they
    already know each time they add one.
  - ⭐ is pushed SECOND in `buildFolders`, right after 🎁, and hidden at zero (a tile that
    opens an empty grid is the v1.0.21 bug). Both `pageAnyFolder` AND `nextAfter` learn the
    kind — the existing invariant that they cover the same set now includes `'fav'`, so the
    chain can never disagree with the grid. ⭐ IS chained (unlike 🎁): watching favourites
    one after another is the point of the folder.
  - The ⭐ pager's self-heal clears only the FAVOURITE fields. The gift folder may delete the
    whole state row (a rank is its whole point); doing that here would erase `unwrappedAt`
    and RE-GIFT a video the child already opened.
  - The button lives in `.watch-top` next to 🏠, **OUTSIDE `player-wrap`** — the HUD's tap
    model (centre tap = pause, double tap = seek) has been broken more than once, and a real
    `<button>` there is also what the TV remote reaches. No PIN and no confirm: it is not
    destructive in either direction.
  - **A SIBLING'S STAR PROTECTS TOO** (`protectedWindowKeys({ statesByProfile })` +
    `db.loadVideoStates`): on a legacy shared library one child's window must never prune the
    other child's favourite — the same cross-profile rule `db.deleteVideoStates` follows.
  - ⚠️ **NO CAP, by the user's decision** (2026-08-11) after the consequence was stated: a
    child who stars a great many videos narrows what the rolling window can ever propose. A
    channel whose whole over-window set is starred simply produces no notice, which is the
    honest outcome — there is nothing to offer.
  - **THE FOLDER ART** (user request; corrected in v1.0.42 — I had it backwards). **⭐ STAYS
    THE FAVOURITES FOLDER'S MARK**: a star IS the universal "favourite" sign and was never
    what collided. The hand-authored SVG scene belongs to the LOOSE-SINGLES folder
    ("סרטונים נוספים"), which is what used to wear that star — a mixed-bag folder gets a
    mixed-bag picture (rainbow, rocket, horse, two children), with 🎬 as its fallback. Two constraints decided the drawing and the first draft broke both: it renders in a
    104px circle (72px under 560px), so a shape must be ~35 of 120 units to read at all (the
    draft's 22-unit faces came out ~7px, i.e. mud); and the circular clip cuts anything past
    ~52 units from the centre (the draft's sun and second child were sliced). `mountFolderArt`
    keeps the emoji as an `onerror` FALLBACK — a stale WebView cache must degrade to ⭐, never
    to an empty circle. An invariants test pins that the asset SHIPS, that it is
    self-contained (no xlink/image/remote url/font/script — the app runs from file://), and
    that the fallback exists.
  - **⭐ IS A VIEW THE CHILD CAN EMPTY FROM INSIDE IT**, which nothing else in the app can do:
    un-starring the video they are watching removes it from the very list the under-player
    grid is paging, and with one favourite that left an EMPTY grid and then an empty folder
    screen. `renderWatchGrid` falls back to where the video actually LIVES
    (`homeFolderId || folderId`) when ⭐ runs dry — the same fix 🎁 needed in v1.0.21, for the
    same reason (a gift leaves 🎁 the instant it is unwrapped). Verified in the browser: the
    grid went 1 → 3 tiles (the channel) instead of 1 → 0.
  - **TAP → FULLSCREEN IS NOW PINNED** (the v1.0.2 rule had no test for 38 releases). Every
    feature since has added lines to `openWatch` and to the tile handler, and ONE `await` in
    front of either silently costs the child fullscreen — a symptom node cannot see. The guard
    checks the tile handler is neither `async` nor awaiting, and that nothing is awaited
    between `openWatch`'s entry and `enterPlayerFullscreen()`. Measured with a REAL tap in the
    browser: the request reaches `#player-wrap` with `navigator.userActivation.isActive` TRUE.
  - **TV AUDIT** (v1.0.40): the ⭐ makes `.watch-top` a three-button row; verified in `tv=1`
    that all three are real, visible `<button>`s, that the remote reaches the star (up from
    the player, then left), and that `html.tv button:focus` covers it. ⚠️ WHILE AUDITING,
    `getComputedStyle` reported `outline-style: none` on ALL THREE — including two untouched
    buttons. That was **`document.hasFocus() === false`** in a background pane, so `:focus`
    matched nothing: an artifact, not a bug (the same class as the preview browser's fake
    image failures, v1.0.24). Verify a focus ring only in a pane that holds focus.
  - Verified end-to-end in the browser: ☆ → ⭐ → ☆ → ⭐ with the stored LWW timestamps, the
    home ordering 🎁 → ⭐ → 📺, the video present in BOTH ⭐ and its channel folder, and a
    window of 1 over 8 videos proposing seven — never the starred one. 8 unit tests + 4
    wiring invariants, every guard proven red on a planted regression (one of them caught
    VACUOUS on its first plant and sharpened).
- v1.0.39 — **THE ROLLING WINDOW: the library stops growing forever, and NOTHING is ever
  deleted without the parent answering** (user request 2026-08-09: "I want to stay up to
  date with the newest videos" → their own conditions: *tell me which channel, let me mark
  what not to delete, or wipe the channel and keep only new ones*).
  - **THE FRAMING CORRECTION THAT CAME FIRST, and it was measured**: the per-channel cap
    does NOT block new uploads. A folder at 500 — or at 3000 — accepts fresh RSS entries
    (5 offered, 5 imported). The ceiling that eventually stops new videos is
    `MAX_ITEMS_TOTAL`, and it stops them **for every channel at once**. So this feature
    bounds GROWTH; it is not a fix for "new videos do not arrive".
  - **`keepNewest` is per-profile, SYNCED, and 0 (OFF) unless written.** The opposite
    default to `screenOffAfterMin`, deliberately: it is the only setting in the app that
    deletes the CHILD's content, so it may never arrive with an update. Pure
    `plan.keepNewestPerChannel` reads every unusable value — including a window below the
    10 minimum — as OFF: a mistyped `1` must not propose emptying a folder.
  - **THE SYNC NEVER DELETES FOR THE WINDOW.** `plan.planChannelWindow` PROPOSES (live
    records only — pending/rejected are parked and belong to the approval queue and its
    30-day purge), the מקורות tab NAMES the channels that are over, and the only code that
    deletes sits behind a `confirmKid`. An invariants test bans any other module from even
    mentioning `planChannelWindow` or `deleteVideosWithTombstones`.
  - The review reuses `view-pick` with the MIRRORED default: rows arrive **unticked**
    (they are the ones proposed for deletion; a tick means "keep forever"), where the
    approval picker starts all-ticked. Two answers: delete those over the window, or
    `pick-alt` — delete every video of the channel and let RSS repopulate it ("only new
    from now on"; the backfill is already finished for a subscribed channel).
    `pickHandlers.keepOpen` exists because a CANCELLED confirm must leave the parent on the
    list with live buttons — the shared wiring nulls the handlers and navigates back.
  - **`keepForever` is GROW-ONLY through `normalize.mergeVideoRecord`** (`s.keepForever ||
    l.keepForever`). `out = {...s}` alone loses it whenever the other copy wins — a peer
    with an older `addedAt` becomes the survivor, and the fresh sync candidate carries no
    flag — and the failure mode is a protected favourite quietly becoming deletable.
  - The prune uses **`db.deleteVideosWithTombstones`** (`reason: 'window-prune'`), chunked.
    A tombstone is NOT optional: a raw delete is pure absence and every Drive merge is a
    union, so a peer would re-push every pruned video (the v1.0.36 lesson). Consequence to
    state out loud, and the confirm does: a pruned video returns only by re-adding the
    channel (`app.offerDeniedRestore`, v1.0.37).
  - **THREE DEFECTS THE BROWSER CAUGHT AND REASONING DID NOT** — all three would have
    shipped green:
    1. `giftStates` is a **Map**, and the first version read it with `Object.entries`, so
       the child-side protection matched NOBODY.
    2. **`unwrappedAt` IS NOT A WATCH SIGNAL.** `planGifts`' baseline stamps it on every
       live record that did not become a gift, so after one sync nearly the whole library
       carries it — trusting it made the feature a measured no-op (a 60-video channel 40
       over its window proposed ZERO). The app has no play counter; `posSec` (resume) is
       the only honest signal, so **the parent's ticks are the real protection**.
    3. `pick-alt` deleted videos the parent had ALREADY marked keep-forever — a marked
       video is not proposed, so it never appears in the list and cannot be re-ticked.
       `allLive` now excludes `keepForever`.
  - **THE PROPOSAL IS RE-READ AT COMMIT TIME.** It is computed when the review OPENS, and a
    sync, a Drive pull or the parent acting elsewhere can move a video in between (approved,
    rejected, protected, already gone). Writing a `window-prune` tombstone for something
    that is no longer a prunable live record would permanently deny a video this dialog
    never asked about; the toast reports what was ACTUALLY removed, not the pre-confirm
    intent.
  - `keepForever` also travels through the SNAPSHOT: the export carries full records, and
    the import (which builds an explicit record) used to drop it, so a restore silently
    unprotected every favourite — the same class as the `srcChannel*` fields that function
    already carries for exactly that reason. It stays SPARSE (never written as `false`).
  - `settings.SAFE_ON_TIE_MAX` — a numeric tie-break for `keepNewest`: on an exact `at`
    collision the LARGER window wins, because the generic fallback orders by STRING and
    would prefer `"9"` over `"200"`. Too large keeps videos nobody wanted; too small
    proposes deleting videos the child watches (the resolveCuration asymmetry).
  - ⚠️ KNOWN CONSEQUENCE, not a bug: on a LEGACY shared library (`lib:<hash>`, several
    profiles on one sheet-derived scope) the setting is per-child but the CONTENT is shared,
    so one child's window prunes the shared folder for the siblings too. The settings label
    names the child (`keep-newest-owner`) and every deletion is reviewed per channel, so
    nothing happens unseen — but the effect crosses profiles.
  - **THE ADVERSARIAL PASS FOUND FIVE MORE, and the first one was severe** (all fixed,
    all pinned):
    1. **ORPHAN GIFT STATE JAMS 🎁 FOREVER.** `planGifts` counts `outstanding` straight out
       of `profileVideoState` — `giftRank && !unwrappedAt`, records or no records — and stops
       gifting at `outstanding >= baseline`. Pruning a handful of UN-OPENED gifts therefore
       meant the child never received another one, and `planGiftRunawayRepair` cannot rescue
       it (it no-ops below its 60-record floor). The 🎁 tile counts the same index, so the
       orphans also promised a folder that resolved to nothing, and `serializeStateEntry`
       would have carried them in the Drive doc forever — in a feature whose purpose is
       bounding growth. `db.deleteVideoStates` now clears them for **every profile that reads
       the library**, not just the active one (a legacy shared scope jams a sibling too).
    2. **`pick-alt` deleted the `posSec`-protected half** — the exact twin of the
       keep-forever bug: protected ⇒ never proposed ⇒ never rendered ⇒ impossible to tick.
       ONE `guarded` set now gates the proposal AND the wipe pool.
    3. **`SAFE_ON_TIE_MAX` turned an explicit OFF into ON**: 0 is not a small window, it is
       off, so it wins the tie before the max rule.
    4. **A throw inside `commit` was a silent dead end** — `settled` was released only on a
       cancelled confirm, so any failed write left both buttons inert with no message.
       try/catch releases it and says so.
    5. **The review could be opened twice** (its prelude does two library reads before
       navigating): the second open repainted the list and replaced `pickHandlers`, and the
       `nav.go('pick')` then nulled the LIVE handler — a zombie screen with dead buttons.
       One-at-a-time guard.
    Plus the honesty fixes the feature's own rules demanded: pure `plan.pruneConfirmText`
    names the rows the parent could NOT see (`hidden`), says when the folder will empty and
    vanish from the child's home, and states the way back as **not guaranteed** (re-adding
    means remove-then-add, whose orphan sweep takes the channel's remaining records; the
    backfill re-arms only when no other library subscribes; a keyless install only sees the
    RSS window). The borrowed `view-pick` chrome is retargeted (🧺, "להשאיר הכול") instead of
    heading a deletion screen with a green ✅.
  - ⚠️ **`posSec` IS A WEAK BELT, and the reason is worth knowing**: a video watched to the
    END clears its position (`resumeSaveDecision` → 'clear'), so the most-rewatched video —
    the one the rationale is about — carries no signal at all. Only ABANDONED videos are
    belted. The app has no play counter; the parent's ticks are the protection.
  - Verified end-to-end in the browser through the real PIN gate: 60 live + window 20 → 40
    proposed → two ticked → confirm CANCELLED leaves 60 records, 0 marks and live buttons →
    confirmed leaves exactly 22 (20 newest + 2 marked), 38 `window-prune` tombstones, and
    the notice disappears. The wipe path verified to honour an earlier mark (28 of 30).
    20 unit tests + 11 wiring invariants, every guard proven red on a planted regression.
- v1.0.38 — **THE GOOGLE-SHEETS SOURCES LIST IS GONE** (user request). Full record:
  **[docs/V1038.md](docs/V1038.md)** — read it before touching `sunset`, `linksfile` or
  `libraryId`. The short version, because each line is an invariant elsewhere in this file:
  - The sheet was a SECOND SOURCE OF TRUTH (read every sync, DELETED what vanished from it,
    written back through a durable queue) — the root of fixes in v1.0.10/12/18/19/20/26/32/34.
    The sources were always in the database; removing it added **0 bytes** to the Drive doc.
    Doc COMPACTION (614→175 B/record) was deliberately left out: it is a one-way format
    change, and bundling it would make a sync regression impossible to attribute.
  - **The links file** ([linksfile.js](www/js/linksfile.js)) is the bulk door and the way a
    library moves between devices/accounts. It reuses the OLD SHEET'S ROW GRAMMAR as text, so
    there is no new parser and no second safety boundary (`parseCsv` → `parseSourceRows` →
    `classifySourceRow`) and a CSV pasted from an old spreadsheet still imports. Export writes
    CANONICAL links only — never a video's stored `srcUrl`, which can carry `&list=` and read
    back as a PLAYLIST — and only records no subscription reproduces (514 records → 4 lines,
    measured). Import has TWO doors (picker + paste; Android TV has no picker at all) and does
    NOT route through `addClassifiedRow`: that is one dialog per channel and one forced sync
    per video. Delivery is write-then-share (`EXTERNAL` is permission-free; the new native
    `shareFile` exists because `shareText` cannot attach a file).
  - **THE MIGRATION IS DELETABLE AND A DATED TEST SAYS WHEN** ([sunset.js](www/js/sunset.js),
    ⏳ **delete after 2026-09-10**; `test/sunset.test.mjs` fails on that date and carries the
    checklist). It runs between the pull and the sync in `entryRefresh` — NOT in `dataver`,
    which blocks boot behind a faded splash and means "run once" where this needs three
    attempts across launches. Its two irrecoverable-loss guards: a channel with a v1.0.36
    tombstone is NEVER re-subscribed by the final read (a sheet row has no timestamp and
    `putLibraryChannel` stamps a fresh one that would beat it), and `interpretSheetResponse`
    keeps every refusal because a wrong `[]` now forgets the sheet and then PERMANENTLY
    deletes a file full of rows. Exactly one `files.delete`, on a FILE id — the folder is
    never touched, because under `drive.file` we cannot prove it is empty.
  - Two latent bugs the removal exposed and fixed: the orphan sweep never ran for a sheet-less
    profile, and `profileSources` carried no entry without a `sheetUrl` (a restored migrated
    family would have landed on an empty home over a full database).
- v1.0.37 — **"הערוץ נוסף אבל אין בו סרטונים" WAS NEVER ABOUT THE CHANNEL** (@BARDAK613,
  the FIFTH report of this sentence; v1.0.28/29/31/32 each fixed a real resolution bug and
  none of them was this). **RESOLUTION IS FINE** — measured live on the reported channel:
  `channels.list?forHandle` → the right id, the DESKTOP scrape (`externalId`) → the right
  id, the MOBILE scrape (the RSS `href`, v1.0.32) → the right id, UULF → 97 long-form
  videos, RSS → 13. The zero came from `planMutations`, and it came out SILENT:
  - **THE CAPS WERE DEAD CONSTANTS.** `config.js` has exported `MAX_ITEMS_PER_CHANNEL` /
    `MAX_ITEMS_TOTAL` since the overhaul with **ZERO consumers** (proven by a sweep, now a
    test). The binding values were the literals `500`/`5000` written into each profile's
    `sources` row the day it was created — six copies across app.js, drive.js, share.js,
    sync2.js, migrate.js — so editing config.js changed nothing, no parent could raise the
    ceiling, and a library at 5000 dropped **every candidate of every new channel, forever**
    (measured: 98 real candidates in, `capped: 98`, 0 puts). A parent with 16 channels is
    plausibly there, which is why it "kept coming back and was never solved".
  - `plan.effectiveCaps(src)` is now the ONE source: **config is the FLOOR**, which is what
    heals the rows already frozen at 5000 without a migration; a stored value wins only when
    HIGHER (shrinking a family's library from a stale row is the same silent loss).
    `MAX_ITEMS_TOTAL` 5000 → **12000, on a measurement** (browser, real records:
    `loadMergeIndex` 114ms @5000 / 229ms @10000 / 468ms @20000, paid once per
    write-generation thanks to the v1.0.20 buildFolders cache; paging stayed FLAT at
    2.8→7.2ms because it is index-ranged).
  - **A DROP IS NOW ATTRIBUTED, AND A ZERO NAMES ITS OWN CAUSE.** `counts.capped`/`denied`
    were computed since the overhaul and thrown away by every caller, so "the library is
    full", "these videos were removed before" and "this channel genuinely has none"
    produced the IDENTICAL sentence. `planMutations` returns `drops.byChannel`,
    `syncLibrary` returns it, `importChannelAndAsk` passes it to `diagnoseEmptyChannel`,
    and `channelAddOutcome` names the ceiling (with the count and the way out) or the
    tombstones. A **PARTIAL** cap is reported too — "12 ממתינים" out of 98 is the same lie
    in miniature.
  - **ATTRIBUTION COUNTS UNIQUE KEYS, NOT DROP EVENTS**: one run offers the same video via
    the RSS window, the UULF backfill AND the playlists pass, so the first version told the
    parent "250 מהסרטונים שלו הוסרו" about a 98-video channel (measured). Attribution is
    keyed by BOTH `channelId` and the folder's source id — a playlist video keeps its OWNER
    in `channelId` (v1.0.26), so matching on channelId alone finds ZERO for a playlist,
    the exact shape of the pendingKeysOfChannel bug.
  - **A REMOVED BACKLOG HAS A WAY BACK** (`app.offerDeniedRestore`). A deny tombstone is
    revoked by exactly one thing — the SHEET re-adding the key (v1.0.10) — and a channel
    video has no sheet row, so one in-place delete or the 30-day purge of a rejected record
    (v1.0.26) made that channel unimportable FOREVER, on every device. It is never revoked
    automatically (a parent who removed three bad videos must not get them back for
    re-subscribing — the v1.0.23 rule): the parent is ASKED, with the count, while standing
    right there, which is the same explicit act the sheet re-add stands in for.
  - **LESSON, now a test**: a constant with no consumer is a lie. Both `MAX_ITEMS_*` are
    pinned to having a live importer, and the cap path is pinned against reading
    `src.maxItems*` again. 7 behavior tests + 4 wiring invariants; every guard proven red on
    a planted regression (the unique-key guard's first plant did not even apply — caught by
    re-checking, the vacuous-guard trap).
- v1.0.36 — **A DELETED CHANNEL FINALLY STAYS DELETED** (field report: "אני מסיר ערוץ
  והוא חוזר אחרי זמן מה", multi-device account). `libraryChannels` deletion was pure row
  ABSENCE — no tombstone anywhere — and every Drive merge is a UNION, so any peer (or any
  stale doc, including this device's own inside the 60s push-debounce window) silently
  re-subscribed the family to the channel the parent threw out. The exact disease
  `deletedProfiles` and the video deny-list already cured; channels never got the
  treatment.
  - **`deletedChannels` tombstones** ({channelId: deletedAt}, meta key `chDel:<lib>`),
    written INSIDE `db.deleteLibraryChannel` BEFORE the row delete (a crash in between
    must keep the intent). LATEST deletion wins the map merge (`drive.mergeDeletedChannels`
    — deliberately unlike profiles' min-merge: a channel CAN be re-added and deleted
    again). A row outlives the tombstone only when its own `updatedAt` is STRICTLY newer
    (`channelOutlivesTombstone`): a deliberate re-add (sheet row / in-app add / snapshot
    import / moveScope re-attach — all stamp fresh) wins; a TIE deletes (resurrection is
    the betrayal, re-hiding a re-add is a complaint — the resolveCuration rule).
  - The tombstones ride each library in the Drive doc (additive — an older app ignores
    them, and a doc WITHOUT the key filters nothing), `mergeDbFiles` filters the union
    against them, and `applyRemoteDoc` routes libraryChannels through pure
    `planChannelApply`: adopt the merged map FIRST, delete local losers WITHOUT
    restamping (the preserveTimestamp lesson — apply-side passes `tombstone:false`),
    and refuse to put a stale doc's rows. The pull path (`pullDrive`) applies the RAW
    remote doc, so the apply-side filter is load-bearing, not belt-and-braces.
  - `moveScope` passes `tombstone:false` (a move is not a parental deletion) and its
    re-put deliberately stamps fresh so re-attaching a sheet outranks old tombstones;
    `purgeProfile` deletes the `chDel:` meta key with the other per-library bookkeeping.
  - The sheet layer is unchanged: the queued-delete guard (v1.0.10) still blocks
    re-subscribe while the row-removal op is in flight, and a row STILL PRESENT in the
    sheet legitimately re-adds (presence is truth) — with a fresh stamp that beats the
    tombstone by design.
  - 8 behavior tests in gdrive.test.mjs (both merge orders, re-add, tie, older-app docs,
    idempotence, apply plan, serialization) + 2 wiring invariants, every guard proven
    red on a planted regression.
- v1.0.36 — **THE KIOSK PIN NEVER RELEASES MID-SESSION, AND THE UPDATER RUNS UNDER IT**
  (two field reports, same root: `stopLockTask()` raises the DEVICE keyguard on many
  devices — "lock device when unpinning" is a system setting the app can neither read
  nor change).
  - `applyExitLock` (profile activation, and now the resume re-arm) only ever PINS.
    Switching from a locked child to an unlocked sibling used to lock the whole TABLET
    mid-switch; now the session stays pinned and the unlocked profile keeps the exit
    button as its way out — containment errs STRICT, never loose, and unlocked→locked
    still pins immediately. The release points are exactly: the code-gated exits (ONE
    shared `pinGatedExit` ceremony — `askExit` and, since v1.0.55, the break screen's
    exit door; two callers, count-pinned), the settings toggle, the native installer —
    and since v1.0.55 the END OF A SCHEDULED BREAK (`clearScheduledLock`: the break's
    OWN pin only, `breakPinHeld` ownership + the `unpinOnClear` kiosk veto, so a kiosk
    session still never unpins mid-session).
  - Native `lockTask`/`unlockTask` are GATED on `getLockTaskModeState` (one
    `inLockTask()` gate): a redundant unpin keyguards the tablet; a redundant re-pin
    re-runs the pinning ceremony on some OEMs. `isTaskLocked` reads the same gate.
  - `installApk` unpins DEFENSIVELY on the SAME UI-thread hop that starts the installer
    — Android silently refuses new tasks over lock-task mode, so with the kiosk ON the
    update button did nothing. A cancelled install resumes into the `onAppResume`
    re-arm (safe on every resume precisely because `applyExitLock` never unpins).
  - Both java copies (android/ + native-reference/) carry the change; `invariants.test.mjs`
    pins all four halves, each proven red on a planted regression.
- v1.0.34 — **A SHEET-LESS PROFILE GOT ITS DOOR BACK** (user request: the sources tab
  showed a DEAD copy-link button over "אין רשימת מקורות"). When the active profile has no
  sheet, `#remote-copy` is replaced by `#remote-connect` (exactly one of the two, pure
  `plan.sourcesPanelActions`) which opens **the SAME wizard as profile creation**
  (`openSheetSetup(p, { fromParent: true })`) — create a new list / join a sibling's /
  **pick from the app-created lists found in Drive** (`sheetwrite.listAppSheets`, new).
  Invariants guard pins the routing, proven against a hand-rolled-putSources plant.
  - **PASTING AN EXTERNAL SHEET STAYED OUT, deliberately** (user decision 2026-08-07,
    after the v1.0.19 wall was explained): under `drive.file` a hand-made sheet cannot
    even be READ, and re-adding the `spreadsheets` scope brings Google's unverified-app
    scare screen back for every family. The Drive picker covers the honest cases —
    reinstall / second device of the same account — which the join-by-profile buttons
    cannot see.
  - **A FAILED LISTING IS NEVER AN EMPTY ONE** (`sheetwrite.interpretFileList`, the
    interpretSheetResponse/interpretDriveList doctrine): pretending emptiness would push
    a parent into creating a DUPLICATE family list. `ok:false` with a token shows "לא
    הצלחנו לבדוק"; `no-token` stays silent — the listing runs as SILENT enrichment when
    the wizard opens, and a family that skipped the Google connect must not get an
    uninvited sign-in dialog. A stale answer may not paint into a wizard that moved on
    (the logoTarget lesson), and dedupe is by `util.canonicalSheetKey`, never the raw
    URL — the same file joined via two URL forms must land in ONE `lib:` scope.
  - **FROM THE SOURCES TAB THE WIZARD IS PUSHED, NOT RESET, AND SKIPS ITS OWN PIN**
    (`wizardGated`): the parent crossed the real gate seconds ago, and a second code
    reads as broken. Back/skip return to the PARENT SCREEN (`onBack` returns false → nav
    pops; activating the profile there would kick the parent to the child's home for
    changing nothing); a successful connect still runs `finishSheetSetup` →
    `activateProfile` (the adoption sync needs its loading screen). At profile creation
    everything behaves exactly as before (reset + PIN).
- v1.0.34 — **THE SCREEN GOES DARK WHEN NOBODY IS THERE** (user request: a child falls
  asleep mid-video and the panel burns all night). After `screenOffAfterMin` minutes
  (per-profile, SYNCED; **default ON at 10** — an explicit 0 = never, the old behavior;
  ⚠️ the default changes every existing install and MUST ride the release notes) with no
  touch/remote key WHILE A VIDEO PLAYS: the "עדיין צופים? 👀" overlay shows for
  `SCREEN_OFF_PROMPT_SEC` (45s); unanswered → save position, pause IN PLACE (the v1.0.32
  order: save FIRST, never `stop()`), and keep-awake follows the pause down by itself
  (wake.js holds it only while playing). **The DEVICE's own display timeout is what turns
  the screen off** — an app cannot do that (device-admin is the wrong tool for a kids
  player) nor change the system timeout (WRITE_SETTINGS), so a tablet set to "never
  sleep" stays lit and the settings hint says so honestly.
  - Pure decisions, unit-pinned: `plan.screenOffMinutes` — never-written ⇒ DEFAULT
    (`Number(null) === 0` is the trap: the unset check must precede coercion or the
    default silently reads as "off"), explicit 0 ⇒ off, nonsense ⇒ default (the
    planRejectedPurge rule); `plan.evalIdleSleep` → 'off'|'counting'|'prompt'|'sleep',
    where `playing:false` is 'off' BY DESIGN — wake is not held while paused/outside the
    player, the OS already owns those, so "count only while playing" is the whole feature.
  - **THE ANSWERING TAP/KEY IS CONSUMED** (`onUserInput` stops propagation only while the
    prompt is up): on TV, OK would otherwise toggle pause and ←/→ would seek ±10s — "I'm
    here" must never scrub the video. Input = window-CAPTURE `pointerdown`+`keydown`, so
    no handler's stopPropagation can starve the timer; the prompt itself needs no handler
    of its own (any input anywhere answers it — the button is an affordance).
  - The overlay lives INSIDE `#player-wrap`, above the tap-shield (the autoplay-next
    rule: that is the element that goes fullscreen). Same behavior on TV (user decision
    2026-08-07): the pause lets the TV's own screensaver/sleep take over. A profile
    switch stamps fresh input so a sibling never inherits idle time. The invariants
    guard was proven against five planted regressions (order swap, dropped save,
    `stop()`, dropped keydown listener, overlay outside the wrap).
- v1.0.33 — **THE ADD TAB SEARCHES YOUTUBE** (user request: type like on youtube.com,
  see YouTube's own results, preview, add). The mechanism is the KEYLESS youtubei
  endpoint — `search.list` stayed banned (100 units on the shared key ≈ 80 searches/day
  for ALL families combined) — verified live incl. the Dalvik UA, so the v1.0.32
  mobile-page trap does not apply (an API, not a redirecting page). Invariants, all
  guard-pinned and proven against planted regressions:
  - **The youtubei literal lives in [ytsearch.js](www/js/ytsearch.js) ONLY** (one-module
    blast radius for an undocumented endpoint), it never sees a key (`key=`, a
    `getApiKey()` call and a keys import all fail the suite), and its imports are
    ⊆ {platform, util}. The `/search?` URL-literal guard now exempts exactly that
    module and, inside it, allows exactly the two sanctioned endpoints — the
    suggestions URL (`/complete/search?`) trips the same regex, so an exemption
    written only for youtubei leaves the suite red.
  - **Shorts and RD-mixes are filtered IN THE PURE PARSER** (the user's decision: no
    Shorts anywhere): reel shelves dropped wholesale, a videoRenderer with the SHORTS
    overlay or a /shorts/ navigation dropped, `RD…` lockup playlists dropped. Planted
    fixtures pin each (the forbidden item sits between two survivors). Unknown signal
    = include, per the standing rule.
  - **The officialCard is HEADER-ANCHORED**: Cocomelon-class channels appear in mixed
    results only as `officialCardViewModel`, whose `contents` subtree carries FOREIGN
    related-channel ids (measured) — identity is read from the header alone and only
    when every UC id there agrees; an ambiguous card is skipped (the ערוצים chip still
    finds the real channelRenderer). The @RabbiRosenblum decoy class, pre-empted.
  - **A CHANNEL/PLAYLIST RESULT OPENS FOR BROWSING** (user request, same release):
    tapping its thumbnail OR its name swaps the list area for the source's own videos —
    a channel shows its VIDEOS TAB only (`youtubei/v1/browse` + the tab's own protobuf
    params; Shorts have a separate tab, so this is by construction what a subscription
    would import), a playlist shows its contents (`VL`-prefixed browseId). The header
    carries back / avatar / name / one ➕ for adding the whole source; every video row
    behaves exactly like a search result (bubble preview, single-add, ✓ precompute).
    Back (button AND hardware back, before goGallery — gated on the add panel being
    visible) restores the search results untouched; a new search closes the browse.
    ONE state map serves both lists (a ✓ earned inside the browse must show on the
    results row and vice versa — a video key is global). Browse continuations ride
    `onResponseReceivedActions` (search uses ...Commands; the reader takes both), and
    **an unparsable CONTINUATION is END-OF-LIST, never the 'parse' alarm** — measured:
    a playlist delivered whole on page one still carries a token whose continuation
    answers nothing but trackingParams; only a FIRST page may raise 'parse'. The
    one-module invariant widened from `youtubei/v1/search` to ANY `youtubei/` literal.
  - **Adding routes through the SAME pipeline as pasting**: results are normalized to
    canonical URLs and re-classified (`classifySourceRow` — classifyLink stays THE
    boundary; a kind mismatch is refused), then `addClassifiedRow` — the helper
    extracted from `parentAdd`, one path for both callers (the v1.0.25 lesson).
    share.js deliberately NOT unified (pending-first is a different curation policy).
    A search add carries the result's title so the record needs no oEmbed fetch.
  - **The preview bubble gained mode `'search'`**: `#pv-add` adds-and-advances via
    `previewDecide` (added AND already-exists count as decided); `pv-delete` is hidden
    there too — the old `toggle('hidden', pending)` would have shown a live 🗑️ over an
    item with no stored record. The bubble gets COPIES (previewDecide splices); row
    state syncs back by key, never index.
  - **Two monotonic seq counters** (search vs suggestions — one counter would let a
    keystroke's suggest fetch invalidate an in-flight search); a late response never
    paints a newer query's list (the logoTarget lesson). Continuation additionally
    re-checks query+filter, and appends dedupe by `type:id`.
  - **`oe=utf-8` on the suggestions URL is LOAD-BEARING**: without it a Hebrew query
    is answered in windows-1255 (measured live — the dropdown rendered ����).
    Suggestion taps bind on **pointerdown** (click loses the race against the input's
    blur); Escape closes only the dropdown (stopPropagation — browser Escape doubles
    as hardware-back).
  - **Messages are the feature** (v1.0.27 rule), pinned distinct in `searchMessage`:
    'network' (try again; the shown results stay) vs 'parse' (= "YouTube changed
    something", the update-the-app alarm — `parseSearchResponse` answers null only
    when NO top-level shape is recognized; recognized-but-empty is `{items:[]}`).
  - **"✓ קיים" is precomputed against BOTH scopes** (lib + prof) before render — the
    row must agree with what the add would answer, and `addClassifiedRow` dedupes
    against both.
  - Transport: `platform.httpPostJson` — body stringified + explicit Content-Type at
    the seam (the CapacitorHttp silent-body-drop trap); browser dev rides `/__proxy`,
    which now forwards POST (1MB cap, Content-Type only, never cookies/auth — dev
    server only, same SSRF guard). No public-CORS-proxy POST rung on purpose.
  - The guide gained 2 slides at the end of 'דרך 2 · במסך ההורים' — the deck is now
    EXACTLY at the 20-slide test cap; the next slide must raise the cap deliberately.
  - **THE REVIEW PASS IS PART OF THE RELEASE** ([docs/V1033.md](docs/V1033.md) §4 has
    the full list; every fix is pinned). The rules it minted:
    - **The parsers are TOTAL** — innertube's array→keyed-object churn answers
      "unrecognized", never a throw. A throw used to read as 'network' ("בדקו את
      החיבור" over working Wi-Fi) and the shape-changed alarm never fired; a totality
      test feeds truthy-malformed docs to both parsers. A 200-with-HTML interstitial
      is 'network' on BOTH transports (device and browser used to disagree).
    - **Browse teardown has ONE path** (`closeYtsBrowse`) — a hand-rolled two-line
      teardown in ytsSearch left the old browse rows rendered and tappable while the
      fetch ran (and forever when it failed), so a thumbnail tap previewed the WRONG
      video via `activeYtsItems()`'s fallback. The HIGH finding of the pass.
    - **`previewDecide` is re-entrancy-latched**: the `previewCtx !== ctx` check
      cannot catch a double-tap because splice MUTATES the shared object — the second
      splice removed the NEXT video, which the parent never saw.
    - **The bubble's button matrix is pure** (`playerlogic.previewBubbleButtons`,
      per-mode node tests, unknown mode = nothing destructive); renderPreview's
      delegation is guard-pinned.
    - **Hiding the suggest dropdown invalidates its in-flight fetch** (seq bump inside
      `ytsHideSuggest`), suggestion taps bind pointerdown AND click (a TV remote's OK
      produces no pointerdown), and blur skips the hide when focus moved INTO the
      dropdown. Hardware back closes dropdown → browse → screen, in that order,
      guard-pinned with the panel-add visibility gate.
    - **`resetYtsUi()` on profile activation** — the search area is per profile; the
      previous child's "✓ קיים" marks were computed against the other child's scopes
      (the buildFolders profile-identity rule, applied here).
    - **One `libraryHasVideo` helper** for the row precompute AND addClassifiedRow's
      dedupe (the row must agree with what the add answers), and one transient
      `'adding'` state (⏳) latches the same source across surfaces — the browse-head ➕
      and the result row could run two concurrent imports.
    - `addClassifiedRow` has EXACTLY two callers (parentAdd + ytsAdd, the
      importChannelAndAsk-style pin); ytsAdd's kind-mismatch refusal is pinned by its
      FULL conditional shape — the bare-substring version stayed green under a
      `false &&` plant, caught by its own red-check.
    - Playlist ids are validated (`PLAYLIST_ID`) like every other id class; the
      youtubei endpoint constants are NOT exported (an import plus a hand-appended
      key parameter would have tripped no guard); dead `searchMessage` stages deleted
      — the add outcome speaks in `addClassifiedRow`'s voice only.
- v1.0.32 — **CHANNEL LOGOS ARE CACHED AS BYTES AND RETRY ON EVERY HOME ENTRY** (user
  request: the folder picture must always load). The avatar used to be re-fetched from
  the network on EVERY render (`<img src=url>`) — flaky Wi-Fi or a rebrand (old URL
  404s) showed 📺 despite the app having had the picture moments earlier. Now the bytes
  are stored ONCE in the thumbs store (`logo:<channelId>`, ~30KB, `srcUrl` in the meta)
  and render from the device — offline included; pure `plan.planLogoCache` decides:
  cached bytes ALWAYS render and the render NEVER waits for the network (a new URL only
  refreshes in the background; a dead/absent URL keeps the picture — stored BYTES beat
  the v1.0.24 lesson's stored-URL). `platform.httpGetBlob` fetches (native base64 →
  Blob; browser: direct → /__proxy → CORS proxies). A folder still missing its bytes
  retries on each render/home entry, deduped only while a fetch is in flight.
  **THE SERVE HALF NEVER DEDUPES — only the network half does.** The first version
  deduped the whole resolver: a render arriving mid-fetch got nothing and the fetch then
  painted a DETACHED img (the home re-renders several times during boot alone) —
  measured as 📺 tiles sitting on top of a full byte cache. `logoTarget` tracks the
  LATEST mounted img per channel; delivery re-mounts into the host when onerror already
  swapped the emoji in. Used logos get `touchThumbs` so the LRU eviction never takes
  them. The parent's channel list heals through the same cache.
  Hardening pass (self-review, all three pinned pure):
  - **A late fetch may NOT paint into a host that moved on** (`planLogoDelivery`):
    `#folder-logo-top` is ONE element shared by every folder view, and channel A's slow
    fetch used to plant A's logo into folder B's header. The host carries
    `dataset.logoChannel`; a mismatch skips.
  - **Warm memory paints FIRST** (`logoFirstPaint`): the unconditional `img.src = url`
    hit the network on every render even with a full cache. Verified: zero ggpht
    requests across a whole re-rendering session.
  - **The refreshed logo's OLD objectURL is never revoked**: a background view's img may
    still display it, and revoking fires a spurious `noteLogoFailure`. One leaked URL
    per rebrand is nothing.
- v1.0.32 — **THE PROFILE PICKER HAS AN EXIT BUTTON** (user request): same `.exit-btn`
  as the home's, same `askExit` flow hardware-back there always ran — confirm, then a
  free exit, **or the parent code first when the kiosk lock is armed** (user's decision:
  always visible, never a silent hole). The lock check reads
  `activeProfileId || prefGet('activeProfile')` — on a boot picker no profile is active
  yet but the kiosk was armed from the LAST ACTIVE one (the launch rule), and reading
  only the live global would have walked straight through an armed lock (the cold-start
  share picker is the real case: stored profile + lock + picker shown).
- v1.0.32 — **THE MOBILE CHANNEL PAGE FINALLY RESOLVES — @BARDAK613, THIRD RECURRENCE,
  ROOT CAUSE AT LAST.** A request carrying a MOBILE user-agent (the tablet WebView, or
  the native HTTP layer's Dalvik default) is REDIRECTED to m.youtube.com, whose page has
  NO `externalId` and NO canonical-channel link while carrying FIVE decoy `"channelId"`
  occurrences (measured live) — so the anchored extractor correctly refused, fell back to
  the poisoned cache, and returned the decoy. **Every earlier fix (v1.0.29–31) verified
  in a DESKTOP browser, which gets the www page — that is why they kept passing
  verification and failing on the device.** The mobile page names its identity in its own
  anchored shapes: the RSS alternate link (`feeds/videos.xml?channel_id=UC…`) and the
  og:url/twitter:url metas pointing at `/channel/UC…` — both now matched, BEFORE the
  decoy-prone legacy key. Verified live across the full UA matrix (none/Dalvik/okhttp/
  mobile-Chrome) and generalized on @rotemama4kids + @RabbiRosenblum mobile pages.
  A device already carrying the bad subscription self-heals: the sheet row keeps the
  @handle and re-resolves on every sync, so once resolution answers the real id the real
  channel subscribes and imports by itself. **LESSON: any scrape-parsing fix must be
  probed against the MOBILE page variant, not just the browser's desktop one.**
- v1.0.32 — **BACKUP AND LIST MANAGEMENT LEFT THE UI; THE MACHINERY IS UNTOUCHED** (user
  request: backup is automatic — never let the user run it by hand).
  - Settings: the status line and "גיבוי עכשיו" are GONE. The `#drive-block` shows ONLY
    while backup is OFF (the enable path for a family that skipped the first-launch
    connect — hiding it for them too would leave no door, ever); once enabled the whole
    block disappears. The automatic pull (entry/resume) + push (every mutation) are
    exactly as before.
  - Sources: create / join / disconnect are GONE — list management is not a parent-facing
    concept any more. **The profile-creation wizard is the ONE remaining place a sheet is
    attached** (`connectWizardSheet` → `adoptLibraryScope`); `connectSheetUrl` was removed
    with its last callers — anything re-attaching a sheet from the sources tab must route
    through that same migration if it ever returns. The copy-link button stays (how a
    parent opens/shares the sheet), the refresh stays, and BOTH safety surfaces stay: the
    mirror safety-valve alert and the sheetwrite queue/dropped warnings.
  - A sheet-less profile keeps working (`lib:p:<id>`); the panel and the copy button now
    SAY that instead of pointing at buttons that no longer exist.
- v1.0.32 — **THE ADD FORM LOST ITS NAME/IMAGE FIELDS** (user request): the `אפשרויות`
  details (add-title/add-thumb) is gone — never re-add it. The name and picture come
  from the content itself: YouTube titles/thumbnails were already fetched when the field
  was left empty (now always); a direct FILE has no metadata, so its display name derives
  from the filename in the link — pure `classify.titleFromFileUrl` (percent-DECODED, so
  Hebrew filenames work; extension stripped; `_-+` opened into spaces; '' for anything
  unusable — no caption beats a caption of garbage) — and its thumbnail from the captured
  first frame (`persistThumb`, unchanged since v1.0.5).
- v1.0.32 — **THE ABOUT TAB LOST THREE BUTTONS** (user request): מדיניות פרטיות, תנאי
  שימוש, מה חדש בגירסה. The policies LIVE ON THE SITE as sticky nav tabs (all three
  docs/ pages carry the same `.site-tabs` bar) — **the privacy/terms URLs must stay
  ALIVE: Google OAuth verification points at them** (`LINKS.site.privacy/terms` remain
  in links.js as the record even though the app no longer opens them; the 🌐 site button
  is the in-app path). What's-new shows in the ONE place that matters — the update
  prompt before an install; `update.notesForInstalledVersion` + the `update.notesAll`
  store went with the button (dead code).
- v1.0.32 — **THE SOURCES TAB: subscriptions fold away; an undecided channel surfaces as
  "ערוצים חדשים" for 24h.** The channel list is a CLOSED `<details>` like the library list
  (v1.0.28), sorted newest-first by `addedAt` (every creation path already stamped it;
  a pre-v1.0.21 row without one is never "new" and sorts to the END — surprising an old
  subscription into the new section would read as a bug). Membership and order are pure
  `plan.planChannelSections` (undecided + |now−addedAt| < `NEW_CHANNEL_WINDOW_MS`; the
  absolute delta lets a peer clock minutes ahead still read as new without letting a
  broken clock pin a row there for a year).
  - **`decidedAt` is the new field**: stamped by the three-way dialog's REAL answers
    (אישור הכל, and a SAVED manual pick — backing out of the picker is "אחר כך" and
    stamps nothing), by the auto-approve toggle in either direction, and at creation for
    a sheet row carrying an explicit auto/manual flag. It rides the libraryChannels
    record, so a decision made on any device travels. "אחר כך" is deliberately NOT a
    decision; 24h drains the row into the regular list by itself, so the section cannot
    silt up.
  - A fresh row trades the auto-approve toggle for one real `<button>` (TV remote needs
    one) that raises the SAME three-way dialog the add flow uses. A fresh channel whose
    queue is EMPTY (Shorts-only, or auto-approved meanwhile) treats the tap itself as
    the review — a row that does nothing on tap reads as broken — with a toast saying so.
  - Browser-verified end-to-end behind the real PIN gate: planted fresh row renders in
    the section, the folded list shows "ערוצים (N)" closed, the tap stamps `decidedAt`,
    hides the section and moves the row.
- v1.0.32 — **THE SCREEN-OFF BUTTON FINALLY PAUSES THE VIDEO** (field report: pressing
  the tablet's physical power button darkened the screen but the soundtrack kept
  playing — kiosk lock on or off alike). Android does NOT pause the WebView, and the app
  listened only to `onAppResume`; `platform.onAppPause` (appStateChange `isActive:false`,
  visibilitychange-hidden in the browser) is the missing half. The handler does exactly
  two things IN ORDER: `saveWatchPosition(currentWatch)` (reads the live playhead —
  pausing first would be fine, but a torn-down player would not) then
  `player.pauseCurrent()` — **pause IN PLACE, never `stop()`**: stop() destroys the
  player and coming back to a black hole is the "הסרטון נעלם" the user reported. When the
  screen returns the video waits, PAUSED, at its spot (the HUD heartbeat pins itself on
  the pause); the child taps play. The power button itself was never blocked — keep-awake
  only prevents the idle timeout. An invariants guard pins listener + both halves + order
  + no-stop(), proven against three planted regressions (including a commented-out call —
  the first guard version passed on that, the exact vacuous-guard trap).
- v1.0.32 — **RESUME PLAYBACK: a stopped video reopens where it stopped** (per-profile
  setting, OFF by default — a family that never opens the settings screen keeps today's
  start-from-zero exactly). The SETTING syncs (`resume`, safe-on-tie false); **THE
  POSITION IS DEVICE-LOCAL**: it changes every few seconds of watching, so
  `drive.serializeStateEntry` (pure, tested) never emits `posSec`/`durSec`/`posAt`, and
  the apply side folds through pure `mergeAppliedState`, which PRESERVES the local
  position and MIN-MERGES `unwrappedAt` — the old blind put erased the local record
  wholesale on every pull (and let a later remote unwrap beat an earlier local one).
  - The decisions are pure (`playerlogic.resumeStartAt` / `resumeSaveDecision` /
    `watchedFraction`): resume lands `RESUME_REWIND_SEC` (3s) before the stop point; a
    stop inside `RESUME_TAIL_SEC` (12s) of the end CLEARS the position (or every video
    "sticks" seconds before its end forever); below `RESUME_MIN_POS_SEC` (8s) nothing is
    saved and clearing is refused — a 2-second accidental tap must not erase progress; an
    unknown duration never saves (a wrong resume point is worse than none).
  - Saved every `RESUME_SAVE_MS` while playing (survives a process kill), plus in watch's
    `onLeave` (BEFORE `stop()` — the teardown takes the clock with it) and at the top of
    `openWatch` for the video→video path (`playItem` reuses the player, same reason).
    A video that ENDS clears its position in `onVideoFinished`.
  - The tile's red progress bar (`.tile-progress`, inside `.thumb`) is gated on the
    SETTING, not just the data — a stale position from an earlier ON period must not
    draw; a wrapped gift never shows one. `giftStates` mirrors every write so the next
    render needs no extra IDB read. **The folder view re-renders on BACK-restores**
    (`nav.register('folder')` gained onEnter, like the home view always had) or the tile
    the child just left keeps its stale bar.
  - `player.playbackState()` lends app.js the live clock (null after teardown, never a
    stale player's numbers); `opts.startAt` is the app's resume decision — a URL's t=
    hint still never chooses where a video starts (classifyLink keeps stripping it).
  - Verified in the browser end-to-end: save at 64s → bar at 44.4% → reopen at 61s →
    seek to the tail → ended → position cleared, bar gone, `unwrappedAt` intact.
- v1.0.32 — **THE HUD SHOWS ELAPSED / TOTAL TIME** (user request: like the YouTube app).
  `playerlogic.formatTime` is pure + tested: floored seconds (a second that has not
  finished must not show), `h:mm:ss` above an hour, and `0:00` for NaN/Infinity/negative —
  `getDuration()` answers 0 before metadata and Infinity for a live stream, and none of
  those may leak onto the child's screen. The labels live INSIDE the `.player-hud`
  container so they inherit its `pointer-events:none` ALWAYS (the HUD-bar invariant) and
  fade with the HUD. The `.seek-row` is `dir="ltr"` like the timeline itself — elapsed by
  the bar's start, total by its end. Text writes are guarded by value: `renderProgress`
  runs 4×/s and identical textContent writes still invalidate layout on cheap tablets.
- v1.0.31 — **A COLD-START SPLASH + A SCHEDULED PER-PROFILE LOCK.**
  - **SPLASH** (`#splash-overlay`): a FIXED overlay above the nav (not a view — a view would
    vanish the moment `nav.reset` runs behind it), shown for ~1.3s while the app boots, then
    faded. Cold-start-only is automatic: `init()` runs once per process; resume never
    re-enters. Inline emoji + CSS animation, self-contained.
  - **SCHEDULED LOCK** ("time to do something else"): after `lockAfterMin` minutes of a
    session the app locks for `lockDurationMin`, shows the child a calm sleeping-tablet
    screen with a live countdown, then returns to normal and re-arms on the next video.
    - **SETTINGS SYNC, LIVE TIMER IS DEVICE-LOCAL** (`schedlock:<pid>:armed`/`:until` in
      Preferences). A lock is about THIS device's session — syncing "locked until X" would
      lock a sibling's device on one account. `drive.js` must never carry these keys; a test
      pins it. Same split as PIN recovery.
    - The timer **ACCUMULATES** (armed by the first video, runs continuously, never resets on
      a later video — the user's decision; resetting would let continuous play defeat it) and
      counts wall-clock while the app is open. Pure `plan.evalScheduledLock` decides; a
      nonsense window falls back to the default (`scheduledLockDurationMs`, the
      `planRejectedPurge` rule — a 0 duration would unlock instantly).
    - **IT SURVIVES A RESTART** (persisted `:until`, checked on boot + resume + profile
      switch) so a child cannot bypass it by force-closing. The locked view swallows
      hardware-back.
    - **THE EXIT BUTTON IS GATED ON THE KIOSK LOCK**: shown only when the exit-lock is OFF
      (closing the app is then a legitimate escape); with the kiosk ON the child is fully
      contained. A discreet `פתיחה להורים` tap → parent code → unlock early (and re-arm).
      Both pinned by an invariants test. **Since v1.0.55 the gating is pure
      `lockScreenContainment`**: the kiosk still hides the button, and the per-profile
      `lockTablet` setting keeps it visible but code-gated while pinning the tablet for
      the break's duration — see the v1.0.55 entry.
    - lockAfter 0 = OFF (the default), so a family that never opens this setting sees nothing.
- v1.0.29 — **LAUNCH RESUMES THE LAST-USED PROFILE, PER DEVICE** (pure
  `plan.planBootProfile`). The stored id was ALREADY device-local (`prefGet('activeProfile')`
  — Preferences never sync; one account, several devices, a different child on each); the
  boot flow just never used it. Three fallbacks to the picker, each load-bearing: nothing
  stored; the stored profile no longer exists (deleted, possibly via a peer's tombstone);
  and a QUEUED COLD-START SHARE — the boot picker IS that share's routing question
  (v1.0.23, `alreadyRouted`), so auto-resuming would route a share nobody addressed.
  Combined with v1.0.28's chip gate, the model is now: the device belongs to its child;
  entering ANY other profile costs the parent code.
- v1.0.29 — **A POISONED HANDLE CACHE COULD NOT HEAL WITHOUT THE SHARED KEY**, and a
  DECOY `"channelId"` beat the real id (@BARDAK613, field — "הערוץ נוסף אבל אין בו
  סרטונים" on a channel full of videos). Two layers on top of the v1.0.28 fix:
  - v1.0.28 healed a poisoned `handleMap` entry only when the API succeeded, and the
    built-in key's quota is SHARED by every family — one exhausted afternoon left
    `channelId` null and the old order then returned the poisoned cache WITHOUT trying the
    scrape. `resolveChannelRef` now scrapes BEFORE the cache on any KEYED resolve (the add
    paths): API → live scrape → cache-as-last-resort. Healing is now independent of the
    shared key's quota. Keyless enrichment (`resolveChannelRef(ref, '')`, per-video) still
    hits the cache first — it must not scrape N times, and a stale id there only affects
    grouping. Browser-proven: a poisoned entry heals with BOTH a working and a broken key.
  - @BARDAK613's page carries a real `"channelId":"UC…"` — but it is a DECOY (the real id
    is in `externalId`). `extractChannelIdFromHtml` already tries `externalId` first, so
    the anchored order was already correct; a test now pins the decoy case explicitly.
- v1.0.31 — **A KEYLESS RELEASE COULD NOT HEAL A POISONED HANDLE CACHE** (@BARDAK613,
  reported STILL failing on v1.0.30 which already had the v1.0.29 heal). The v1.0.29 fix
  keyed the cache-first shortcut on `!key` — but `keys.local.js` is GITIGNORED, so a
  release built without it ships NO API key, and then the ADD path (`resolveChannelRef(ref,
  getApiKey())`) passes `''` too, hits the keyless cache-first shortcut, and returns the
  poisoned decoy forever. The scrape (which heals) was never reached. Now the shortcut is
  gated on an explicit `cacheFirst` OPT-IN that ONLY the per-video enrichment caller passes;
  every ADD/SHEET path resolves LIVE regardless of the key, so healing is key-independent.
  A test pins that exactly ONE caller opts into `cacheFirst`. The channel resolves and
  imports (98 via API, ~13 via keyless RSS) — verified; a device already carrying the bad
  SUBSCRIPTION still needs a delete + re-add, which now resolves correctly.
- v1.0.28 — **A HANDLE COULD RESOLVE TO A STRANGER'S CHANNEL, AND THE MISTAKE WAS
  PERMANENT** (@RabbiRosenblum, field). Current channel pages no longer carry
  `"channelId":"UC…"` at all, so the keyless scrape fell to its loose second pattern —
  the FIRST `channel/UC…` anywhere in ~1.2MB of HTML — and a decoy UC id appears BEFORE
  the real one (measured live). The wrong id was cached FOREVER (`handleMap` was consulted
  before the API), so the subscription stayed empty — "הערוץ נוסף, אבל אין בו סרטונים" —
  on every later attempt. The trigger is the BUILT-IN key's quota running out: it is
  shared by every family, so one heavy afternoon pushes resolves onto the scrape.
  - Pure `yt.extractChannelIdFromHtml`: ANCHORED shapes only (`externalId`, the canonical
    link, legacy `channelId`) and NO bare-UC fallback — an occasionally failed resolve
    beats an occasionally WRONG one; for this app a wrong channel is a safety hole.
  - **THE API NOW OUTRANKS THE CACHE** when a key is available, refreshing `handleMap` on
    every keyed resolve — which also HEALS devices already carrying a poisoned entry (the
    user's own tablet). Tests pin the order (API before the cache return) and the decoy
    case, both proven by planted regressions.
- v1.0.29 — **TV AUDIT: the grouped library's sections were focusable-but-INVISIBLE.**
  A full D-pad sweep of every surface added since v1.0.26 (verified in `tv=1` mode): all
  new controls are real `button`/`summary`/focusable, and the grouped-library `<details>`
  are fully reachable (each group summary opens on Enter). ONE real gap: `html.tv …:focus`
  ring covered `button`/`input`/`[tabindex]` but NOT `summary` or `[href]` — a native
  summary's `tabIndex` is a PROPERTY, not an attribute, so `[tabindex]` never matched it.
  On TV the remote could focus a library section or the privacy link with NO visible ring.
  Fixed in the ring rule; `invariants.test.mjs` now pins that both are covered. (The two
  whole-row `<li>` click handlers are convenience duplicates of a focusable checkbox, so
  they are reachable regardless.)
- v1.0.28 — **THE SIMPLIFICATION PASS** (parent's request: a user who knows no technical
  terms). Five changes, one chain:
  - **The YouTube-API-key form is GONE from the UI.** The target user cannot mint a Google
    Cloud key, so the form only frightened. A key saved in the PAST keeps working —
    `yt.getApiKey` still reads the stored `yt:apiKey` override first. Never re-add the form;
    developers have GOOGLE_CLOUD_SETUP.md.
  - **The parent's library list folds away** (`#library-box` + `plan.groupLibraryByFolder`,
    pure + tested): one closed line, inside it one `<details>` per folder the CHILD sees,
    all closed by default. Grouping is by HOME folder; unsubscribed leftovers group under
    their remembered title rather than vanish; the PARENT_LIST_CAP promise became
    per-section. A rebuild keeps whatever sections were open.
  - **Switching profiles MID-SESSION always asks for the code** — the `exitLockOn()`
    conditional is gone (a sibling switch changes whose library/gifts/settings are live;
    that is a parental act). The BOOT picker stays free, same decision. Still fails CLOSED;
    the invariants guard now bans any free-standing `backToProfiles` in `onProfileChip`.
  - **The landing page sells the app, not its permission model** — the scopes section is
    one plain privacy card (privacy/terms links KEPT — OAuth verification points at them),
    plus a new "איך מוסיפים תוכן" section. Functional warnings stay (Android's install
    prompts, Google's "we don't know this app" screen) — preparation, not jargon.
  - **`summary` joined the D-pad focusable selector** — every folded section (the rejected
    archive since v1.0.23, now the whole library list) was UNREACHABLE from a TV remote.
    Enter toggles natively; focus was the entire gap.
- v1.0.27 — **NO STEP OF ADDING A CHANNEL IS SILENT ANY MORE.** Field report: "the add
  takes a while — fine — but between clicks I cannot tell whether it is still working or
  waiting for me." Only the long import ever showed the loading screen; resolve, subscribe,
  the bulk approve, building the manual-pick list, saving the pick, and above all the
  SECOND full sync after the decision all ran behind the ordinary screen.
  - The texts are pure `plan.channelAddWait(stage, {count})` — a waiting screen with no
    explanation is the same ambiguity in a different colour, so the words ARE the feature
    and are test-pinned (never the generic "בטעינה…", the count in the sentence when known,
    and no NaN/0 leaking in). `invariants.test.mjs` pins that every stage `app.js` waits on
    via `withChannelWait` has an entry — a stage added without text fails the suite.
  - `withChannelWait` keeps `defer: 250`, so THE FAST PATH NEVER FLASHES — measured: an
    already-synced channel reaches the dialog in 150ms with zero screens, while the same
    flow with real work shows each step with its own words (and the finishing screen
    streams the sync's real progress labels via `onProgress`).
  - **`refreshAfterAdd` gained `wait: true` for exactly ONE caller** (`importChannelAndAsk`,
    which owns the waiting screen); the default stays silent because the v1.0.18 rule
    still holds everywhere else — covering the child's populated grid is the worse bug.
    BOTH dialog answers route through the same awaited 'finishing' wait: the manual pick
    used to fire its own silent sync, which was the exact gap on that branch.
  - **A blocking wait must not become a TRAP**: the loading view swallows back, so the
    post-decision sync is raced against `waitWithValve` (90s). The valve does not drop the
    screen silently — that would restore the ambiguity — it reports `backgrounded` so the
    caller can say the work continues.
  - **Found while verifying: the manual pick reported a queue the parent had just emptied**
    ("3 סרטונים ממתינים לאישור" after they kept 2 and rejected 1). `channelAddOutcome` now
    takes the pick result and says what was chosen; a missing pick keeps the honest
    "waiting" sentence because that queue is real.
- v1.0.26 — **AN EMPTY QUEUE SAYS SO** (`#pending-empty`, `.list-empty`). ממתינים rendered a
  blank area when nothing was waiting, which is indistinguishable from a list that has not
  loaded or a screen that is broken — and since v1.0.24 the BLUE attention dot deliberately
  sends the parent to exactly this tab, so "I followed the dot and found nothing" was the
  common case, not the rare one. The line is driven by `grandTotal`, the count that already
  spans BOTH scopes, so it can never disagree with the list beside it.
- v1.0.26 — **A PROFILE NAME MAY BE 20 CHARACTERS, AND THE LIMIT IS NOW REAL.** It was 12,
  and it lived ONLY as `maxlength` on `#create-name` — an attribute no test can see, which
  binds exactly one caller and which **does not bind that one either**: assigning `.value`
  from script sails straight past it (measured). So the cap now lives next to the write, in
  pure `store.normalizeProfileName` (trim, collapse whitespace, cap, fall back to 'ילד/ה'),
  and `invariants.test.mjs` pins the attribute to `store.PROFILE_NAME_MAX` so the two cannot
  drift — raise one alone and either long names reach storage unbounded or the parent cannot
  type what the tile is sized for.
  - **THE CAP SLICES BY CODE POINT.** "נועם 🦁" is a plausible name and a `.slice(0, 20)`
    cuts the surrogate pair in half, storing a replacement character forever. The test that
    pins this is also a lesson in writing the assertion right: the first version checked
    `/[\uD800-\uDFFF]$/`, which fires on the CORRECT result too — a kept 🦁 legitimately ends
    in its low half. It must look for an UNPAIRED surrogate.
  - **THE TILE IS THE ONLY PLACE A NAME IS DRAWN AT FULL LENGTH**, and it had no width bound
    at all, so a long name just widened its flex item and the picker went ragged. `9em`
    (=180px here) holds the widest possible 20 characters in exactly two lines — measured in
    the browser against an all-'מ' worst case, not guessed. `overflow-wrap: anywhere` is
    load-bearing (a 20-char name with no spaces is one unbreakable word); the 2-line clamp
    is INSURANCE for a longer name arriving from a peer, not the normal path. Everywhere
    else was already safe: `.chip-name` has been ellipsised at 90px all along (it truncated
    12-char names too), and the per-profile settings labels wrap — verified at 375px.
- v1.0.26 — **A FORGOTTEN PARENT CODE HAD NO WAY BACK, AND v1.0.25 IS WHAT CLOSED IT.**
  Until then the answer was "reinstall the app". Then the PIN hash moved into the synced
  settings channel and rides the Drive document, so a family WITH backup reinstalls,
  reconnects, and gets the forgotten code handed straight back on the first pull — the
  families who did the right thing were the ones with no door. [recovery.js](www/js/recovery.js)
  is the door: request → **24-hour wait** (`PIN_RECOVERY_DELAY_HOURS`) → choose a new code.
  - **THE WAIT IS THE UNIVERSAL PATH, ON PURPOSE.** It needs no device lock (a child's
    tablet often has none and Android TV never does), no permission, no network, and
    nothing the parent must have kept. It is the FLOOR, never an alternative.
  - **THE DEVICE CREDENTIAL IS THE FAST PATH ON TOP OF IT** (`KidsNative.canDeviceAuth` /
    `deviceAuth`, `androidx.biometric` — a fingerprint or the device's own lock code, which
    is the only identity claim this app can honestly check offline). Pure
    `plan.planRecoveryRoute` decides between them, and the ORDER is the rule:
    **an existing request always outranks the fast path.** A wait already running is state
    the parent deliberately created — possibly on a day the sensor would not cooperate —
    so a capable device must not hide it behind a prompt they may fail again, nor discard
    it silently.
  - **BOTH DIRECTIONS OF NATIVE FAILURE ARE CLOSED, and a test pins each.** Treating an
    absent/throwing bridge as SUCCESS would open the parent screen to anyone in the browser
    and on every APK built before the method existed, so both wrappers compare `=== true`;
    letting it THROW would blow up `onPinForgot` before it can offer the wait, turning a
    missing sensor into a permanent lockout, so both swallow. A FAILED prompt (cancelled,
    locked out, or unopenable) falls through to the wait — `BIOMETRIC_WEAK`, not STRONG,
    for the same reason: this gates a UI screen, not a crypto key.
  - **THE BANNER IS THE SAFEGUARD, NOT THE DELAY.** A wait nobody is told about just means
    the child waits a day and walks in, so the notice lives on the CHILD'S HOME — the
    screen that is on all day — and is shown for `ready` as well as `waiting` (going quiet
    right before the door opens would make the countdown a trap). `invariants.test.mjs`
    pins that `renderHome` still draws it; every `planPinRecovery` unit test passes without.
  - **CANCELLING IS FREE, DELIBERATELY.** A parent who did not request the reset cannot
    prove who they are — that is the exact situation the feature exists for — and a child
    cancelling only restores the status quo. For the same reason `requestRecovery` NEVER
    restamps a live request: re-tapping must not push the deadline away, or a child who
    found the button could keep the parent locked out for good.
  - **THE REQUEST IS DEVICE-LOCAL AND A TEST PINS IT.** The PIN hash syncs (that is why
    this exists); a *pending reset* must not, or one device starts everyone's clock and a
    peer's stale copy re-arms a cancelled request. `pinRecoveryAt` may appear in exactly
    one module.
  - **IT IS NOT A SECURITY BOUNDARY AND THE DOCS SAY SO**: moving the system clock forward
    skips the wait. Unavoidable without a server, and a different threat from the
    5-year-old this app has always defended against.
  - The affordance shows on EVERY `'verify'`-mode code screen — the parent-screen gate,
    the exit-lock gate, the profile-switch gate (parent's decision 2026-08-02) — and it is
    DELIBERATELY SMALL AND LOW-CONTRAST (12px, 0.55 opacity, tucked into the card's
    bottom corner): a reading child will find any text eventually, which is exactly why
    the SAFEGUARD is the 24-hour wait plus the home-screen banner, never this link's
    obscurity. Never in SETUP mode (there is no code to have forgotten, and offering a
    reset there would be a second way to pick the first PIN), and
    the reset uses `startPin('setup', { replace: true })` so hardware-back cannot land on
    the verify screen it just satisfied. `planPinRecovery` follows the `planRejectedPurge`
    rule — **a nonsense window falls back to the default, never to a short one** — which
    here means a typo cannot hand the parent screen to the child the same afternoon.
- v1.0.27 — **THE STANDALONE-PLAYLIST FEATURE SHIPPED WITH A DATA-DESTROYING LOOP, AND
  THREE MORE HOLES.** All review-caught, all demonstrated against the running code; the
  v1.0.26 entry below describes the design — this entry is what it missed.
  - **THE MIRROR'S ORPHAN GC DELETED EVERY PLAYLIST VIDEO ON EVERY PASS.** The GC's
    one-line predicate compared `rec.channelId` against subscriptions — but a playlist
    subscription carries `PL…` while its videos deliberately keep their OWNER (`UC…`), so
    every foreign-owner playlist video read as an orphan: imported, raw-deleted (NO
    tombstone), re-imported pending, with every approval and every REJECTION undone in a
    30-minute loop. The decision is now pure `plan.planOrphanGC`: membership is judged by
    the FOLDER too (`pl:<id>` of a subscribed playlist; parked records by `homeFolderId`),
    a record with no channelId is never touched, and deleting the playlist still orphans
    its videos for real. `invariants.test.mjs` pins that `applySheetMirror` delegates and
    that the inline predicate cannot come back.
  - **A PLAYLIST COULD NOT BE DELETED.** Its sheet row classifies as `kind:'playlist'`,
    which `matchRowsForDeletion` did not know — the delete matched nothing, `clearFlushed`
    dropped the op anyway, and the still-present row re-subscribed it on the next sync,
    while the confirm promised removal "מקובץ המקורות". AND the add/delete never
    reconciled: the append travels as `pl:<id>` but `opIdentity` stamped `ch:<id>`
    unconditionally, so the flush re-appended the row it had just deleted. `delchannel`
    ops now carry `kind`, both identity and row-matching are kind-aware, and
    `planSheetMirror` protects `pl:<id>` pending appends like `ch:<id>` ones (without
    that, a playlist added on a READ-ONLY joined sheet was unsubscribed by the very next
    mirror pass, permanently — the append can never land there).
  - **SHARING A PLAYLIST COULD NEVER SUCCEED.** `handleShareInteractive` branched only on
    `kind === 'channel'`, so a playlist fell into the video branch: PIN → "להוסיף את
    הסרטון?" → הוספה → and `handleSourceShare`, which accepts only the source decision,
    answered "ההוספה בוטלה". The parent CONFIRMED and was told it was cancelled. A
    playlist now gets the source branch with its own feminine wording, and `onShareAdded`
    finally reads the `isPlaylist` flag share.js has passed since v1.0.26.
  - **THE STANDALONE STAGE PUSHED PAGE ITEMS UNFILTERED** — unlike the channel-playlists
    stage, nothing rejected entries with a missing `videoOwnerChannelId`, which is what
    private/deleted videos look like (untappable "Private video" tiles). It now runs
    `acceptPlaylistItem(v, {})`: no owner check (foreign videos are the point) and no
    shortIds (no UUSH sibling exists), but malformed ids and ownerless entries are out.
- v1.0.26 — **A SHARE FROM YOUTUBE COULD FAIL IN SEVEN WAYS AND SAY NOTHING.** Reported
  from the field as "sharing does not add the video, the parent screen does". The native
  side was never at fault (intent-filter, `onNewIntent` for cold+warm, matching field
  names, retained event) and neither was the classifier — verified against the real
  YouTube-app payloads including the `?si=` parameter. `handleShare` simply had **seven
  silent `return`s and no success message either**, so added / parked-for-approval /
  duplicate / previously-deleted / cancelled / unsupported all looked identical: nothing.
  - **EVERY ROUTE NOW ENDS IN A REASON** (`routeShare` returns one, `handleShare` reports
    it) and pure `plan.shareOutcome` turns it into text. `ui/toast.js` is the app's first
    non-blocking feedback channel — it must never block, never need dismissing, and never
    fight the PIN screen or a confirm that is already up. `invariants.test.mjs` pins that
    routeShare contains **no bare `return;`** and that every reason it can answer has a
    message. That guard's first version anchored to the start of a line and so could not
    fail on `if (!c) return;` — the exact shape it exists to catch.
  - **THREE REAL DROPS, all in the channel path**: a `null` decision (which
    `handleShareInteractive` returns for a channel whenever the PIN screen or a modal is
    already up — easy to hit on a share into a running app); a profile with no `sources`
    record, which returned instead of creating one the way the parent screen always has;
    and a failed reference resolve that reported `channelFailed` to a handler that showed
    nothing.
  - **A SHARED PLAYLIST WORKS TOO.** `classifySourceRow` understood playlists since
    v1.0.12 but `classifyShared` never did, so sharing one answered "unsupported" while
    pasting the identical link worked. A watch link merely CARRYING `&list=` must stay a
    video — otherwise sharing one video imports hundreds.
  - **THE PROFILE QUESTION IS ASKED WHENEVER THERE IS A CHOICE** (parent's decision
    2026-08-02). v1.0.23 also skipped it when several profiles followed one sheet — same
    library row either way — but a parent reported not knowing where a shared video went,
    and "it does not matter" is only true of the DATA. One profile still skips.
    `plan.shouldAskShareProfile` is deleted, not left dangling.
- v1.0.26 — **THE REJECTED ARCHIVE EMPTIES ITSELF AFTER 30 DAYS** (`REJECTED_TTL_DAYS`).
  v1.0.23 made a rejection PARKED rather than deleted so the parent can pull it back — but
  that means the archive only grows, and a channel re-offers its whole catalogue every 30
  minutes, so it grows fast. After the window the record is purged for real: delete + deny
  tombstone, exactly what "מחק לצמיתות" does, which is also what stops the video returning
  on the next sync.
  - **IT IS IRREVERSIBLE, SO IT IS STATED.** For a video inside a channel there is no way
    back at all — only a SHEET re-add revokes a tombstone, and a channel video has no row.
    The archive therefore carries the rule up front AND a per-row countdown
    (`parentRow`'s `note`); pure `plan.planRejectedPurge` returns both the expired keys and
    the days left, so the sweep and the label can never disagree about the deadline.
  - **A RECORD WITH NO `rejectedAt` IS NEVER AUTO-PURGED** — rows written before this
    existed, or arriving from a peer on an older app. Showing an old video costs nothing;
    deleting one the parent still wants cannot be undone.
  - **A NONSENSE WINDOW FALLS BACK TO THE DEFAULT, never to a short one.** The first
    version used `Math.max(1, Number(days) || 30)`, so a negative value clamped to a
    ONE-DAY window and a config typo would have emptied the whole archive on the next
    sync. Caught by its own test.
  - The sweep lives in `doSync`, not in the parent screen: it has to happen whether or not
    anyone opens that screen, and ONE place means the deadline cannot drift. It covers
    BOTH scopes (a rejection can be parked in the shared library or the personal one) and
    is wrapped in try/catch — housekeeping must never take the sync down with it.
- v1.0.26 — **THE PARENT CAN WATCH A VIDEO WITHOUT LEAVING THE QUEUE** (preview bubble).
  Tapping a row's THUMBNAIL in ממתינים or in הוספה opens a floating player over the parent
  screen. It is an OVERLAY, never a view: the scroll position, the open tab and the ticked
  rows all survive, because triaging a queue means coming straight back to the list.
  - **IT IS NOT THE KID PLAYER, DELIBERATELY.** `setupHud` binds window/document listeners
    and must never run twice without a teardown, and the kid HUD hides the timeline and
    turns a centre tap into play/pause — exactly backwards for a parent jumping through a
    video to judge it. The bubble builds a plain iframe from pure
    `playerlogic.previewEmbedUrl`: `controls=1` (YouTube's real scrub bar), `mute=1`
    (a child is usually in the room, and browsers block unmuted autoplay anyway — parent's
    decision), `rel=0`. A direct file gets a `<video controls>`. All three params are
    silent when wrong, so they are test-pinned.
  - `closePreview` empties the host: tearing the iframe out is what actually STOPS
    playback, and the parent view's `onLeave` calls it so no player survives the screen.
    Hardware back closes the BUBBLE first (`nav.register('parent')`), or the parent is
    thrown out of the screen they were triaging in.
  - **A DECISION ADVANCES TO THE NEXT ITEM** rather than closing (parent's decision):
    thirty videos must not cost thirty open/close cycles. `previewDecide` treats a handler
    returning `false` as "nothing happened" — a cancelled delete confirm must not skip the
    video the parent is still looking at.
  - **`refreshPendingList` NOW KEEPS THE TICKS.** It used to clear the whole selection on
    every rebuild, which would have silently undone twenty ticks each time the parent
    decided one video — the exact opposite of "the screen behind stays as it was". The old
    reason (a tick could point at a row that is gone) is answered by filtering the carried
    ids against the REBUILT list. Doing it by parameter first was wrong and the browser
    proved it: `refreshAfterAdd` rebuilds the list a beat later and cleared them back.
  - `parentRow` gained `onPreview` on the thumbnail, so BOTH lists got this from one
    change; the thumbnail is excluded from the row's selection toggle for the same reason
    ✅ and 🗑️ are. "פתח ביוטיוב" is offered unconditionally — an embedding-disabled video
    is a black box with no cheap way to detect it, and is exactly what a parent most wants
    to inspect.
- v1.0.26 — **A PLAYLIST IS A SOURCE.** Reported from the field, repeatedly, as "the link
  is not supported". The classifier was never at fault: `classifySourceRow` has answered
  `{kind:'playlist', playlistId}` since v1.0.12, for `m.youtube.com` and `www` alike. The
  app then threw it away — `parentAdd` handled only 'video' and 'channel', and
  `parseSourceRows` pushed playlist rows into `invalid` as `'playlist-unsupported-yet'`.
  **A missing feature wearing the costume of a parse error**, which is why it kept
  recurring: the message listed what IS supported instead of naming what was not.
  - **STORED AS A SUBSCRIPTION IN THE SAME TABLE** — a `libraryChannels` row with
    `kind:'playlist'` and the playlist id in the `channelId` slot. No schema change, no
    `DB_VERSION` bump, and it inherits Drive sync, deletion, the parent's channel list and
    the auto-approve flag for free. `doSync` splits `allSubs` so every CHANNEL stage
    (channels.list, the logo scrape, RSS, the UULF backfill) keeps seeing only real
    channels; `quota.js` already guards those id derivations with `/^UC/`, so the split is
    belt and braces rather than the only defence.
  - **THE UNIFY RULE** (parent's decision, 2026-08-02): pure `plan.playlistVideoFolder`.
    A playlist video whose owner channel is ALSO subscribed lands in `ch:<owner>`, not
    `pl:<id>`. Duplicate RECORDS were never the risk — `planMutations` keys on
    `yt:<videoId>` — the FOLDER was: `folderId` is in `DIFF_FIELDS`, so two passes that
    disagreed would rewrite the record every sync and break the churn-free invariant. It
    is also order-free: add the playlist first and subscribe later, and the next sync
    moves those videos by itself. A playlist whose videos ALL went to channel folders has
    count 0 and shows no tile — exactly right, it would have been an empty duplicate.
  - Unlike a channel's own playlists tab (v1.0.21), **FOREIGN VIDEOS ARE THE POINT** here,
    so they are kept; and Shorts cannot be told apart (no UUSH sibling exists for an
    arbitrary playlist), so they are INCLUDED per the standing "an unknown signal means
    include" rule.
  - **`pendingKeysOfChannel` MATCHES THE PARKED HOME FOLDER TOO.** A playlist video keeps
    its OWNER in `channelId` (the title-dedupe index and the unify rule both need that),
    so matching on `channelId` alone found ZERO for a playlist and the approval dialog
    never appeared — the exact shape of the v1.0.22 bug, on the new path. Caught in the
    browser: all 30 videos had imported correctly and the dialog still said nothing.
  - The outcome sentence is gender-correct: ערוץ is masculine, רשימה feminine
    (`channelAddOutcome`'s `isPlaylist`), and `diagnoseEmptyChannel` reports it on EVERY
    path — returning `{}` on the common one made a successful playlist import announce
    itself as "הערוץ נוסף".
- v1.0.25 — **DELETING A PROFILE NOW DELETES IT, AND IT STAYS DELETED.** The confirm has
  always said "כל הסרטונים של הפרופיל יימחקו. פעולה זו אינה הפיכה" while
  `deleteCurrentProfile` removed only the row in the Preferences profile list —
  **`db.purgeProfile` had ZERO CALLERS.** Measured 2026-08-02: a throwaway profile with one
  channel kept all 500 videos, its subscription and its sources record. Two halves:
  - **WHAT MAY BE ERASED IS A DECISION** (pure `plan.planProfilePurge`). `prof:<id>` is
    always the profile's own; the LIBRARY scope only when no sibling still reads it —
    `lib:<fnv1a(sheet)>` is SHARED and erasing it would take a sibling's whole library,
    the same question `planScopeAdoption` asks before a move. A sheet-less profile owns
    `lib:p:<id>` outright, and THAT is where nearly all its content lives, which is why
    the old "personal scope only" purge was effectively a no-op. `purgeProfile` also drops
    the library's `libraryChannels` rows and its per-library `meta` keys — **deleted, not
    `putMeta(k, null)`**, which leaves the row in place.
  - **A DELETION MUST SURVIVE THE NEXT PULL.** Both merge paths union profiles by id and
    nothing filtered them, so a delete lasted exactly until another device's document
    arrived. `store` now keeps a GROW-ONLY tombstone map (`profilesDeleted`), travels it in
    the Drive doc (`deletedProfiles`, additive), filters it in `mergeProfileLists`, and
    `applyRemoteDoc` adopts a peer's tombstones AND purges anything an earlier pull already
    restored. Grow-only is safe here where the video deny-list needed revocation: a profile
    id is minted randomly and never reused, so "the sheet re-added it" cannot arise.
- **Release records: [docs/V1094.md](docs/V1094.md), [docs/V1045.md](docs/V1045.md), [docs/V1038.md](docs/V1038.md), [docs/V1033.md](docs/V1033.md), [docs/V1032.md](docs/V1032.md),
  [docs/V1026.md](docs/V1026.md), [docs/V1025.md](docs/V1025.md)** — what changed in each
  and why, including which features ALREADY EXISTED and were broken. The per-feature
  invariants stay below; those files are the map.
- **[docs/TESTING.md](docs/TESTING.md) — read before trusting a green run.** What the suite
  covers, what it structurally CANNOT see (no DOM, no IndexedDB, no network), the four bugs
  that shipped past it, and the device checklist for everything a browser cannot prove
  (share intents, the kiosk lock, cross-device convergence).
- v1.0.25 — **CONTINUOUS PLAY: at the end of a video the next one starts, without leaving
  the player.** OFF by default, PER PROFILE, and synced (it rides the v1.0.25 settings
  channel) — "one more video" is a parenting decision, not a device preference, and one
  account can hold a 3-year-old and a 7-year-old. A family that never opens the settings
  screen keeps v1.0.16 behaviour exactly: a video that ends calls `leaveWatch()`.
  The decision is pure `playerlogic.planAutoplay` → `'next' | 'retry' | 'stop'`:
  - **`onExit` NOW CARRIES A REASON** (`'ended' | 'error'`). `finish()` fires for an
    embedding-disabled video too, so without it a chain skips silently through every
    broken video in the library and the failure ceiling can never trigger. Note the
    `<video>` element's `'ended'` listener MUST be wrapped — the DOM hands a listener an
    Event, which would arrive as the reason.
  - **A CHAIN CAN ALWAYS END.** One retry of the same video absorbs a blip
    (`AUTOPLAY_RETRY_MS`), then it is skipped, and `AUTOPLAY_MAX_FAILURES` (5) consecutive
    failures stop the chain — a run of unplayable videos must never flip through black
    screens forever. `failures` counts CONSECUTIVE failures; a video that plays resets it.
  - **NEITHER 🎁 FOLDER NOR 🎁 VIDEO IS EVER CHAINED.** The `'new'` folder is refused
    outright — but gift state lives per child ON THE VIDEO, so wrapped tiles appear inside
    channel folders too, and the chain stops when the NEXT video is still wrapped
    (`nextIsGift`, from `giftStates`: `giftRank && !unwrappedAt`, the same predicate
    `tileEl` renders by). Found in the browser, not by reasoning: the first tap on a gift
    unwraps it and deliberately does NOT play, so a chain that called `openWatch` would
    skip the ritual AND leave the tile wrapped forever with its video already watched.
    ⚠️ **THE STOP HALF IS SUPERSEDED BY v1.0.89**: the chain now SKIPS a wrapped gift
    (never opening it — the ritual is untouched) instead of ending; the `nextIsGift` stop
    survives as the backstop layer, and the 🎁 folder is still never chained.
  - **`nextAfter` IS A THIRD MEMBER OF THE PAGINATION FAMILY** and lives beside
    `pageAnyFolder` for the reason that rule exists — "next" must be the tile that FOLLOWS
    ON SCREEN, so it has to know the same folder kinds (`new`/`grp:`/`sheet`/`ch:`+absorbed).
    The invariants test now pins that both cover the same set; a kind added to one and not
    the other means the chain silently disagrees with the grid. It uses `db.pageFolder`'s
    KEYSET mode — which had no caller until now — because loading a 2000-record folder to
    find one index at the end of every video is not acceptable on a low-end tablet.
  - The countdown overlay lives INSIDE `#player-wrap` (the element that goes fullscreen;
    anything outside it is invisible while playing) and sits ABOVE `.tap-shield`, which
    otherwise swallows every tap. It is the child's ONLY visible way out of a chain: 🏠 is
    outside the player by design (v1.0.2) and Android's back needs an edge swipe in
    immersive mode. Opening any video cancels a pending countdown, and leaving the watch
    view resets the whole chain — a queued video must never follow the child out.
- v1.0.25 — **SETTINGS TRAVEL NOW, THROUGH ONE CHANNEL** ([settings.js](www/js/settings.js)).
  Until this, exactly ONE setting-like value crossed between a family's devices —
  `libraryChannels.autoApprove`, and only because it rides a record that carries a
  timestamp. Everything a parent could actually change was device-local, so a PIN set on
  the phone left the tablet on its old code. Shape:
  `{ account: { <name>:{v,at} }, profiles: { <pid>: { <name>:{v,at} } } }`, stored in
  **Preferences, not IndexedDB** — these are preferences, pin.js needs them before any DB
  work, and it keeps the whole channel node-testable behind the existing localStorage stub.
  `at` is stamped INSIDE `putSetting`, never at the call sites (the v1.0.22
  `putLibraryChannel` lesson). Merge is per key: later write wins, and an exact tie takes
  the SAFE direction (`exitLock`/`shareApproval` → true, `autoplay` → false; the PIN hash
  has no safe direction so it orders by value — still commutative). Tests pin
  `merge(A,B) === merge(B,A)` **and** idempotence; a doc from an older app carries no
  `settings` key and must never read as "the family cleared everything".
  **`getSetting`'s fallback cannot answer "was this ever written?"** — passing `undefined`
  triggers the `fallback = null` default. pin.js reads the ENTRY via `getAllSettings`.
  That exact mistake shipped in this branch and every unit test stayed green, because they
  all call `setPin` first and so never took the migration branch; the browser caught it.
  - **THE PIN MIGRATES, the other settings do not** (parent's decision 2026-08-02 was
    "start fresh", but that question named exitLock and shareApproval). An existing hash is
    lifted out of Preferences on first read, then the legacy key is dropped — channel
    first, so no failure leaves the PIN nowhere. Resetting it would leave every installed
    app with NO gate for one launch, and `startPin`'s SETUP flow lets whoever arrives first
    pick the new code — on a child's tablet, the child. `clearPin` writes an explicit `''`
    rather than deleting the entry, or the next read would lift the old hash straight back.
  - **EXIT LOCK AND SHARE-APPROVAL ARE PER PROFILE** and both toggles name their child in
    the UI (`labelProfileSettings`). ⚠️ Existing values do NOT carry over — a family with
    the kiosk on finds it off after the update. Must appear in the release notes.
  - **A PER-PROFILE LOCK OPENS A HOLE, closed in the same release.** (v1.0.28 supersedes
    the conditional: the chip now gates EVERY mid-session switch, locked or not — the
    parent's decision — and the boot picker stays free. The fail-closed rule is unchanged.) The lock contains
    HOME/recents/back and hides the exit button, but the profile chip went straight to
    `backToProfiles` — so a child on a locked profile could tap their avatar, pick a
    sibling who is NOT locked, and walk out. Two taps. `onProfileChip` now PIN-gates
    leaving a locked profile; the chip stays visible because it is also how the child sees
    whose library they are in. It **fails CLOSED**: a throw leaves the child where they are,
    because falling back to `backToProfiles` would make the lock escapable by whatever
    threw. The launch arming reads the LAST ACTIVE profile (`prefGet('activeProfile')`) —
    it runs before a profile is picked, and without that there is an unlocked window from
    launch until someone taps a tile. **`activateProfile` re-applies it on every profile
    switch** (`applyExitLock` — pin/unpin plus the exit button). Both directions were wrong
    without that, and one is a real escape: arriving at a LOCKED profile from an unlocked
    one left the device unpinned with the exit button on screen, so the child the lock
    exists for could simply walk out.
- v1.0.25 — **ENTERING THE HOME PULLS, THEN SYNCS — AND THAT IS FINALLY TRUE ON LAUNCH.**
  v1.0.22 declared the two SERIALIZED because both write the same video records, and
  `pullThenSync` did serialize them — but it was never the only pipeline.
  `activateProfile` calls `nav.reset('gallery')`, which fires the gallery's `onEnter`
  **synchronously**, so `homeEntryRefresh` had already started the forced launch sync by
  the time the very next line reached `pullThenSync`. The pull then ran against a library
  the sync was actively rewriting — on every launch, on every device with backup enabled.
  There is now ONE pipeline (`entryRefresh`) with ONE caller (the gallery's `onEnter`) and
  one promise; `activateProfile` awaits that promise purely to own its loading screen
  (`awaitEntryRefresh`), and `pullThenSync` is gone. Because the pull now sits on the home
  entry rather than on activation, it also runs on every LATER return to the home (still
  throttled 60s) — which is what "sync against the database on every entry" actually means.
  The gates are pure `plan.planEntryRefresh` → `{ pull, forceSync }`: the first entry of a
  launch bypasses BOTH throttles, because opening the app is not the same act as a child
  flipping between the home and a video. The invariants test pins the ORDER inside
  `entryRefresh` (pull before sync, and `await`ed — an un-awaited pull IS the race) and
  that `maybePullDrive` keeps at most two call sites, entry and resume.
- v1.0.25 — **BOTH WAYS TO ADD A CHANNEL NOW IMPORT IT AND THEN ASK.** v1.0.22 gave the
  parent screen the "what should I do with this catalogue?" question and CLAUDE.md recorded
  that it covered "parent screen + share". **The share path never had it.**
  `share.handleChannelShare` subscribed the channel, fired a sync it did NOT await, and
  immediately announced "הערוץ נוסף! ✅ … חדשים ימתינו לאישור" — an outcome reported before
  there was one, over a back catalogue that then sat in ממתינים unannounced. That is the
  v1.0.22 bug, still live on the other half of the feature. Both callers now go through
  `app.importChannelAndAsk` (loading screen → awaited forced sync → `loading.hide()` →
  dialog), and a test pins that it has EXACTLY two callers and that share.js no longer syncs
  behind `onAdded` — sharing the path is what stops the two from drifting again.
  The three answers are **אישור הכל / אישור ידני / אחר כך** (relabelled from
  אישור אוטומטי / בחירה ידנית; the parent's decision 2026-08-02 kept the third button —
  without it the only way out is the scrim or hardware back, neither discoverable).
  אישור הכל is what ticks the ✅ in the parent's channel list: `refreshChannelsList`
  renders `cb.checked = !!lc.autoApprove`, so the flag IS the checkbox.
  **The channel-approval paths resolve the library scope instead of reading the bare
  `libScope` global** (`currentLibScope`, the same fallback `pendingTotal` already used).
  That global is published by `buildFolders`, i.e. only after a home render — and a share
  can now reach `offerChannelApproval` / `pickChannelVideos` on a cold start, where a null
  scope reads as "this library is empty": no dialog, and a picker with no rows.
  The outcome sentence is pure `plan.channelAddOutcome`, and it NAMES A ZERO too: a
  Shorts-only channel and "nothing arrived" are different facts, the first one permanent
  (Shorts are excluded on purpose). A plain ✅ is left for the single case that earns it —
  nothing new, but the channel does have content the child can see. `diagnoseEmptyChannel`
  does the two IDB reads only when the count is 0, so the common path skips them.
- v1.0.25 — **A FORCED SYNC CHAINS, NEVER JOINS — AND NOW THE CODE ACTUALLY DOES IT.**
  v1.0.21 wrote that sentence in the comment above `syncLibrary` and then shipped
  `if (!opts.force || cur.force) return cur.promise`, which JOINS whenever the RUNNING sync
  is itself forced. The first sync of every launch IS forced (`launchSyncDone`, app.js) and
  takes minutes on a real library — a page fetch per channel logo, up to 40 backfill pages —
  so the collision was ROUTINE, not rare. Everything the parent did inside that window rode
  a run that had already read the library at [sync2.js:266](www/js/sync2.js:266):
  - **adding a channel imported NOTHING.** The run listed the channels before the new one
    existed, finished "successfully", `offerChannelApproval` found 0 pending videos so the
    three-way dialog never appeared, and the parent was told "הערוץ סונכרן ✅" over an empty
    import. Pressing "רענון נתונים" (no run in flight) fixed it — exactly how it was
    reported from the field.
  - **every `refreshAfterAdd` path silently regressed to the v1.0.21 bug**: no
    `srcChannelId` (the video sits in the loose list instead of its channel folder) and no
    `giftRank` (not a 🎁).
  The decision is now pure `plan.planSyncDispatch` → `'start'|'join-running'|'join-queued'|
  'queue'`. **`join-queued` is load-bearing, not an optimisation**: a QUEUED run has read
  nothing yet, so it is guaranteed to observe the caller's write — without it three adds in
  a row would queue three full library sweeps. Measured in the browser 2026-08-02: with the
  old code two overlapping forced calls returned the IDENTICAL promise; with the fix they
  are separate runs, the second starting after the first ends.
  **`onProgress` now fans out to every caller a run serves** (`entry.listeners`). A joined
  caller used to lose its callback entirely — measured: the second caller received zero
  progress events — which is why the add-a-channel loading screen sat frozen on its first
  step for the whole run. A comment cannot fail a test, so `invariants.test.mjs` pins that
  `syncLibrary` delegates to the helper and handles every branch it can return.
  Also: a channel add reporting ZERO now says WHICH zero instead of the reassuring
  "הערוץ סונכרן ✅" that hid this for a release — see `plan.channelAddOutcome` above, which
  is where that decision lives now, so BOTH add paths get it.
- v1.0.24 — **A CHANNEL FOLDER SHOWING 📺 IS A BUG, AND IT HAD TWO INDEPENDENT CAUSES.**
  Reported from the field on @rotemama4kids. NOT the channel and NOT the parser: both
  `yt.fetchChannelMeta` and the keyless `yt.scrapeChannelLogo` return a good avatar for it
  today (verified against the live page), and `extractChannelLogoFromHtml` matches the real
  HTML. The two defects, both now pinned by `plan.planChannelLogo`:
  - **`logoTriedAt` WAS STAMPED FOR AN ATTEMPT THAT NEVER HAPPENED.** The channels.list
    writer stamped it unconditionally — but `fetchChannelMeta` with no key returns empty
    logos WITHOUT making a request, and its error branch does the same. The keyless
    page-scrape fifteen lines below is gated on that field, so the ONLY working fallback was
    suppressed for a WEEK starting on a channel's very first sync — exactly when the parent
    is looking at the new tile. The scrape (the last resort) now owns `logoTriedAt`; the API
    path owns `logoApiTriedAt`; only a real URL stamps `logoFetchedAt`.
  - **A STORED URL THAT WILL NOT LOAD IS WORSE THAN NO URL.** `img.onerror` silently swaps
    in the emoji, and BOTH fetch paths skipped any channel that already had a `logoUrl` — so
    a channel that rebrands (old avatar URL 404s) loses its picture forever. The renderer now
    calls `noteLogoFailure`, and a failure newer than `logoFetchedAt` marks the URL known-bad.
    **The marker lives in `meta` (`db.getLogoFailedAt`/`setLogoFailedAt`), NOT on the channel
    record** — 13 sync call sites read a channel, spend seconds on the network and write the
    whole snapshot back, so a marker on the record is reverted by whichever stage is in
    flight. That is measured, not theoretical: it swallowed the first version of this fix.
    It is per-device by nature anyway. The scrape loop RE-READS the record before writing,
    for the same reason.
  `logoApiTriedAt` being a NEW field is the migration: every channel already on a device
  passes the API gate exactly once after the update, which heals the ones stranded by the
  first defect. Retry budgets differ by cost — API 24h (batched, ~1 unit), scrape 7 days (a
  1.5MB page fetch each). The parent's channel list rendered an EMPTY `<img>` for a
  logo-less channel (not even the 📺); it now shares the same fallback and reporting.
  DECISION (2026-08-01): the `fallbackThumbUrl` stage still requires a LIVE video — a
  thumbnail the parent has not approved must not appear anywhere, so a channel whose whole
  backlog is pending keeps 📺 in the parent's list until the first approval.
  NOT DONE, and deliberately: a candidate chain over the two Google avatar hosts
  (`yt3.ggpht.com` ⇄ `yt3.googleusercontent.com`). It looked necessary because the sandboxed
  preview browser loaded only one of them — but all four host×size forms answer 200 with
  real bytes over the real network, so that was an artifact of the test environment and the
  code would have been speculative complexity justified by a false measurement.
- v1.0.24 — **A DOT THAT MEANS TWO THINGS MEANS NOTHING.** A manual-approval channel already
  parked its new uploads in the queue (`plan.js` `needsApproval`, unchanged) — the failure was
  purely that nobody could TELL. The gate dot lit for `pending > 0 || updateReady` in the same
  red, and the parent screen landed on אודות, so the routine errand (a video the child cannot
  see until someone says yes) was indistinguishable from the rare one and got learned as
  ignorable. Now the dot's COLOUR IS ITS DESTINATION (pure `plan.attentionDot` →
  `'info'|'alert'|null`): **blue** (`.attn-dot-info`, `--brand`) = content waiting, and crossing
  the PIN lands on ממתינים; **red** (the default) = an app update, landing on אודות. A tie goes
  to the content — a child is waiting at the other end of it, and the update keeps its own
  `about-dot` regardless. The `#pending-badge` turned blue to match: a parent who followed a
  blue dot must not arrive at a red count.
  **THE LANDING TAB IS DECIDED BEFORE THE VIEW IS SHOWN.** `enterParent` awaits `pendingTotal()`
  and feeds pure `parentLandingTab(sticky, pending)`; deciding inside `refreshParent` would
  render אודות and visibly jump, because `setParentTab` runs there BEFORE the lists are
  awaited. The override fires on EVERY visit while the queue is non-empty (not once), and an
  empty queue restores the sticky tab so it can never strand a parent who lives in הגדרות.
  Two consequences of awaiting before navigating, both load-bearing: `enterParent` bails
  unless `nav.isActive('pin')` (hardware-back during that yield means the parent changed their
  mind, and replacing whatever is on top would be a real bug), and `pendingTotal` falls back to
  `db.getSources(...).libraryId` when `libScope` is still null — that global is published by
  `buildFolders`, i.e. only after a home render, so asking earlier counted ZERO and reported an
  empty queue that was full. `PARENT_TAB_IDS` moved to plan.js next to the helper that
  validates against it. `refreshPendingList` now ends with `refreshGateDot()`: rejecting the
  last waiting video used to leave the dot lit until something re-rendered the home.
- v1.0.24 — **THE ממתינים QUEUE HAS THE PICKER'S SELECTION, WITH ONE DELIBERATE DIFFERENCE.**
  Per-row `.pick-cb` checkboxes + `#pending-all`/`#pending-none` (סמן הכול / נקה בחירה), whole
  row as the tap target — the same mechanism as `view-pick`. It does NOT reuse `.pick-off`:
  there an unticked row is a video about to be REJECTED so the strike-through is the truth,
  here it is merely outside the current bulk action and dimming half the list would read as
  "already thrown out". Selected rows get `.li-sel` instead. **Nothing is ticked by default**,
  unlike the picker (a freshly added channel is presumed wanted; this queue is a drip being
  triaged, and pre-ticking puts a whole-queue action one tap away under a label that reads
  like a selection). `approve-all`/`reject-all` are SELECTION-AWARE via pure
  `plan.pendingBulkAction`: with nothing ticked they keep their v1.0.4 whole-queue meaning —
  the only way to reach rows past `PARENT_LIST_CAP` — and one tick narrows both and rewrites
  the label, so "דחיית הכול" can never throw out thirty when three are ticked. Selecting all
  200 rendered rows is still a SELECTION, never the 250-row queue. `collectPending` was split
  out of `refreshPendingList` so the handlers can read fresh records WITHOUT re-rendering:
  re-rendering clears the ticks, and cancelling the confirm dialog would then leave the parent
  with nothing selected. The row-click handler skips `e.target.closest('button')` — a tap on
  ✅/🗑️ must never also flip the selection. Selection ids are `scopeId \0 key`: one `yt:<id>`
  can sit in both the shared and the personal scope and `approvePending` takes ONE scope.
- v1.0.23 — **A SHARE FROM ANDROID ASKS WHICH PROFILE, BUT ONLY WHEN THAT CHANGES ANYTHING.**
  `share.handleShare` routed everything to `activeProfileId` with no question. It now consults
  an optional `profileChooser` callback (`app.chooseShareProfile`), gated by pure
  `plan.shouldAskShareProfile(targets)`: **two profiles that follow the same sheet share one
  library scope**, so the video is the same row either way and asking would be noise that
  trains the parent to tap through dialogs. One profile ⇒ never ask. A profile with no
  sources counts as its own destination.
  Choosing also SWITCHES to that profile (decision 2026-08-01), so the picker resolves
  through `activateProfile` and the share's PIN+confirm then runs inside it.
  `renderProfiles({ onPick, title })` is what made this possible — every tile used to
  hard-wire `activateProfile`, so selection and activation were inseparable and nothing could
  ask "which child?". In pick mode the ➕ tile is HIDDEN: creating a profile runs the sheet
  wizard and its own activation, which would abandon the share mid-flight.
  **THE COLD-START PATH DELIBERATELY DOES NOT ASK.** A share arriving with no active profile
  is stashed in Preferences and replayed by `drainShareQueue` — which passes
  `alreadyRouted:true` — because that boot lands on the profile picker anyway and the profile
  the parent taps IS the answer. Asking again would be the same question twice.
  Backing out of the picker writes NOTHING (no stash, no record): `nav.register('profiles')`
  gained an `onLeave`/`onBack` that resolves the chooser with null, so the awaiting share
  cannot hang forever.
- v1.0.23 — **A NEW CHANNEL ASKS THREE QUESTIONS, NOT TWO.** `offerChannelApproval` now
  raises a three-way choice (decision 2026-08-01): **אישור אוטומטי** (everything now and
  every future upload, + the auto-approve flag), **בחירה ידנית** (→ `view-pick`), or
  **אחר כך** (all stay waiting). The third option needed a REAL third modal button
  (`modal-third`, optional `third:` in `ui/modal.js`, `askKid` → `'third'`): mapping an
  answer onto an accidental dismiss would let a child poking the scrim decide what reaches
  them. `.modal-btns` wraps, because three Hebrew labels do not fit one phone row.
  `view-pick` lists every waiting video of that channel with **everything ticked** (a channel
  is usually added because it is wanted, so the job is unticking a few — only safe because
  unticking is now reversible), whole-row tap targets, סמן הכול / נקה בחירה, and a live count
  in the confirm button. Ticked → live; unticked → `'rejected'`. It reuses view-whatsnew's
  skeleton so only the list scrolls and 109 items can never push the confirm button
  off-screen — and **`#view-pick.active` must carry the centering flex**, or the fixed-width
  `.wn-wrap` pins itself to the RTL right edge (measured: 560px at left:720 of 1280).
  The rejected archive lives inside the ממתינים tab as a collapsed `<details>` (`#rejected-box`,
  hidden at zero) with per-row restore ✅ and per-row permanent delete 🗑️, plus
  "מחק לצמיתות" to empty it. `parentRow` renders 🗑️ only when given an `onDelete` — it used
  to bind `undefined` unconditionally, so a caller that omits it drew a dead button.
  Asking is scoped to the paths where the parent is PRESENT (parent screen + share). A channel
  from the SHEET keeps today's behaviour: column C already carries the auto/manual answer.
- v1.0.22 — **ADDING A CHANNEL ASKS ONCE, AND SAYS WHAT ACTUALLY HAPPENED.** A channel
  added in the parent screen is created `autoApprove:false`, so its ENTIRE back catalogue
  landed in the approval queue while the message read "הערוץ סונכרן ✅" — the parent had no
  reason to look in ממתינים, and the child's home stayed empty. Pasting a channel link
  behind the PIN is a deliberate parental act, so `offerChannelApproval()` (app.js) now asks
  once, right after the import: "yes" approves the backlog AND flips `autoApprove` so future
  uploads flow without another visit; "רק לסקירה" keeps them queued. Either way the status
  line reports the real outcome (`N אושרו` / `N ממתינים לאישור`) — a reassuring ✅ over an
  invisible backlog is how this survived to the field. Decision (2026-07-31): ASK, never
  auto-approve silently — it is the one moment before a stranger's whole catalogue reaches a
  5-year-old. The dialog is raised only AFTER `loading.hide()` (modals must never stack), so
  the channel add now awaits its sync instead of firing it into a `.then()`. The pending
  lookup + bulk approve are shared with the channel-list auto-approve toggle
  (`pendingKeysOfChannel` / `approveChannelBacklog`) so the two paths cannot drift.
- v1.0.21 — **A CHANNEL MEANS ITS "VIDEOS" TAB + ITS "PLAYLISTS" TAB. NOTHING ELSE.**
  No Shorts, no live streams. The mechanism is playlist membership, and it is the only
  correct one:
  - YouTube auto-generates siblings of the uploads playlist, addressed by swapping the
    prefix on the channel id: `UU…` all uploads, **`UULF…` long-form only (= the Videos
    tab)**, `UUSH…` Shorts only, `UULV…` live. `quota.longFormPlaylistIdFor` /
    `shortsPlaylistIdFor`. The backfill pages UULF instead of UU — same
    `playlistItems.list` call, **zero extra quota**. UNDOCUMENTED by Google; measured
    2026-07-31 on Cocomelon / Blippi / Super Simple Songs: `UULF ∪ UUSH = UU` exactly,
    no overlap, no leftovers.
  - **NEVER FILTER BY DURATION.** A Short is "≤3 minutes AND square-or-taller"; the API
    exposes no aspect ratio and no `isShort` field at all. 6 of the 15 most recent Super
    Simple Songs LONG-FORM uploads are under 3 minutes (3 of 15 for Cocomelon), so a
    length rule would delete real nursery rhymes — the app's core content. An invariants
    test rejects any ISO-8601 duration parser anywhere in `www/js`.
  - A variant playlist **does not exist** when the channel has no content of that type, so
    a Shorts-only channel answers `404 playlistNotFound` (`fetchUploadsPage(...).notFound`).
    That is information: the channel is marked `noLongForm`, the backfill is closed so we
    stop asking, and the parent's channel list SAYS SO. Deliberately NOT falling back to
    `UU` — that would import the very Shorts being excluded.
  - The RSS incremental path cannot see playlists, so it uses the other free signal: each
    entry's `<link rel="alternate">` is `/shorts/…` vs `/watch?v=…` vs `/live/…`
    (`ytrss.altLinkKind` → `isShort`/`isLive`). Measured 100% agreement with UUSH/UULF
    over 60 videos on 4 channels. Everything here rests on undocumented behaviour, so an
    UNKNOWN signal means INCLUDE: a wrongly hidden video is a bug the parent cannot
    explain, a leaked Short is cosmetic.
  - The **playlists tab is a SOURCE, not a folder layout** (decision 2026-07-31): its
    videos land in the channel's own `ch:<id>` folder, mixed by date. Own budget
    (`PLAYLIST_PAGE_BUDGET`) so it can never starve the uploads pass, walked only after
    `backfillDone`, and resumable per page via `playlistQueue`/`playlistCursor`.
    Two filters are load-bearing: **foreign videos are dropped** (`videoOwnerChannelId
    !== channelId` — the parent subscribed to THIS channel, not to whatever it curated),
    and the channel's own Shorts are dropped via UUSH membership, because
    `playlistItems` carries no Shorts flag. Playlists whose title matches `/shorts?/i`
    are skipped outright.
  - **Duplicates need no new code**: `planMutations` keys on `yt:<videoId>` and its
    per-channel title index also merges same-titled twins WITHIN a run, so the heavy
    Videos-tab∩playlists overlap collapses to one record and one gift (test-pinned).
    Note the price, also pinned: a same-title/DIFFERENT-id twin (an alt mix, a re-upload)
    merges too, and `mergedFrom` makes that permanent — the loser can never be imported.
  - Review fixes, each now a rule:
    - **A PAGE TOKEN BELONGS TO ONE PLAYLIST.** `backfillPlaylistId` travels with
      `backfillCursor`, and `quota.planBackfillPlaylist` RESETS the cursor on a mismatch.
      Reusing a `UU…` token against `UULF…` either skipped a slice of the back catalogue
      and latched `backfillDone`, or was rejected and written back — leaving the channel
      returning `'backfill'` forever, never delivering another video. `playlistId: null`
      means SKIP; substituting `UU…` is what the whole release exists to avoid.
    - **PAGING STATE NEVER TRAVELS TO DRIVE.** `serializeDb` strips `backfillCursor`,
      `backfillPlaylistId`, `playlistCursor`, `playlistQueue`, `playlistsDone`,
      `noLongForm`, and the apply side keeps the LOCAL values. A peer's "playlists
      finished" made another device skip pages it had never walked.
    - **`playlistsDone` REQUIRES A COMPLETE ENUMERATION** (`plan.planPlaylistAdvance`).
      Deriving it from "the queue is empty" made one throttled first call disable the
      source for that channel forever — nothing rearms it. `db.deleteLibraryChannel`
      now rearms the playlist walk and `noLongForm` alongside the backfill.
    - **A MISSING `videoOwnerChannelId` IS REJECTED** (`plan.acceptPlaylistItem`): that
      is what private and deleted playlist entries look like, and they reached the child
      as untappable "Private video" tiles. RSS fails OPEN, playlist items fail CLOSED.
    - **ONE 404 IS A CHANNEL, ALL 404s ARE AN OUTAGE** (`plan.planNoLongForm` +
      `planLongFormOutage`). Only a first-page 404 on a derived id means "Shorts-only";
      every channel 404ing at once means YouTube retired the alias, so nothing is closed
      and no parent is told something false. `noLongForm` is retracted the moment
      long-form content appears.
    - **A FORCED SYNC CHAINS, NEVER JOINS.** `inFlight` used to hand a forced caller the
      running promise and drop its opts, so a share landing inside the launch sync's
      window got no `srcChannelId` and no `giftRank` — the exact bug it was fixing.
    - **`planGifts` CAPS THE OUTSTANDING GIFTS AT `baseline` ON BOTH BRANCHES.** The
      incremental branch had no ceiling, so approve-all / a backfill going live / a
      baseline spent on a near-empty library gifted EVERYTHING. A runaway 🎁 folder is
      now unrepresentable rather than repairable, and the NEWEST arrivals get the ranks.
    - `refreshAfterAdd` refuses to run under a playing video (a forced sync also bypasses
      the per-channel RSS throttle, so it is a full sweep), `parentAdd` AWAITS its sheet
      row before syncing (its own mirror could otherwise tombstone it), and the
      channel-auto-approve bulk path calls it too.
    - Source-level guards may not pin SYNTAX. Three did, and all three broke on a
      refactor that improved the code while a dead filter would have passed them. The
      decisions live in pure `plan.js`/`quota.js` helpers with behavioural tests; the
      only greps left are the ones a test cannot express (no duration parser anywhere,
      no second caller of `db.pageGifts`).
- v1.0.21 field fixes — these are INVARIANTS now:
  - **`pageAnyFolder` PAGES 🎁 TOO.** 🎁 "חדשים" is not a stored folder — no record carries
    `folderId:'new'`, so `folderRange(scope,'new')` is an exact bound matching nothing.
    `renderGridPage` had its own gift branch and `renderWatchGrid` did not, so opening a
    gift left the UNDER-PLAYER GRID EMPTY: the child lost every way to reach the next
    video. The gift case now lives in `pageGiftFolder`, reached ONLY through
    `pageAnyFolder` (still THE one pagination entry point), and `renderGridPage` has no
    special case left. A test pins that nothing calls `db.pageGifts`/`db.pageFolder`
    outside it — a second renderer must never grow a private branch again.
  - **A FRESHLY ADDED RECORD IS INERT UNTIL A SYNC TOUCHES IT.** `srcChannelId` is written
    only by the sync's enrichment stage, and that field is what `groupSinglesByChannel`
    folds a single into its 🎞️/📺 folder by; `giftRank` is assigned only by
    `planProfileGifts`. So a video shared from YouTube (or pasted in the parent screen)
    sat in the loose "סרטונים נוספים" list and was NOT a 🎁 until the parent happened to
    press "רענון נתונים". Every path that makes a record live now calls
    `refreshAfterAdd()` — manual add, share, single approve, approve-all — which forces
    the sync (the 3-min `shouldSync` throttle is exactly what hid this), reloads gift
    state and re-renders. It is SILENT and non-blocking: covering a populated grid with
    the loading screen is the worse bug (v1.0.18). A channel share already synced itself;
    a PENDING share deliberately waits for approval, which syncs then.
  - **THE FIRST REFRESH OF EACH LAUNCH IS FORCED** (`launchSyncDone`, per process). The
    3-min content throttle and the 6h update-check throttle both exist for good reasons
    mid-session, but together they meant reopening the app minutes after the parent edited
    the sheet showed stale content, and a release could stay hidden for a whole day of
    launches. Later home entries keep both throttles. The update check stays `silent`, so
    `update.skip` still suppresses a version the parent declined — only the red dot shows.
    App RESUME also re-checks for a release now: coming back from the background does not
    re-fire the gallery's `onEnter`, so a device left running for days never looked.
- v1.0.4: launch update PROMPT (decline stores `update.skip` per version — the throttled
  check path honors it); one-time Google-connect screen before profiles (`gauth.introDone`
  pref; restores profiles + per-profile sheet via the Drive doc's additive `profileSources`);
  folder tiles restyled + keyless channel-logo scrape (`yt.scrapeChannelLogo`, weekly retry);
  real exit via `KidsNative.exitApp`; attention dots (`gate-dot`, `about-dot` + the pending
  badge inside the parent screen) — see v1.0.24 for what the colours mean now. There is no
  `settings-dot`: the update UI moved to the About tab in v1.0.8 and took the dot with it.
- v1.0.5: in-place delete from the watch page (`watch-delete` → parameterized PIN gate
  `startPin(mode, {onSuccess, replace, title})` — replace:true so back never lands on a
  torn-down player → confirm → deleteVideo in EVERY scope holding the key → home); share
  the app from parent settings (`KidsNative.shareText` chooser → Web Share → clipboard;
  message built by pure `update.buildAppShareMessage` — explainer page first, then the
  APK link, which since v1.0.20 is ALWAYS `update.latestApkUrl()`
  (`/releases/latest/download/kids-player.apk`, `STABLE_APK_ASSET`) and never
  `latest.assetUrl`: a forwarded WhatsApp message outlives its release and must not
  install a frozen build. `test/distribution.test.mjs` pins that link, the website
  button and both release scripts to ONE asset name).
- v1.0.14: parent screen LANDS on "אודות" (`PARENT_TABS[0]`; the panel's initial markup
  must match it or the screen flashes empty). Voluntary support block: two FREE ways to
  help (share / feedback) + `❤️ תרומה למפתח` → `askKid` payment-method choice (an
  accidental dismiss picks nothing) → `platform.openExternal` → `KidsNative.openUrl`
  (http(s) only; the WebView blocks external navigation by design). ALL links live in
  `www/js/donate.js` (`DONATE_LINKS`) — empty string = method not offered, both empty =
  donate button hidden entirely; pure `donateOptions`/`shouldShowDonateNudge` are tested.
  ONE-TIME nudge in the parent screen after 30 days of use (`install.firstSeenAt` stamped
  at first launch, `donate.nudgeDismissed` kills it forever). Never shown to the child.
- v1.0.13: what's-new is a real SCROLLING view (`view-whatsnew`), not the modal (the old
  `alertKid` card had no max-height, so long English bodies overflowed it). Only `.wn-body`
  scrolls — header and button stay put. Notes are PARENT-FACING Hebrew:
  `update.extractReleaseNotes` prefers the `## מה חדש` section of the release body and
  otherwise de-noises the whole body (drops headings, urls, @handles, PR refs, markdown,
  "Full Changelog"); `buildWhatsNew` groups EVERY version above the installed one
  (newest first, cap 8 + `moreCount`). `checkForUpdate` now fetches `/releases?per_page=30`
  (same single call) → `latest.whatsNew` + `update.notesAll` (all versions, for the About
  tab's 🎉 button after an update). Back / "לא עכשיו" CANCELS the update. release.sh /
  release.ps1 wrap the notes argument in a `## מה חדש` heading (default: Hebrew
  "שיפורים ותיקונים"); `scripts/backfill-release-notes.sh` adds Hebrew sections to
  pre-v1.0.13 releases (idempotent, keeps the original body below a divider; needs WRITE
  access — the local gh account has read-only on devfassaf).
- v1.0.12: (a) REMOVAL ROWS — a video inside a channel has no row of its own, so its
  deletion travels as a comment row `# הוסר: <link> — <title>` (`classify.parseRemovalRow`
  → `classifySourceRow` kind 'removed'; old app versions skip comments, so a removal can
  never resurrect content there). A removal row WINS over a video row of the same key in
  the same sheet; the mirror denies those keys and never un-denies them.
  `enqueueSheetRemovalRow` refuses rows that don't round-trip (no dead rows). Bulk
  reject-all deliberately writes NO rows (hundreds would wreck the sheet).
  (b) LOOSE-SINGLE GROUPING — `plan.groupSinglesByChannel` (pure) folds 2+ singles of the
  same channel into a VIRTUAL `grp:<channelId>` folder (🎞️ אוסף chip); one single stays
  loose, so deleting down to one un-groups by itself. Singles of an already-subscribed
  channel are absorbed into its 📺 folder instead. `srcChannelId/srcChannelTitle` come
  free from the videos.list(snippet)/oEmbed calls titles already make (sync enrichment
  stage, ≤100/run, weekly retry). `pageAnyFolder` is the ONE pagination entry point
  (group slices / trimmed flat list / channel+absorbed prepend).
  (c) The sheet wizard ALWAYS asks (no silent adopt): join `<profile>`'s file (one button
  per distinct sheet, PIN-gated) / create (`sheetwrite.sheetNameFor` → "<שם>_רשימת
  סרטונים") / paste link / skip.
- v1.0.11: exit lock (`exitLock` pref, PER-DEVICE, settings toggle) — OS screen-pinning
  kiosk via `KidsNative.lockTask/unlockTask` (HOME is uninterceptable by apps; lock-task
  is the sanctioned mechanism; native exitApp stopLockTask()s defensively first). Exit
  flow when on: confirm → PIN ("קוד הורים ליציאה") → unpin + exit; exit button hidden;
  re-armed at every launch. TV parent screens are D-pad-complete (OK toggles
  checkboxes — the text-field guard exempts checkbox/radio inputs). Google-verification
  kit: docs/site/ homepage+privacy for GitHub Pages + submission walkthrough in
  GOOGLE_CLOUD_SETUP.md שלב 3א (the unverified warning is scope-sensitivity, not code).
- v1.0.10: the sheet is the truth in BOTH directions — deletions too. sheetwrite ops
  queue (append/delvideo/delchannel, reconcileOps latest-intent, flush deletes rows
  bottom-up via batchUpdate then appends with sheet-presence dedupe); sync mirror stage
  (sheetSeen baseline diff, valve alert meta + sources-tab resolution UI); deny-list
  became revocable (see invariants). Channel remove = full cleanup everywhere.
- v1.0.9: Android TV support, same APK (manifest: LEANBACK_LAUNCHER + optional
  leanback/touchscreen + tv_banner drawable). `KidsNative.isTv` (UiModeManager) →
  `platform.isTv()` (dev override: localStorage tv=1) → `html.tv` class = 10-foot CSS
  (overscan padding, 4-col grid ≥900px, big focus ring) + `ui/dpad.js` D-pad focus
  manager (pure geometry in spatial.js — no wrap-around, orthogonal-drift penalty;
  fresh focus prefers GRID content over top-bar chrome). Watch-view remote model:
  top buttons ↕ PLAYER (nothing focused: OK=pause, ←→=seek via `player.handleTvKey`)
  ↕ under-player grid. Sideloading on TV needs the Downloader-app/adb path once.
- v1.0.8: onboarding tour (`view-tour`, once per install via `tour.done` pref; REAL app
  screenshots in www/assets/tour/ — the playwright staging script that made them was
  scratchpad tooling and is NOT in the repo, so they must be re-shot by hand; replay
  from the About tab); sheet-setup wizard after profile creation (`view-sheet-setup`:
  skip / create-a-sheet via `sheetwrite.createSourceSheet` — spreadsheets.create +
  anyone-reader permission + starter # row — / paste-link; PIN-gated; a new profile
  AUTO-ADOPTS an existing family sheet and skips the wizard; restored profiles never
  see it); About tab (app explanation, version+update UI moved from settings,
  `about-dot`, mailto contact, tour replay); what's-new dialog (release notes) before
  every install; data-migrations framework (`dataver.js`, meta dataVersion; step 1 =
  force sheet re-parse); duplicate profile names blocked (`profileNameExists`);
  clear-cache lives ONLY in the sources tab (was in the every-tab footer).
- v1.0.7: interactive share adds — a YouTube share (video OR channel, `classifyShared`)
  opens PIN → confirm → live + sheet row; cancel parks a video as pending, a channel is
  dropped (share.js falls back to silent pending without the handler). `startPin` gained
  `onDone` (fires exactly once — success consumes it before navigation, pin onLeave fires
  cancel). Home search (`search-open` → `view-search`): pure ranking in search.js over
  live records + channel folders, back-from-watch returns to results. Home entry syncs
  (shouldSync now 3 min) + re-offers updates (once per session); installing an update now
  requires the parent PIN. pin-cancel returns to the PREVIOUS view (nav.back), not
  hard-coded gallery.
- v1.0.6: the sheet is the single master list — sheetwrite.js appends manual adds,
  manual channels and approved shares back to it (requires the `spreadsheets` scope in
  GoogleAuthPlugin + edit rights; queue survives offline; published /d/e/ links can't be
  written to). ONE shared "סרטונים נוספים" folder: `absorbMineIntoShared` idempotently
  folds profile-scope 'mine' records into the library 'sheet' folder on every activation
  (deny lists union via `db.copyDenies`; share.js writes lib scope directly when sources
  exist). Channel auto-approve toggle now offers to approve that channel's PENDING videos
  (dialog with count). Channels without a logo get a PERSISTED `fallbackThumbUrl` (oldest
  live video's thumbnail) so folders stay visually distinct.
- The updater reads `devfassaf/kids_player` releases/latest (`UPDATE_REPO` in update.js).
  EVERY release carries **TWO copies of the same APK** (v1.0.19):
  `kids-player-v<X.Y.Z>.apk` (humans + `pickApkAsset`'s exact match) and
  `kids-player.apk` (a STABLE name, because GitHub's
  `/releases/latest/download/<asset>` redirect — what the website's download button
  uses — resolves only an exactly-named asset). Both release.sh and release.ps1
  upload both, and `test/distribution.test.mjs` pins the names together across the
  two scripts and docs/index.html. Publishing by hand with only one file silently
  404s the website button.
- v1.0.18: (a) EVERY BLOCKING WAIT uses the full-screen `view-loading` (horse/rocket/
  balloon/train), not a `.form-msg` line — Google connect, Drive enable/push, sheet
  creation, forced sync, add-channel. `loading.show({title, step, pct})` +
  `loading.progress(p)` consume the `pct` sync2 always emitted; an INDETERMINATE step
  hides the bar rather than freezing it. Always `hide()` in a `finally`, and hide
  BEFORE any modal (they must never stack). The 3-min background refresh on home entry
  deliberately does NOT show it — covering a populated grid is the worse bug.
  (b) TWO TOUR DECKS share `view-tour`: `TOUR_SLIDES` (landing page + 5 screens) and
  `ADD_GUIDE_SLIDES` (how to add content: YouTube share / in-app paste / the sheet).
  Content and ALL bounds arithmetic live in [tour.js](www/js/tour.js) (pure, no imports,
  unit-tested) — app.js holds only the DOM. Only the ONBOARDING deck may write
  `tour.done`. Guide illustrations are hand-authored SVGs in www/assets/guide/, all
  `viewBox="0 0 1280 800"` to match the screenshots (the slide CSS has no max-height,
  so a different ratio pushes the nav off-screen). See v1.0.20 for the guide deck's
  current form.
- v1.0.20 field fixes — these are INVARIANTS now:
  - **A LONE CHANNEL IS STILL A FOLDER.** `renderHome` flattens its single folder into a
    flat video list only for the loose lists (`plan.shouldFlattenHome` → `'sheet'`/`'mine'`).
    The old rule was "exactly one folder, whatever it is", so a library whose only content
    was ONE subscribed channel rendered the whole backfill flat — no 📺 tile, no logo,
    which is exactly what the parent subscribed for. 🎁 alone is never the whole home.
  - **HANDLES ARE NOT ASCII.** `parseChannelRef` accepts `\p{L}\p{N}._-` (YouTube's own
    3-30 rule) and percent-DECODES the segment first: `m.youtube.com/@חלומותחסידיים` and
    the `%D7%97…` form the YouTube app puts on the clipboard both used to be rejected as
    "unsupported link". The stored value is the readable handle, and `yt.channelPageUrl()`
    encodes it exactly once (encodeURI escapes `%`, so a still-encoded handle would become
    `%25D7%2597…` and 404 forever). Keep the literal `@`.
  - **THE GIFT BASELINE NEEDS SOMETHING TO BASELINE.** `plan.shouldRecordGiftBaseline`
    refuses to burn the flag when no record is live yet. Adding a channel syncs while
    everything is still pending, so the flag was spent on nothing: the child got NO gifts
    after approval, and the next sync took the incremental path and gifted the ENTIRE
    backfill. `dataver` step 2 (`plan.planGiftRunawayRepair`) retires such a pile on
    already-affected devices — only above an implausible floor (60), and `giftRank` must
    be DELETED not zeroed (the sparse by_gift index is the 🎁 folder).
    **RANK IS NOT RECENCY** on those piles: only `planGifts`' BASELINE branch sorts by
    `compareForDisplay`; the INCREMENTAL branch (the one that creates a runaway) stamps
    `maxRank+1` while walking `loadMergeIndex`, a cursor over the `[scopeId,key]` primary
    key — i.e. ALPHABETICAL. Ranking the repair by `giftRank` kept an arbitrary dozen and
    retired the genuinely newest videos, permanently (`unwrappedAt` is min-merged forever).
    So `planGiftRunawayRepair` takes `sortKeyOf` and the caller supplies the VIDEOS' own
    recency; giftRank is only the tie-break. STILL OPEN (see the review notes): the step
    runs at boot, before the sync that can create the pile, and nothing ever clears a
    burned `baselineDone`.
  - **THE HOME NO LONGER RE-READS THE LIBRARY PER RENDER.** `buildFolders` needs full
    records (they feed the tiles), and `renderHome` runs on every gallery entry, every
    return from a video and every page flip — a full-store deserialize each time. `db.dataVersion()`
    counts committed writes (bumped inside `tx()` itself, so no write path can forget)
    and `buildFolders` caches its whole derivation against it. Measured with 1020 videos:
    22ms → 1.8ms per render. NEVER cache derived home state against anything else.
    The cache key is `{seq, profileId}` and **BOTH are captured AT ENTRY**: switching
    profile writes only to Preferences, so `dataVersion()` does NOT change across a
    switch and `profileId` is the ONLY cross-profile guard. Reading it at cache-write
    time let a derivation that began as child A get stamped with child B, and B was then
    served A's library with `libScope` pointing at A's videos. For the same reason all
    the derived state (`libScope`, `singleGroups`, `absorbedSingles`, `looseSingles`)
    is built into LOCALS and published only if the profile is still current.
  - Also: the sync's deny set is read once per run instead of once per removed key (it was
    quadratic in accumulated deletions) — and it is `add()`ed to as the loop tombstones,
    because duplicate `# הוסר` rows otherwise re-ran `deleteVideo` and restamped the
    tombstone's LWW `at`. `update.currentVersion()` is memoized — the attention dot was
    making a native bridge round trip on every render.
  - Snapshot import: a PENDING record keeps its exported `homeFolderId` — UNLESS its
    `scopeId` was rejected and downgraded to `prof:`, in which case `'sheet'` becomes
    `'mine'`: the shared folder is raised only for `libScope`, so the record would be
    stored, approvable, and in no folder on any screen. Import also preserves
    `srcChannelId`/`srcChannelTitle`/`srcChannelTriedAt` (without them every 🎞️
    collection dissolves into the flat list) and REFUSES a non-finite `sortKey`
    (`by_folder_sort` takes no NaN key and a string sorts outside `folderRange`, so the
    row counted as imported and was invisible forever).
    Since v1.0.26 **ALL THREE curation states survive the round trip**: 'rejected' used
    to fall into the live branch (`pending ? 'pending' : 'live'`), so a restore put
    every video the parent threw out BACK ON THE CHILD'S HOME — live, in a real folder,
    giftable. A rejected record imports parked in `'~rejected'` with its ORIGINAL
    `rejectedAt`: restamping would restart `planRejectedPurge`'s 30-day clock on every
    restore, and a row exported without one imports without one (no `rejectedAt` =
    never auto-purged — the safe direction). The sheet→mine downgrade applies to it
    exactly as to pending. DENY rows travel as FULL records in both directions
    (`loadDenyRecords`, never `loadDenySet` — the `copyDenies` presence rule) and the
    import MERGES via `drive.mergeDenyRecord` in pure `planDenyImport` instead of
    blind-putting: the old `at: d.at || Date.now()` dropped `removedAt` and restamped
    the event, so a revoked tombstone imported as ACTIVE-and-newest, clobbered a local
    revocation, and the resurrected deny then won every Drive merge — the v1.0.22
    `copyDenies` bug replayed on the snapshot path. A row with no `at` gets 0, never
    "now": a timeless entry must lose to any real event.
  - `sheetwrite.interpretSheetResponse` is the ONE gate for EVERY `values.get` read,
    including the one inside `doFlush` — hand-rolling that one read let an error envelope
    or a sign-in page pass as an empty sheet, so no row matched for deletion, every append
    was re-appended, and `clearFlushed` then dropped the unsent `delvideo` ops whose rows
    were still in the sheet: the next mirror pass read that presence as a re-add and
    resurrected the deleted videos everywhere. An unreadable read ABORTS the flush with
    the queue intact. An error envelope may ride along only with ACTUAL ROWS.
  - **THE WRITES ARE GATED THE SAME WAY (v1.0.26): A WRITE MUST BE PROVEN, NOT MERELY
    NOT-REFUSED.** The batchUpdate and append calls in `doFlush` checked only
    `res.status !== 200` — but `platform.httpRequest` does `r.json().catch(() => null)`,
    so the sign-in interstitial the read gate exists for (a lost grant answering
    200 + HTML) arrived as `{status: 200, data: null}` and COUNTED AS A SUCCESSFUL
    WRITE; a proxied error envelope (200 + `{error:{…}}`) passed too. `clearFlushed`
    then dropped the append whose row never landed, leaving a record that is live +
    sheet-backed + rowless + absent from `pendingAppendKeys` — exactly what the next
    presence-mirror pass tombstones, on every device; and one lost append of a
    50-video library stays under the max(10, 5%) valve, so no parent was ever asked.
    A dropped un-landed DELETE is the mirror image: its row stays in the sheet and the
    next pass reads that presence as a re-add. `interpretWriteResponse(status, data,
    kind)` is the write twin of the read gate — SUCCESS MAY COME FROM EXACTLY ONE
    SHAPE: a 200 whose body is a real object, carries no `error` key, and carries the
    operation's own marker (`updates` for values.append; `spreadsheetId`/`replies` for
    batchUpdate — deleteDimension replies are empty objects, so only the array's
    EXISTENCE is a marker). An error envelope is NEVER proof, even beside a marker —
    unlike the read gate there are no "actual rows" to ride along with — and an
    unknown kind fails CLOSED. Anything else aborts the flush with the queue INTACT
    (the same `abortFlush` the column-A read uses; `clearFlushed` must never run for
    ops whose write was not proven). Retrying is idempotent: a landed delete matches
    no row, a landed append dedupes by sheet presence. Both call sites are pinned
    behaviourally through the real `flushSheetQueue` (a 200+null append and a
    200+envelope batchUpdate each leave their op queued), proven to fail on a
    planted status-only revert of either site.
  - Queue overflow is DATA LOSS and must outlive the next flush: it lives in a durable
    `dropped` counter (not `error`, which every `doFlush` exit overwrites) and the sources
    tab renders it ABOVE the reassuring "pending" line.
  - New test files: `invariants.test.mjs` (import graph acyclic, `tour.js` imports nothing,
    no `search.list`, no `spreadsheets` scope, no paste-a-sheet control, keys.local.js
    gitignored, `parseSourceSheet` has no production caller), `pin.test.mjs`, `yt.test.mjs`,
    `snapshot.test.mjs`. Guards in there must be PROVEN to fail on a planted regression —
    three of them were vacuous: `walk()` collected only `.js` so the `spreadsheets` sweep
    read ZERO Java files (and `native-reference/`, the canonical rebuild copy, still
    declared the scope), the `search.list` patterns matched nothing this repo can write,
    and `importsOf` was blind to `await import()`, which outnumbers static imports here.
- v1.0.20 — the ADD-CONTENT GUIDE is the app's real manual: **18 slides, chaptered.**
  Without it the app is worthless to a parent, so it gets the detail it needs.
  Same `view-tour` mechanism; every `ADD_GUIDE_SLIDES` slide now carries a `chapter`
  (לפני שמתחילים · דרך 1 · שיתוף מיוטיוב · דרך 2 · במסך ההורים · דרך 3 · קובץ הרשימה ·
  אישור ומחיקה). Pure `deckChrome(deck, idx)` picks the chrome: a deck longer than
  `DOTS_MAX` (8) HIDES the dot row and shows a chapter chip + "שלב N מתוך M" (18 dots
  are noise); the onboarding deck keeps its dots and shows no chip. `chapters(deck)`
  derives the chapter table FROM THE SLIDES — never a second hand-kept list — and the
  tests pin that the chapters are contiguous, uniquely titled, and cover every slide.
  IMAGES (decision, not taste): every APP screen is a REAL 1280x800 screenshot
  (`assets/guide/app-*.jpg` + `share-04-pin.jpg` / `share-05-confirm.jpg`), staged
  through the live UI with playwright — scratchpad tooling, NOT in the repo, so they
  must be re-shot by hand. ONLY what the app doesn't render stays a drawing: YouTube's
  share button, Android's chooser, the spreadsheet columns, the Drive folder. A drawn
  parent screen sends parents hunting for a button that looks like nothing on screen.
  A test pins that every slide's asset EXISTS in `www/` and that app steps are
  photographed rather than drawn. Entry points: the parent screen (`guide-add`), the
  last onboarding slide (`tour-more`), the About tab — and the child's EMPTY home
  (`#empty-guide`, no PIN: reading adds nothing), which is where a stuck parent is.
- v1.0.19 — ⚠️ **HISTORY: everything in this block about the sheet itself is GONE (v1.0.38).**
  `sheetwrite.js`, `starterRows`, `SHEETS_FOLDER_NAME`, `parseSourceSheet`, `sync.js` and the
  app-created spreadsheet no longer exist; the read gate lives on only inside `sunset.js`
  until 2026-09-10. **The one rule here that is still LIVE and load-bearing is the first
  sentence** — `drive.file` is the only OAuth scope, and it must never grow. The rest is kept
  for its lessons (an unreadable response is never an empty one; a write must be proven, not
  merely not-refused) — those doctrines still govern `interpretSheetResponse`,
  `interpretDriveDoc` and `parseLinksFile`.
- v1.0.19 — **`drive.file` IS THE ONLY OAUTH SCOPE.** `spreadsheets` is classified
  SENSITIVE and was the sole cause of the "Google hasn't verified this app" screen.
  Verification was not an option: it needs a DNS-level Search Console Domain
  Property and the site is on `github.io`, whose DNS we don't control. Consequences,
  all load-bearing:
  - The app writes ONLY to sheets it created itself — `drive.file` is per-file and a
    pasted third-party sheet returns `403 appNotAuthorizedToFile`. **Pasting a sheet
    link is therefore GONE** from both the wizard and the sources tab. Never re-add
    it, and never re-add the `spreadsheets` scope to make it work: that brings the
    warning screen back for every family.
  - The only two writable sources: create a new list, or join a list this app
    already created for another profile ON THIS DEVICE/ACCOUNT. A different Google
    account cannot write to it (read-only), by design.
  - READS ARE AUTHENTICATED (`sheetwrite.readSourceSheet` → Sheets API `values.get`),
    not a public CSV export. So sheets are **no longer shared "anyone with the link"**
    — previously every family's playlist was world-readable to anyone with the URL.
    `readSourceSheet` THROWS on any non-200 and that is load-bearing: the throw keeps
    `sheetParsed` false so the presence-mirror can't read "unreadable" as "emptied".
    Never soften it to a silent `[]`. Since v1.0.20 the whole decision is pure
    `interpretSheetResponse(status, data)`: **emptiness may come from exactly ONE input**
    — a clean 200 with no `values` key. A markup body (`looksLikeHtml`, a lost grant
    answering 200 with a sign-in page), a JSON error envelope on a 200, a non-array
    `values` and an unparseable body all THROW instead of guessing `[]`.
  - `parseSourceRows(rows)` is the parser. `parseSourceSheet(text)` has NO production
    caller (verified) and is kept only for the tokenizer tests — do not wire it back
    to a fetch. `sync.js` is likewise dead in production. Sheets-API rows are RAGGED (trailing empty cells
    omitted) — both must tolerate that without throwing.
  - `starterRows()` writes a real COLUMN HEADER (A=link, B=display name, C=auto/manual)
    plus how-to lines into every new sheet. Every one starts column A with `#` so
    `classifySourceRow` skips it. Three properties are test-pinned: A always starts
    with `#`; NO line may contain a removal marker (הוסר/removed/deleted) or
    `parseRemovalRow` would deny the example link's key for every device; and they
    never shift `rowIndex` (videoOrdinal counts video rows only, so sortKey is safe).
  - App-created sheets live in the Drive folder `רשימת השמעה לאפליקציה הסרטונים שלי`
    (`sheetwrite.SHEETS_FOLDER_NAME` / `ensureSheetsFolder`). The Drive DB
    (`kids-player-db.json`) deliberately stays OUT of it: the folder is what a parent
    would share with a partner, and sharing it would hand over the whole database.
    Share per FILE, never the folder.
- v1.0.18 data-loss fixes — these are INVARIANTS now, not just fixes:
  - A sheet body that `looksLikeHtml` (csv.js) is a FETCH FAILURE, never an empty
    sheet: an unshared sheet 302s to a permission page that returns HTTP 200 + HTML,
    and parsing that as "the parent emptied the sheet" deleted whole libraries.
  - `planSheetMirror` valves on `disappeared === localTotal` REGARDLESS of size. The
    old `> max(10, 5%)` floor meant a child owning ≤10 things was wiped silently.
  - `deleteLibraryChannel` rearms `backfillCursor/backfillDone` once no library
    subscribes — otherwise a re-added channel only ever returns its RSS window.
  - `flushSheetQueue` is serialized per library and clears ONLY the ops it wrote
    (pure `remainingAfterFlush`). Clearing the whole queue destroyed un-sent deletes,
    which resurrected deleted videos everywhere via the mirror's `unDenyKeys`.
  - `enqueueOp` reconciles BEFORE capping so the cap counts distinct ENTITIES, and the
    cap keeps the OLDEST intents (`planQueue`, pure): head-dropping discarded the
    parent's earliest deletions — their rows stayed in the sheet, the next mirror read
    that presence as a deliberate re-add and `unDenyKeys` resurrected everything, on
    every device. At capacity the op being REFUSED is the newest one, at the same moment
    `queue-overflow` reaches the sources tab. Bulk callers pass `{flush:false}`
    and flush ONCE at the end — a record that is live + sheet-backed + rowless is
    exactly what the mirror tombstones, so that window must close in one tick.
  - `adoptLibraryScope` refuses to migrate when ANOTHER profile still points at the
    old scope: `lib:<fnv1a(sheet)>` is shared, and `moveScope` deletes its source.
  - `moveScope` unions tombstones BEFORE deleting (an interruption used to lose the
    deny-list forever, and nothing retries).
  - `fsDownload` mkdirs its own parent directory — `downloadFile` ignores
    `recursive:true` on Android. This was the known-unaudited `media.js` item and it
    was real: direct-file video caching never worked on device.
  - `playItem` issues a monotonic `playSeq`; `playYouTube` bails if superseded after
    `await loadYouTubeApi()`. Otherwise a second tap during the API load mounted a
    second player+HUD (breaking the setupHud-twice invariant) and left an orphan
    firing a stale `onExit`.
  - The search index is derived from the SAME `folders` array the home screen renders
    — re-deriving it left absorbed-singles channel folders on screen but unfindable.
- Push access: the local `gh` account may be READ-only on `devfassaf/kids_player` → push a branch to
  the `AssafFaybish/kids_player` fork (`git push fork <branch>`) and open a PR.
