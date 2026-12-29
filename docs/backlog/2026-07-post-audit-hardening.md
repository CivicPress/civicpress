# Post-audit hardening backlog — tracker

Source: 2026-07-14/15 "what's left" sweep after the 2026-07-02 FA-\* audit
closed (105 findings, none critical-security-tier). Full per-finding evidence
lives in the sweep journal; this file tracks execution state per batch. Worked
top-down in thematic batches on `refactor/phase-7-post-audit-hardening`
(monorepo) and `refactor/phase-5-post-audit-hardening` (BroadcastBox HW repo);
verified batches merge to `main`.

Status legend: `[ ]` open · `[~]` in progress · `[x]` landed+verified · `[-]`
dropped (reason inline)

## DO FIRST

- [x] **Tier A landed on `refactor/phase-7b-tier-a` (`9572520`)** — pragmas +
      git mutex + session revocation; see the commit body for the four latent
      bugs FK enforcement exposed. **Audit-trail correction to that commit
      message (skeptic-verified):** the FA-CORE-008 idempotency-key collision it
      describes affected _directly-executed_ saga contexts lacking
      `metadata.draftId` (core's saga-e2e tests + the documented direct-saga
      convention) — NOT the API/record-manager publish path, which supplies
      `metadata.draftId` and never collided. Optional follow-up (deliberate
      key-rotation, 5-min dedupe gap): include `targetStatus` in derived publish
      keys — same-draft publish-vs-archive currently share a key. **That
      follow-up is DONE (phase-7e) and superseded** — the publish key is now
      scoped to the draft's full content + target status; see the Improvements
      entry below.
- [x] **CI on both repos** — GH Actions `ci.yml` in monorepo (pnpm frozen
      install → core-first build (core↔storage workspace cycle defeats pnpm's
      topo ordering from clean) → `-r build` → lint → registry:check →
      root(serialized, 5-file quarantine)+UI+storage+broadcast-box+transcription
      vitest suites, ffmpeg installed) and in BroadcastBox (install-locked →
      deterministic deps-check → protocol-check vs sparse-checkout of the public
      monorepo → non-hardware pytest; second job: frontend install + typecheck +
      build). **BroadcastBox side GREEN on the real runner (PR #1)** after two
      CI-only fixes the dry-run surfaced: httpx2 missing from the hash-locked
      dev deps, and frontend/pnpm-lock.yaml gitignored as a "build artifact"
      (now tracked). SHA-pinned actions; push triggers on `main` + `renovate/**`
      so Renovate branch-automerge is gated (default `ignoreTests: false`; note
      Renovate has never actually run on the repo yet — no bot
      commits/branches). Pre-commit hook slimmed to lint-staged +
      registry:check. `.npmrc:29` jammed-key fixed + `use-node-version` synced
      to `.nvmrc` (22.22.3). **Remaining:** required-status-checks branch
      protection needs repo admin (current token lacks it) — see PR bodies for
      the exact `gh api` commands (status checks only; requiring PRs would
      disable Renovate branch automerge). **Tier A CLOSED 2026-07-20** — the
      three boxes below were landed by the Tier-A commit above and were simply
      never re-ticked; re-verified from source + green tests this session (see
      per-item notes).

- [x] SQLite pragmas (`foreign_keys=ON`, WAL, `busy_timeout=5000`) on every
      connection — `core/src/database/__tests__/sqlite-pragmas.test.ts` (4
      tests: pragma values, a real orphan-insert rejection, declared ON DELETE
      CASCADEs firing, and `record_locks` deliberately FK-free so draft ids stay
      lockable).
- [x] Serialize git mutations (git mutex / `git:repo` lock) + different-record
      saga concurrency test
- [x] Session revocation (`deleteUserSessions` on logout + password change) —
      `tests/core/session-revocation.test.ts` (7 tests).
- [x] **Required-status-checks branch protection on the monorepo — ALREADY DONE;
      this entry was stale.** Verified 2026-08-10 against the API: a repository
      **ruleset** named `main` (id 19597452) has been `active` since
      **2026-07-23**, targeting `~DEFAULT_BRANCH`, with rules `deletion`,
      `non_fast_forward` and `required_status_checks` — requiring **`build-test`
      AND `truth-check`**, `strict_required_status_checks_policy: true` (branch
      must be current before merging) and **no bypass actors**.

      ⚠️ **Why it kept looking open:** protection comes from a *ruleset*, not
      classic branch protection, so `GET /repos/:o/:r/branches/main/protection`
      returns **404** while `GET /repos/:o/:r/branches/main` reports
      `"protected": true`. Checking the classic endpoint — the obvious thing to
      do — says "unprotected" and is wrong. Query
      `GET /repos/:o/:r/rulesets` instead.

      Still open for the **device/BroadcastBox repo**, which has no protection
      (see [[broadcast-box-hw-open-work]]).

- [x] **⚠️ `truth-check` was a REQUIRED status check with a paths filter — a
      deadlock. FIXED 2026-08-10.** `truth-check.yml` runs on `pull_request`
      only for `docs/**`, `scripts/audit-truth-check*`, the workflow itself, or
      `Makefile`. Because the ruleset requires the `truth-check` context on
      every PR to `main`, a PR that touches none of those paths waits forever on
      a check that will never report — the classic
      required-check-plus-paths-filter deadlock. Not hypothetical: it blocks any
      code-only release PR.

      (The 2026-08-10 develop→main PR is unaffected — it touches four `docs/`
      files, and the gate passes: `audit-truth-check: PASS`.)

      **Confirmed against history, not just reasoned:** across the last 12
      merged PRs, every one touching a filtered path reported a `truth-check`
      context and **PR #24, which touched none, has no `truth-check` context at
      all** — an equivalent PR today could never merge to `main`.

      **Fix: the `paths:` filter is gone from the `pull_request` trigger**, so
      the check always reports. That was the cheap end of three options (the
      others being a skip-job reporting the same context, or dropping it from
      the required set) — the job is a shell scan that finishes in ~10s, so
      running it on every PR costs nothing worth protecting, and it adds no
      moving parts.

      ⚠️ `build-test` never had this problem: `ci.yml`'s `pull_request` trigger
      carries no paths filter, so it always reports. Any future required check
      must satisfy the same rule — **required contexts cannot be conditional.**

- [x] **`v0.3.0` was released but never tagged — DONE, tag now exists.** Found
      2026-08-10 during a close-out audit; verified 2026-08-10 that `v0.3.0` is
      now present both locally and on the remote, pointing at the candidate
      commit named below (`dd487eb`). The release provenance between v0.2.1 and
      v0.3.1 is no longer broken. Original entry follows. `CHANGELOG.md` carries
      a full `## [0.3.0] - 2026-08-04` section and the release commit
      `b38b636 chore(release): v0.3.0` is on `main`, but no `v0.3.0` tag exists
      locally or on the remote — every other release has one, so
      `git checkout v0.3.0` fails and there is a hole in the release provenance
      between v0.2.1 and v0.3.1.

      Candidate commit: **`dd487eb`** (`Merge pull request #28 from
      CivicPress/develop`). That follows this repo's own convention — `v0.3.1`
      points at the merge-to-main commit (`c27a410`, PR #31), **not** at the
      `chore(release)` bump. Verified `dd487eb` contains the `b38b636` bump, is
      on `main`, and precedes the `v0.3.1` tag commit.

          git tag -a v0.3.0 dd487eb -m "v0.3.0" && git push origin v0.3.0

      Deliberately left for a maintainer: a release tag is effectively permanent
      and pointing one at the wrong commit is worse than its absence.

## Tier B — security correctness

**TIER CLOSED 2026-07-20.** All seven were already implemented — they landed
inside the Tier-A / Tier-C / CI batches without their boxes being re-ticked, so
this tier read as "7 open" when nothing was. Each was re-verified from source
this session and its covering test run green; the one genuine gap found (B3 had
no regression test) was filled.

- [x] Password-strength policy dead code → centralize in PasswordOps —
      `AuthConfigManager.validatePassword` is the single implementation;
      `PasswordOps.validatePasswordPolicy` is its only caller and `AuthService`
      delegates to that. A repo-wide sweep found **no** password validator
      outside this chokepoint. Covered by `tests/core/password-policy.test.ts`
      (4) + `tests/api/password-policy-routes.test.ts` (3).
- [x] OAuth links by username only → match `(auth_provider, provider_user_id)` —
      `oauth-ops.ts` matches on the stable provider identity via
      `getUserByProvider`, with legacy same-provider adoption allowed ONLY when
      the provider supplied a stable id. Covered by
      `tests/core/oauth-linking.test.ts` (6 tests, incl. "does NOT take over a
      local password account with the same username" and the no-stable-id
      refusal).
- [x] Generic-500 branch leaks raw `error.message`; route
      config.ts/notifications.ts through redacting helper — every 500 in
      `config.ts` returns a fixed generic string and `notifications.ts` keeps
      the SMTP error in the audit record only. **Gap closed 2026-07-20:** this
      had no regression test, so `tests/api/config-error-redaction.test.ts` (4
      tests) now pins the generic bodies and asserts no resolved path / `ENOENT`
      / stack marker reaches the wire. (The `InvalidConfigTypeError` 400
      reflects the caller's OWN input back, which is a controlled validation
      message, not disclosure — the test asserts that shape deliberately.)
- [x] Role-hierarchy cycle detection (visited set) — circular roles.yml
      currently denies all perms via swallowed stack overflow — implemented as
      an ancestor-**path** set (not a global visited set) plus a memo, so a
      legal diamond is not mistaken for a cycle. Covered by
      `tests/core/role-cycle.test.ts` (3 tests, incl. the diamond case).
- [x] `setMockUser()` backdoor stripped behind `import.meta.dev` — the UI helper
      was deleted outright and simulated auth is gated by
      `simulated-auth-policy.ts` (a runtime env policy, which is stronger than
      the `import.meta.dev` this line proposed). Covered by
      `core/src/auth/__tests__/simulated-auth-policy.test.ts` (6) +
      `modules/api/src/__tests__/bypass-auth-guard.test.ts` (5).
- [x] Executable uploads: warning → deny — `validation.ts` pushes executable
      extensions to `errors` (→ `valid:false`), so the upload is refused.
      Covered by the storage characterization test ("REJECTS executable
      extensions outright (post-audit hardening: was warn-only)"), incl. the
      wildcard-folder case.
- [x] Realtime: enforce `max_rooms`; set WS `maxPayload` — `maxPayload: 10 MiB`
      on the WebSocketServer (the ws default ~100 MiB was a one-message
      memory-DoS surface) and room creation refused at the cap while joining an
      EXISTING room still succeeds. Covered by
      `modules/realtime/src/__tests__/connection-limits.test.ts` (7).

## Tier C — correctness bugs (SCOUTED 2026-07-16, file:line below)

**Batch 4 landed on `refactor/phase-7d-tier-c` (stacked on #17):** all 9
findings below fixed across 4 thematic commits + a role-manager diamond
follow-up. (Storage, config+CLI, API-routes clusters + saga/BB/notifications.)

- [x] Storage streaming (`modules/storage/.../streaming-ops.ts`): GCS missing
      from the switch (L142-180, throws at L178); stream path bypasses
      failover/retry/metrics (calls uploadStreamTo\* directly, no
      StorageFailoverManager); S3/Azure streamed `size` persisted as 0
      (L164/L176 `request.size||0`, comment "provider will set size" is false →
      breaks quota)
- [x] `updateFile` (`file-mgmt-ops.ts:273-291`) never invalidates folder cache
      (dead `invalidateFile` at `storage-metadata-cache-adapter.ts:124`);
      failover-on-read returns `null` as "success" so it never fails over to the
      provider holding the object (`download-ops.ts` L159/L191/L306 return null;
      `storage-failover-manager.ts:100` treats resolved null as success)
- [x] `CIVIC_DATA_DIR` (`central-config.ts:144-156`): early-return hardcodes
      sqlite path AND skips the entire `.civicrc` load/merge (drops `auth` + all
      other config)
- [x] CLI login token (`login.ts:163-177` / `auth.ts:80-95`): never writes
      `~/.civicpress/token` that `resolveToken` reads (`auth-utils.ts:31-38`);
      human mode never prints the token either
- [x] geography `/linked-records` (`geography.ts:448-499`, cap L27) loses rows
      past 1000 + wrong total/totalPages; `/records/:id/raw`
      (`read-handlers.ts:374`) missing `optionalAuth` → editors always treated
      as public
- [x] record-history filter: no-op `.replace('/','/')` substring match
      (`history.ts:103,263`); CLI `civic history` ignores the record arg
      entirely (`history.ts:70`). Fix = pathspec-scoped `GitEngine.getHistory`
      (`git-engine.ts:139`)
- [x] publishDraft ordering (`publish-draft-saga.ts` steps L552-559):
      DeleteDraftStep (L402) runs after the irreversible CommitToGitStep (L362,
      isCompensatable=false) with a log-only no-op compensation (L423) → DB
      hiccup loses a committed record's draft unrecoverably
- [x] BB device health-monitor + stale-reaper implemented
      (`device-connection-tracker.ts:304`/`335`) but never started in
      production; wire at the tracker factory
      (`broadcast-box-services.ts:294-310`)
- [x] **UI cluster — DONE 2026-07-20.** All three, each with a regression test
      proven to fail against the pre-fix source:
  - **`useMarkdown` heading inline formatting:** `renderer.heading` built the
    heading body by concatenating each inline token's raw `.text`, so every
    inline construct inside a heading was silently dropped —
    `## Budget **2026**` lost its `<strong>`, links lost their `<a>`, code spans
    their `<code>` — and the raw source was emitted unescaped. Now rendered via
    `this.parser.parseInline(tokens)` (declared with `function` so `this` binds
    to the renderer). Also hoisted `marked.use({ renderer })` to module scope:
    it appends to the extension list on the shared `marked` singleton, so
    calling it inside the composable re-registered the renderer on **every**
    component setup and accumulated without bound. +5 tests.
  - **Autosave timer unmount:** `onUnmounted` called only `stop()`, which
    detaches the deep watcher and nothing else. The exponential-backoff retry
    chain (2s/4s/8s) and an already-armed debounced save both survived it, so a
    save could fire **after** the component unmounted and PUT stale form state
    over a record the user had navigated away from. Added a tracked timer set +
    a `disposed` latch checked by every save path, exposed as `dispose()` and
    wired to `onUnmounted`. +3 tests.
  - **Editor host collab-vs-CM latch:** this was the serious one. The decision
    was a live `computed` chained to the content-loss guard over
    `props.modelValue`, which changes on every keystroke — so typing a construct
    the schema can't preserve (a raw `<div>`, a footnote) flipped it false
    MID-SESSION and the `v-if` tore down the mounted collaborative editor,
    dropping the realtime room, remote cursors and undo history, then swapped
    back when the character was deleted (flapping as the user typed). The
    guard's question is "may THIS record be opened collaboratively?", so it is
    now latched once per record against the content as loaded, re-taken only
    when `recordId` changes. SSR behaviour unchanged. +4 tests.
- [x] **HW multi-output ffmpeg filtergraph pad reuse (`[v_wm]` mapped twice) —
      DONE 2026-07-20** (in the separate BroadcastBox HW repo).
      `_build_ffmpeg_command` appended `-map <video_map_label>` for every
      additional output group; when video comes out of `-filter_complex`
      (watermark / PiP / VAAPI hwupload) that label is a filter output **pad**,
      which can only feed one consumer — so any watermarked recording+RTMP
      capture died at startup with "Output with label 'v_wm' does not exist in
      any defined filter graph, or was already used elsewhere". The audio side
      already knew this rule (it maps the raw input for extra groups) but video
      had no raw equivalent. Fixed by splitting the pad into one branch per
      output group (`[v_wm]split=2[vout0][vout1]`) and re-pointing the first
      group's map. Confirmed against real ffmpeg 6.1.1 (old: 0-byte mp4 + hard
      failure; new: both outputs written). Only affects the multi-output branch
      — a single output takes the `len(output_list) == 1` path and is untouched.
      `_build_pip_compositor_command` already split correctly and was left
      alone.
- [x] `.npmrc:29` jammed keys (folded into CI batch — trailing
      `strict-peer-dependencies=false` never parsed; dropped it, preserving
      effective config)
- [x] Notifications: empty recipient dispatched silently
      (`notification-service.ts:278-292` returns '', no guard in sendToChannel
      L262); SMS/Slack config declared (`notification-config.ts:51-66`) but only
      email channel implemented → "Channel not found" throw if enabled

## Tier D — small, batchable

- [x] **`acquireLock` TOCTOU — DONE 2026-07-17 (phase-7h).**
      `DatabaseService.acquireLock` did
      `DELETE expired → getLock check → INSERT OR REPLACE → return true`, so two
      concurrent callers both saw "no active lock" and both wrote → two holders
      of one record lock. Replaced with a single atomic
      `INSERT … ON CONFLICT(record_id) DO UPDATE … WHERE expires_at <= ?`;
      `changes` decides the winner. Also fixed a latent bug: expiry is stored as
      `toISOString()` but was compared to SQLite `CURRENT_TIMESTAMP`
      (incompatible ordering) — now ISO-to-ISO. Tests
      (`database-service.test.ts`): 12 concurrent acquirers → exactly 1 wins;
      held → refuses; expired → re-acquirable (proven to fail on the old code).
- [x] **Quota-check TOCTOU — DONE 2026-07-20.** `QuotaManager.checkQuota` was
      enforced (storage-001) but was a read-then-decide with no reservation, so
      N simultaneous uploads to a near-full folder each passed and jointly
      exceeded the quota by up to N×maxFileSize. Implemented the deferred
      **reservation counter**: `reserve()` reads usage (the only awaits) and
      then runs a **fully synchronous** admit — counting outstanding
      reservations as used and recording the new one in the SAME event-loop turn
      as the decision that granted it, so the next caller to resume already sees
      it. `release()` is called from a `finally` in both `upload-ops` and
      `streaming-ops`, on the success path _after_ `createStorageFile`, so there
      is no window where bytes are neither reserved nor measured. Leak-proof via
      a 15-min TTL: a caller that dies between reserve and release has its
      headroom reclaimed (and the reclaim is logged). `checkQuota` is retained
      for compatibility and is now reservation-aware, but is documented as the
      non-reserving path. +8 tests, including 3 concurrent 4KB reserves into a
      10KB folder admitting exactly 2, the global-limit equivalent, TTL
      reclamation, and a characterization test showing concurrent `checkQuota`
      still over-admits (which is _why_ the upload paths must reserve).
- [x] **BB in-flight commands rejected on disconnect — DONE 2026-07-17
      (phase-7h).** `DeviceCommandService` now tags each pending command with
      its `deviceUuid` and exposes `rejectPendingForDevice()`;
      `DeviceRoomHandler.onDisconnect` calls it, so a command awaiting an ack
      from a device that just dropped fails fast (→ `{success:false}`) instead
      of blocking for the full command timeout.
- [x] **BB unknown-ack raw payload redacted — DONE 2026-07-17 (phase-7h).** The
      `unknown-ack` `coreWarn` logged `JSON.stringify(ack)` raw; now
      `JSON.stringify(redactSecretFields(ack))` (an unmatched ack is exactly the
      malformed/spoofed-frame path, and an ack payload can carry a stream_key).
- [x] **HW QR f-string; `_untrack_pid` Process-vs-pid; subprocess type-hint —
      DONE 2026-07-20.**
  - **QR "f-string": the bug as written does NOT exist.** An exhaustive
    `tokenize` scan of every `.py` under `src/` found **zero** non-f-prefixed
    literals containing `{ident}`, and `git log -S` shows the one QR string has
    been an f-string since it was introduced. The real defect in that same line
    was that the QR payload was **hand-rolled JSON built by interpolation**,
    while the scanner (`QrScanner.vue`) does a bare `JSON.parse` — so an
    operator-supplied `civicpress_url` containing a `"` or `\` produced a
    malformed document and every scan failed as "invalid QR code". Replaced with
    `json.dumps(..., separators=(",", ":"))`; byte-identical for well-formed
    URLs, so the frontend contract is unchanged. +5 tests.
  - **`_untrack_pid`:** the preview→recording handoff passed the `Process`
    **object** where an int pid was expected. `set.discard()` raises nothing on
    a miss, so it silently did nothing and the dead preview PID stayed in
    `_child_pids` forever — and that set is `SIGKILL`ed just before
    `os._exit()`, so a PID the OS had since recycled onto an unrelated process
    was a standing kill target. The audio sibling two lines below was already
    correct.
  - **subprocess type-hint:** five sites annotated the handle from
    `asyncio.create_subprocess_exec` as `Optional[subprocess.Process]` — the
    stdlib `subprocess` module has **no** `Process` attribute (it has `Popen`);
    the correct type is `asyncio.subprocess.Process`. Verified empirically that
    the annotation is inert at runtime (attribute-target annotations in a
    function body aren't evaluated), so this was mypy/IDE-only and correctly
    ships without a test.
- [x] **HW Wi-Fi PSK off nmcli argv; reject plain-http enrollment — DONE
      2026-07-20.**
  - **Wi-Fi PSK off argv:** `POST /api/network/connect` built
    `nmcli device wifi connect <ssid> password <psk>`. `/proc/<pid>/cmdline` is
    world-readable, so any local account (or anything sampling `ps`) could lift
    the PSK for the duration of the connect. The codebase already refused to
    _persist_ the PSK (FA-HW-011); argv was the remaining leak. Now uses
    `nmcli --ask` with the secret fed on **stdin**, so it only ever exists in
    the process pipe. +3 tests asserting the PSK appears in no argv token. **⚠️
    NEEDS A BENCH CHECK BEFORE SHIPPING:** `nmcli` is not installed in the dev
    VM, so it could not be smoke-tested that `--ask` reads the secret from a
    non-TTY pipe rather than demanding a terminal. This is the standard
    documented pattern and nmcli uses readline (which accepts non-TTY stdin),
    but it is unverified on hardware — if `--ask` turns out to require a TTY
    this would break Wi-Fi onboarding, so verify on a real appliance.
  - **Reject plain-http enrollment:** enrollment POSTed the one-time pairing
    code and received the device's long-lived bearer token over whatever scheme
    was configured, with **no** scheme check — over `http://` both are readable
    and forgeable on-path. `main.py` already enforced this floor (FA-HW-009) on
    the **WebSocket** leg; the enrollment leg was simply never covered. Added
    the gate at the single network choke point (so it covers both the API route
    and `scripts/configure_device.py`), following the existing carve-out
    convention exactly: loopback always allowed, remote cleartext only via the
    explicit `ALLOW_INSECURE_TRANSPORT=true` opt-in (default `False`) — never a
    blanket bypass. +7 tests, incl. asserting the enrollment code never left the
    device on the rejected path.
- [x] **`GET /api/users` limit cap + no 403 perm dump — DONE 2026-07-17
      (phase-7h).** The 403 echoed the caller's full resolved permission set (a
      "DEBUG" info-disclosure) — now a plain "Insufficient permissions to list
      users". `limit` was uncapped (`Number(limit)` straight into the query) —
      now capped at 200 with NaN/negative coercion.
- [x] **Backup storage-files helpers DB-connection leak — DONE 2026-07-17
      (phase-7h).** `exportStorageFilesTable`/`restoreStorageFilesTable` each
      opened their OWN `DatabaseService` and never closed it (one leaked
      connection per backup/restore). Both now close in a `finally`.
- [x] BroadcastBox stray `-` file (botched `uv pip compile -o -` output) removed
      in CI batch

## Improvements

- [x] **Tier-A skeptic deferrals — ALL FOUR CLOSED 2026-07-20** (per-clause
      notes follow the original text below): realtime/WS connections established
      before a revocation stay live until they reconnect — publish a revocation
      event the realtime server subscribes to (defense-in-depth); session-token
      signatures are optional-if-present (unsigned tokens accepted even when a
      secretsManager exists — require them once minted-signed); backup fidelity
      under WAL — `fs.cp` copies the `-wal`/`-shm` sidecars but a mid-write copy
      is fuzzy; checkpoint or `VACUUM INTO` from a live connection; UX:
      self-service password change logs the requester out everywhere — mint a
      fresh session or show a deliberate re-login message; ~~idempotency:
      include `targetStatus` in derived publish keys~~ **DONE 2026-07-17
      (phase-7e), and superseded:** the publish key is now scoped to the draft's
      full content + target status (not just user/draftId), so an
      edit-then-republish within the 5-min dedupe TTL is no longer swallowed as
      a duplicate — see the QUARANTINE BURN-DOWN entry under Test & CI health.

  **Closure notes (2026-07-20):**
  - **Realtime revocation event — DONE, both halves.** The realtime server now
    subscribes to `auth:sessions:revoked` and tears down live sockets, and core
    now EMITS it: `SessionOps.deleteUserSessions` fires the hook after the
    delete, with an optional `HookSystem` threaded through `AuthService`
    (`initializeHooks`, mirroring the existing `getSecretsManager` "wired later"
    idiom rather than changing the constructor) and wired in
    `civic-core.getAuthService()`. Emission is best-effort: the rows are already
    gone by then, so a broken listener must not turn a successful revocation
    into a thrown error at the call site. Two supporting realtime fixes were
    needed to stop this being cosmetic — `ws.close()` only STARTS a handshake
    and the peer has ~30s to answer, during which a stalling client could keep
    pushing Yjs updates, so revocation runs the canonical teardown eagerly and a
    liveness gate drops frames from de-registered connections.
  - **Session-token signatures now REQUIRED — DONE, and the same flaw existed
    for API keys.** `unwrapToken` read
    `if (secretsManager && token.includes('.'))` and otherwise fell through to
    `return token`, so while signing was ACTIVE an unsigned token skipped
    verification entirely — defeating the point of the signature, which is that
    a raw token leaking by another route (log line, DB row, backup) is not
    enough on its own. `validateApiKey` had the identical fallthrough, and API
    keys are long-lived, so that side was worse. Both now require a valid
    signature when a secretsManager is configured, and still accept unsigned
    tokens when signing is not configured.
  - **Backup fidelity under WAL — DONE, with a scoping correction.** The premise
    needed narrowing: the backup does NOT copy the sqlite file at all in the
    default layout (the default path is `<projectRoot>/.system-data/civic.db`,
    outside the copied `dataDir`; records are durable as Markdown-in-Git and the
    DB is a rebuildable index). But under `CIVIC_DATA_DIR` the file resolves
    INSIDE `dataDir` and `fs.cp` does copy it live, so the hazard is real there.
    Added a containment check plus `PRAGMA wal_checkpoint(TRUNCATE)` before the
    copy, fail-open and never fatal. **Residual, documented not solved:** a
    checkpoint narrows the window but does not freeze it — writes landing during
    the copy can still tear. Closing that needs `VACUUM INTO`, which changes
    what restore consumes.
  - **Password-change re-login UX — DONE.** The result was a bare "Password
    successfully changed" and the caller then found itself silently logged out,
    which reads as a bug. It now says so explicitly and carries a
    `sessionsRevoked` flag so the API/UI can route to a re-login instead of
    string-matching the message.

- [x] **Enforce-or-delete dead session config — DONE 2026-07-20 (all three
      ENFORCED).** `sessionTimeout` now drives session lifetime (it was a
      hardcoded 24h); `maxConcurrentSessions` prunes a user's oldest sessions
      beyond the cap after each mint — ordered by `id`, NOT `created_at`,
      because that column is a DATETIME with one-second resolution and
      same-second logins would tie, letting the LIMIT evict the session just
      handed to the caller; `requireHttps` is enforced by a new middleware that
      defaults OFF (so a no-op for every existing deployment) and exempts health
      checks, so a plain-HTTP load-balancer probe cannot mark the instance
      unhealthy and pull it from rotation.
- [x] **Wire the 3 uncalled cleanup sweeps — DONE 2026-07-20.** Two existed with
      no caller; the third did not exist at all. `login_attempts` is consulted
      on EVERY login and was only ever cleared for users who eventually succeed,
      so failed/abandoned usernames — notably from account-enumeration scanning
      — stayed forever; added `LoginThrottle.cleanupStaleAttempts` (ISO-to-ISO
      comparison, the same trap that bit `acquireLock`). All three are now
      driven by a new `AuthMaintenanceScheduler`: each sweep individually
      try/caught so one failure cannot skip the others or reject into the
      interval callback, and the timer is `unref()`d so it can never hold a CLI
      or test process open. Wired into the API lifecycle following the existing
      enrollment-cleanup convention.
- [-] **Move runtime `ALTER TABLE workflow_state` off the GET path — NOT
  REPRODUCIBLE (2026-07-20).** `ensureWorkflowStateColumn` is called from the
  migration sequence inside `SQLiteAdapter.initialize()`, which runs once from
  `DatabaseService.initialize()` at startup — not from any request path. Nothing
  to move. Dropped rather than "done": there is no change to make.
- [x] **Thread audit channel into create/update/archive/publish — DONE
      2026-07-20.** The gap was BIGGER than the entry implied: **none of the
      four** wrote a domain audit row on its primary path.
      `RecordManager.createRecord`/`.updateRecord` audit only on their LEGACY
      branches, which are reached solely for drafts / `skipFileGeneration` — any
      non-draft record is routed to `createRecordSaga`/`updateRecordSaga`, and
      those sagas write with `db.createRecord(...)`/`db.updateRecord(...)`
      DIRECTLY (they must; the saga owns the file+git compensation). So creating
      or editing a _published_ record — the case that most needs a trail — was
      unaudited, archive wrote nothing at all, and publish wrote only
      `create_record` on the new-record branch and nothing at all when
      RE-publishing over an existing record. `RecordSagas` already received
      `writeAudit` in its deps from the Phase-2d decomposition and never once
      called it. Fixed by emitting `create_record` / `update_record` /
      `archive_record` in `record-manager/sagas.ts` and `publish_record` in
      `record-manager.publishDraft`, each after `executor.execute()` resolves
      (the executor THROWS on step failure/timeout, so reaching the call means
      the write committed). Covered by
      `core/src/records/__tests__/record-manager-audit-channel.test.ts` (6
      tests) — **all 6 proven to fail against the pre-fix tree.**
- [x] **SQL-side pagination — DONE 2026-07-20 (all three).**
  - `listUnpublishedRecords` (`records-service/drafts.ts`): was `SELECT *` of
    every matching row + JSON-parsing/transforming ALL of them into ApiDrafts
    before slicing a page out, with `total` = that array's length. Now
    `COUNT(*)` + a keyset predicate + `LIMIT limit+1` (the extra row IS
    `hasMore`); only the page is transformed. The sort gained an explicit
    `id ASC` tiebreak — `updated_at DESC` alone is not a total order, which is
    already broken for a CURSOR API and load-bearing for keyset. Semantics are
    unchanged: the 4 new tests in `tests/api/pagination-sql-side.test.ts` pass
    against BOTH the old JS-slicing implementation and the new one (verified).
  - geography `/linked-records`: the Tier-C batch scan was correct but hydrated
    the entire published corpus per request. Added a `linkedGeographyId` option
    that threads route → `RecordsListing` → `RecordManager` → `RecordStore`
    (`database-service.ts` needed no edit — it forwards via
    `Parameters<RecordStore['listRecords']>`) and becomes a `json_each` +
    `json_extract($.id)` EXISTS predicate, so the DB filters, COUNTs and
    LIMIT/OFFSETs in one query. Matching the ELEMENT id (not a `LIKE` over the
    raw JSON) is what makes it exact — `LIKE '%geo-1%'` also matches `geo-10`,
    and LIKE's `_` wildcard would match unrelated ids. `json_valid()` + the NULL
    check are load-bearing: `json_each()` raises "malformed JSON" and aborts the
    WHOLE query, so one bad row would 500 the endpoint for everyone. This also
    closes the Tier-C skeptic coverage gap below. `LINKED_RECORDS_SCAN_CAP` is
    gone — there is no scan left to bound.
  - git-history: a log is not a table, so there is nothing to SQL-paginate — but
    both handlers called `getHistory()` with NO limit and `.slice()`d a page out
    of the whole repository log, so per-request memory grew with the age of the
    repo. Added `getHistory(limit, pathspec, skip)` + `countCommits(pathspec)`
    (`git rev-list --count`) and split the handler into two regimes: with no
    author/date filter and no message fallback git returns exactly one page and
    the true total; otherwise the full log genuinely IS required, because
    `totalCommits` is defined over the FILTERED set (git's own `--author` was
    rejected deliberately — it is a case-sensitive regex over "Name <email>",
    not this endpoint's case-insensitive substring match on name OR email).
    **Landmine found and fixed by the test:** simple-git's OPTIONS form silently
    DROPS `--skip` when `file` is set, so a pathspec-scoped page returns the
    first page every time; the array form is required and is what ships.
    `core/src/git/__tests__/git-engine-history-pagination.test.ts` (7 tests).
- [x] **BB redaction verify: sample several points per hidden window — DONE
      2026-07-20 (this was a real hole, not polish).** `verifyOutput` computed
      ONE instant per hidden window — the midpoint — and made a single
      `frameMaxLuma` + `meanVolumeDb` call there, so a window blanked at its
      midpoint but leaking at its edges passed verification and the variant
      **was published**. Demonstrated on a real ffmpeg clip whose nominal hidden
      window `[5,15]` is blanked only over `[8,12]`: `maxluma@10.0 = 0` (old
      check passes) vs `maxluma@5.25 = 255` and `@14.75 = 255`; the pre-fix run
      published it (`published: 1`). Now probes start/middle/end, inset from
      both edges and de-duplicated so a sub-ms window yields one probe rather
      than three identical decodes. The `volumedetect` width is narrowed at edge
      probes (`min(1s, 2×distance-to-edge)`) because it centres its window on
      the probe instant — a fixed 1 s width would spill past the hidden range
      into legitimately audible public audio and fail a CORRECTLY blanked file.
- [x] **BB transcription gateway: stream instead of whole-file Buffer — DONE
      2026-07-20.** `prepareAudio` did `getFileContent(uuid)` into a single
      Buffer then wrote it out. The upload cap is 16 GiB and Node's max Buffer
      is ~2 GiB, so a long meeting **could not be transcribed at all**, and
      shorter ones pinned their full size in RSS per in-flight session. Now
      pipes provider → temp file via `stream/promises.pipeline`, which destroys
      both ends on error so a mid-transfer failure cannot leave a silently
      truncated file that the engine would happily transcribe as a short
      meeting. `getFileContent` remains the fallback for stores without a
      streaming path.
- [x] **BB polling workers: status-scoped query — DONE 2026-07-20, and it
      exposed a CORE bug worth its own attention.** `record-store.ts` applies
      `LIMIT` **unconditionally** with `const limit = options.limit || 10`,
      while `total` comes from a separate `COUNT(*)`. Any caller omitting
      `limit` therefore gets 10 rows next to a correct-looking total — silent
      truncation that reads as complete data. All three scans omitted it, so
      each poll cycle only ever saw the 10 most recently created sessions: past
      the 10th recording an older `pending` session was never rescanned (its
      verified variant never published), older sessions were never transcribed,
      and — worst — the backfill's keep-vs-re-home decision saw only 10
      sessions, so a verified variant on an older session would have been
      re-homed and **its public object deleted**. All three now page with a hard
      stop + truncation log, and scope on DB `metadata` evidence-gated: a row
      with absent/unparseable metadata still falls through to the authoritative
      read, so the filter degrades to a no-op and never to a skip. **Follow-up —
      DONE 2026-07-20, root-caused in `record-store.ts`.** Patching the three
      call sites left the trap armed for the next caller, and one caller was
      already in it: `cli/src/commands/auto-index.ts` called `listRecords()`
      bare, printing `total` alongside 10 rows. `limit` is now `number | 'all'`
      and **omitting it means `'all'`**, so the default is the complete, correct
      answer rather than a silent page. An oversized corpus throws against
      `ALL_ROWS_HARD_CAP` (100k, matching the ceiling the three hand-rolled
      loops already accepted) instead of truncating — checked against the
      `COUNT(*)` this method already runs, so the guard is free. `??` also stops
      an explicit `limit: 0` from being coerced to 10.

  Because a first-class "give me everything" now exists, the three duplicated
  scan loops collapse to one call each: three copies of one workaround was a
  missing primitive, not three bugs. That also retires their silent truncation
  at the page cap and the page-edge race they shared (offset paging over a
  non-unique sort can shift a row across an edge under a concurrent insert).
  `searchRecords` in the same file got the identical treatment, and it turned
  out to be the worse of the two. First the consistency fix: its FTS path
  defaulted to 20 while its LIKE fallback applied no limit at all and silently
  dropped `offset` unless a limit came with it, so the same query returned a
  different result set depending on whether the search service was up — and a
  fallback is exactly when nobody is looking. Then the same `number | 'all'`
  contract, omission meaning `'all'`, guarded by the shared `ALL_ROWS_HARD_CAP`;
  since there is no COUNT to check against on this path it asks the engine for
  cap+1 rows and throws if that extra row arrives.

  **The reason it needed more than consistency:** `searchRecords` returned a
  bare array with no `total`, so truncation here was not merely easy to miss but
  undetectable — a caller holding 20 rows had nothing to compare them against.
  The layer above filled that vacuum with a fabrication:
  `record-manager/search.ts` returned `total: resultRecords.length` under a
  `// Approximate total` comment. That is the page size relabelled as the corpus
  count, and the API divides it by the page size — so **whenever the FTS service
  was down, a search matching 500 records told the client there were 20 of them
  in exactly one page**, with no error anywhere. The store now returns a real
  COUNT over all matches and the manager forwards it. The two `|| 20` defaults
  in that passthrough are gone as well: a middle layer inventing its own page
  size hid the store's contract from everyone above it.

  Deliberately left alone: `getSearchSuggestions`' `|| 10` (a genuine top-N
  autocomplete default), `SqliteSearchService`'s internal `limit = 20` (the
  engine's own contract, and the store now always passes an explicit value), the
  API layer's numeric-only `limit` (an HTTP endpoint should always page —
  `'all'` stops at the service boundary by design), and `upload-processor.ts`
  (already scoped in SQL).

- [x] **realtime-005 snapshots — DONE 2026-07-20.** Cap (`MAX_SNAPSHOT_BYTES`)
      and the sha256 integrity hash with verify-on-load were ALREADY implemented
      and tested — confirmed and not redone. The two genuine gaps: **(a) prune
      versions** — `persist()` only ever INSERTs with a climbing `version`, and
      the TTL sweep cannot compensate because `cleanupExpired` deliberately
      skips rooms in `activeRoomIds`, so a continuously-edited document
      accumulated one row (up to 1 MB) per snapshot interval **forever** and the
      busiest documents were exactly the ones never reclaimed. Added
      `MAX_SNAPSHOT_VERSIONS_PER_ROOM` + `listVersions()` on both backends +
      `pruneVersions()` on the write path (never throws — losing a snapshot is
      worse than keeping a stale row). **(b) Markdown recovery** — the re-seed
      path existed but had ZERO coverage; nothing ever corrupted a snapshot and
      then connected. Added a test driving the real path (real SQLite rows
      corrupted in place, real WebSocket hydration), with a discriminator
      asserting an intact snapshot still wins.
- [x] **Templates route file-watch service per request → singleton — DONE
      2026-07-20, but the stated ROOT CAUSE WAS WRONG.** There was no
      fd/listener leak: `TemplateCacheAdapter` builds its own `FileWatcherCache`
      only in the branch taken when NO cacheManager is supplied, and the route
      always supplies one (`civicPress.getCacheManager()` resolves a container
      singleton, and `civic-core-services.ts` registers the
      `templates`/`templateLists` caches), so the adapter borrows the manager's
      already-watching caches and **no watcher was ever created per request**.
      The real per-request cost was a fresh TemplateEngine + TemplateValidator
      on every call plus a `setKeyMapper()` write into the SHARED cache object
      from inside a request handler on every call. Fixed with a
      `WeakMap<CivicPress, TemplateService>` (keyed on the instance, since the
      API test harness builds one CivicPress per test context). **No disposal
      hook was needed and `modules/api/src/index.ts` was NOT touched** — the
      watchers belong to the cacheManager, which `CivicPress.shutdown()` already
      shuts down.
      `modules/api/src/__tests__/templates-service-singleton.test.ts` (3 tests,
      proven to fail pre-fix: 5 constructions instead of 1).
- [x] **CLI parity + `users:delete` confirmation — DONE 2026-07-20.**
  - `--no-color`: **already implemented**, no change made. `cli/src/index.ts`
    declares the flag and forwards it to
    `CentralConfigManager.setLoggerOptions`, `Logger` honours `noColor`, and
    chalk auto-detects `--no-color` in argv.
  - `view --json` purity: **REAL BUG, root cause was one line.**
    `initializeLogger()` was `new Logger()` — no options — so the logger's
    `json` stayed false no matter what the user passed. `Logger` already
    suppresses ALL its own output in JSON mode; it was simply never told. Under
    `--json`, `view` therefore printed banners, separators and the rendered
    markdown around the JSON blob and stdout did not parse. Two further leaks
    fixed: `CliOutput.startOperation`'s end-closure logs "CLI operation
    completed" UNCONDITIONALLY (outside the `if (json)` guards every other
    method has), and `view`'s catch used `logger.error` — silenced in JSON mode
    — so a `--json` failure exited 1 with NO output; it now uses `cliError`.
    **Deeper root cause, also fixed:** `CentralConfigManager.setLoggerOptions()`
    was **write-only dead state** — the CLI called it at startup and NOTHING
    ever read it back, so core-side loggers (`getLogger()` in role-manager,
    secrets.ts, …) kept printing under `--json`. It now publishes process-wide
    defaults via `setGlobalLoggerDefaults()` in `logger.ts`, resolved LAZILY per
    call because several of those Loggers are constructed at MODULE level,
    before any flag is parsed. Explicit constructor options still win.
  - `list` human mode: the non-JSON path printed ONLY "✅ Successfully listed N
    records" — the records themselves were never rendered. Now prints a table (+
    a by-status summary), guarded on `!json` because `cliTable`/`cliList` would
    each emit a SECOND `{success:true,…}` blob in JSON mode.
  - `users:delete` had NO confirmation at all. Now requires interactive
    confirmation, with `--yes`/`--force` as the scripting bypass (following
    `init`'s `--yes` and `diagnose`'s `--force`+readline convention), and fails
    closed under JSON/silent mode or a non-TTY stdin rather than deleting
    unattended or blocking on a read that will never be answered.
  - `tests/cli/cli-parity.test.ts` (9 tests) — **8 proven to fail pre-fix**; the
    9th is the guard test asserting human mode still renders, which correctly
    passes both before and after. Two stale tests updated: the two existing
    `users:delete` cases now pass `--yes`, and `security-commands`'s "should
    support JSON output" fallback asserted on PROSE ("email channel not
    enabled") that only reached the stream because of the contamination — it now
    asserts the structured error envelope.

## Refactors / tech-debt

- [x] **Migration ledger — DONE 2026-07-20.** Every migration in
      `core/src/database/schema/migrations.ts` established its idempotency by
      catching the error a re-run would raise:
      `catch { debug('column already exists or migration not needed') }`. That
      cannot tell a duplicate column apart from a locked database, a missing
      table, or a broken statement, so all of them were swallowed **at debug
      level** and `initialize()` returned success against a schema the code
      above it did not have — the failure surfacing much later, elsewhere, as a
      query against a column that was never added. `ensureWorkflowStateColumn`
      was worse than the pattern: it logged `coreError` and _returned_, and its
      post-ALTER verification logged `MIGRATION_VERIFICATION_FAILED` and carried
      on.

  Idempotency now comes from CHECKING the schema (`PRAGMA table_info` /
  `sqlite_master`), so nothing needs catching and any error propagates. The four
  hand-rolled loops collapse into one `ensureColumn` helper — of which only the
  workflow_state one had bothered to re-read the schema afterwards to confirm
  the ALTER took effect; everything gets that verification now. A
  `schema_migrations` ledger records each id with an outcome of `applied` (this
  DB executed the DDL) or `adopted` (it already had the shape), the split that
  stops an existing deployment from looking, on its first run after the ledger
  landed, exactly like a fresh one. Schema state gates the column migrations and
  the ledger records them; for the `auth_provider` data backfill, which leaves
  no schema trace, the ledger is the gate instead.

  One deliberate fail-closed change: the unique provider-identity index is
  already idempotent via `IF NOT EXISTS`, so its catch could only ever hide a
  real failure — and the realistic one is that the data ALREADY violates the
  constraint. That index is what stops one OAuth identity from being linked to
  two accounts, so it now refuses to start and names the duplicate identities
  rather than continuing without the guarantee the auth code assumes. 8
  regression tests; the no-swallow ones were confirmed to fail against the old
  behaviour (`promise resolved "undefined" instead of rejecting`).

- [x] **`withCli()` wrapper — DONE 2026-07-22.** All 69 command registrations
      across 31 files now run through `cli/src/utils/with-cli.ts`, which states
      once the two rules each handler used to restate (or miss):
      `initializeCliOutput` before any emit, and failures via `cliError` (not
      `logger.error`, which is silent under `--json`). The wrapper deliberately
      does NOT own the CivicPress lifecycle (that's a per-command behaviour
      change for another pass). Migration surfaced two real bugs — storage's
      `finally` shutdown never ran because `process.exit(1)` preceded it, and
      `cache:*` reported errors code-less with an Error serialized to `{}`
      (normalized). Interactive trio (init/login/cleanup) migrated by hand with
      a manual-test runbook at
      `docs/handoff/2026-07-22-withcli-interactive-manual-test.md`.
      `WithCliSpec` details/errorMessage take the command args so envelopes keep
      their subject.
- [x] **Standardize API response/error envelopes — DONE 2026-07-22.** One shape
      everywhere: success `{ success, data, message?, meta? }`, error
      `{ success:false, error:{ message, code, details? } }`. Stage 0 fixed the
      shared helpers (dropped redundant top-level `statusCode`, always-set
      `code`, unified the error-handler middleware's third shape). Stage 1
      converted the deviants (geography validation, config ×15 + notifications
      ×3 bare-string errors → objects, audit/info, `/info` top-level → `data` +
      its 3 UI readers, the 501 stubs, storage-handlers' `timestamp`). Stage 2
      tightened the UI `ApiResponse` type (dropped the `string`-error arm +
      index signature; a full `nuxt typecheck` proved nothing relied on them).
      Coordinated test updates — the ~7 assertions that deliberately pinned old
      shapes now read `error.message`.
- [x] **HW `ffmpeg_capture.py` decomposition — DONE 2026-08-01** (device-repo PR
      #4, stacked on #3). Extracted the ~1300 pure lines that turn capture
      config into an FFmpeg argv list / `filter_complex` string into
      `capture/command_builder.py`: a `CaptureContext` dataclass snapshot (so
      the builders provably cannot reach process handles or mutate service state
      — their whole input surface is declared in one place) plus a
      `CaptureCommandBuilder` holding the eight builders under public names.
      `FFmpegCaptureService` keeps the process lifecycle and retains every
      `_build_*` method as a thin delegating wrapper, so no caller or test
      changed. **2910 → 1657 lines.** Behaviour preservation was proven by
      differential testing rather than by inspection: a harness loaded the
      pre-refactor module alongside the refactored one and compared every
      builder's exact output across 3 platforms × 7 encoder configs × 9 output
      sets × 5 PiP layouts × 3 watermark configs × 4 quality presets × camera
      and audio permutations — **328,860 invocations, 0 mismatches.** The
      lifecycle half (start/stop/monitor, ~1650 lines) could still be split
      further if it earns it.
  - ⚠️ **`command_handler.py` dispatch table was ALREADY DONE** (BB-HW-005) —
    this entry was stale, not open. `__init__` builds a 24-entry
    `self._command_handlers` map (with `get_sources`/`list_sources` and
    `set_pip`/`pip.configure` aliases) and `handle_command` routes through
    `.get()`, rejecting unknown actions as an error ACK. The code even comments
    "Replaces the former elif chain (BB-HW-005)".
  - ⚠️ **`storage provider Strategy` — recommend dropping.** There is exactly
    one provider (`CivicPressUploader`) and no ABC/Protocol anywhere in
    `services/storage/`. A Strategy abstraction around a single implementation
    is speculative generality; revisit only if a second storage backend is
    actually planned.
- [x] **Config discovery — DONE 2026-07-21/22.** (a) Deleted dead
      `ConfigDiscovery` (`CIVIC_DIR='.system-data'` while config lives in
      `.civic/`, so it never found anything; zero callers/tests). (b) Fixed two
      `/config` endpoints that resolved the SAME file differently — one via
      CentralConfigManager, one via an import-time singleton with cwd-relative
      defaults — so they served different files under `CIVIC_DATA_DIR`. (c) The
      `dataDir` split-brain: `.system-data` (DB, secret, storage creds,
      realtime/BB data) was located two contradictory ways (`dirname(.civicrc)`
      vs seven copies of `dirname(dataDir)`) that only agreed when
      `dataDir == <root>/data`. Settled with maintainer: anchor to `.civicrc`.
      `CentralConfigManager` resolves `systemDataDir` once + exposes
      `getSystemDataDir()`; `resolveSystemDataDir()` / `resolveProjectRoot()`
      are the single readers; `CIVIC_DATA_DIR` now sets only the data dir. Happy
      path byte-identical. **DDL vs column-migration drift — DONE 2026-07-21**
      (separate commit): the migration ledger's applied/adopted split exposed
      `records.linked_geography_files` declared only via ALTER, never in CREATE
      TABLE; added to the DDL + a behavioural guard (a fresh DB must run NO
      column migration).

## Test & CI health

- [x] **`actions/checkout` Node-20 deprecation — DONE 2026-07-24.** `ci.yml` was
      already SHA-pinned to checkout v6 (Node 24) in the CI batch; the straggler
      was `truth-check.yml`, still on the bare `actions/checkout@v4` tag (Node
      20). Pinned it to the SAME proven v6.0.3 SHA `ci.yml` uses (`df4cb1c…`,
      verified via the actions/checkout tags API) so both workflows match.
      Committed straight to `develop` rather than a standalone PR — the "its own
      tiny PR" caveat was to protect PR #20's green CI, and #20 is now MERGED
      with no open PR on develop, so the concern is moot. (The `v6` tag has
      since moved to v6.1/`d23441a…`; left ci.yml on its proven pin — routine
      SHA freshening is Renovate's job.)

- [x] **CLI eslint gate (2026-07-23).** The withCli migration (see the
      `withCli()` item above) tripped the CLI package's error-level
      `no-explicit-any` / `no-unused-vars` — caught by CI's lint step, missed
      locally because the pre-commit gate was `tsc` + `prettier`, not `eslint`.
      Fixed (file-level any-disable for CAC-option handlers + genuine unused
      removals), and the test-mock `any` warning noise was retired by flipping
      the TEST-file `no-explicit-any` `warn`→`off` per module (source stays
      `error`). **Process note: run `eslint` locally before pushing — CI does.**

      **Update 2026-08-10: the gap this item describes is now closed at the
      source.** The pre-commit hook runs ESLint over staged JS/TS/Vue, so the
      class of failure recorded here — an error-level `no-explicit-any` landing
      green locally and red in CI — is caught before the commit exists rather
      than by remembering a process note. See the "fast, reliable subset" entry
      below.

- [x] **Tier-C skeptic coverage-gap follow-up — DONE 2026-07-20.** Covered by
      `tests/api/pagination-sql-side.test.ts` ("geography linked-records" block,
      4 tests): rows linking the geography across multiple pages, exact `total`
      and a consistent `totalPages` on every page, no drops and no duplicates,
      plus three decoys the old JS scan never had to survive — an id that
      CONTAINS the target as a prefix (`geo-target-2`), the target string
      appearing in a `name` field instead of an `id`, and a row whose
      `linked_geography_files` is malformed JSON. The scan-cap seeding the entry
      asked for is moot: the endpoint no longer scans at all (see the SQL-side
      pagination entry above), so the cap is gone and correctness no longer
      depends on batch-loop termination.

- [x] **QUARANTINE BURN-DOWN — DONE 2026-07-17
      (`refactor/phase-7e-test-health`).** All 5 files now pass individually AND
      together from a clean checkout; removed from the `CIVIC_TEST_QUARANTINE`
      list (hook retained empty). The "flaky" cluster was NOT flaky — it
      surfaced **3 real product bugs** + 1 latent core bug, plus stale test
      expectations:
  - **config-validation 403 (REAL bug, FA-API-018 regression):**
    `csrfMiddleware` is mounted AT `apiPath('config')`, so Express strips the
    base and `req.path` is `/:type/validate` — the `config/…/validate$`
    skip-regex never matched, so the _public_ validate endpoint always demanded
    a CSRF token. Fix: match `req.baseUrl + req.path` (query-free full path).
    Regression test added + proven to catch it; FA-API-018 query-spoof still
    blocked.
  - **editor 403×5 (STALE tests):** publish `draft→approved` is correctly
    blocked by the FA-API-008 review-chain guard; tests now publish to
    `published`. Fixing the 5th exposed a **REAL core bug:** the publish
    idempotency key (was `hash(user,recordId,draftId,request)`) omitted draft
    content + targetStatus, so an edit-then-republish within the ~5-min dedupe
    TTL returned the prior publish's cached result and silently dropped the
    edit. Fixed by scoping the key to the draft's content+target in
    `record-manager.publishDraft` (closes the "include targetStatus in derived
    publish keys" deferral below, and then some).
  - **BB 6 failures → 2 REAL bugs + 1 stale test:** (a)
    `002_enrollment_codes.sql` had a **backwards FK**
    (`device_uuid REFERENCES broadcast_devices`) — an enrollment code
    legitimately PRECEDES the device row; inert until Tier-A `foreign_keys=ON`
    turned it on, then it broke ALL device onboarding in production. Removed the
    FK (mirrors the 001 no-FK precedent). (b) The ack-gated `start_session`
    (`device-command-service.ts:258`) forwarded the DB id where the room is
    keyed by `deviceUuid`, so the command never reached the device yet the
    session still flipped to `recording` — the exact FA-BB-008 phantom-recording
    mode. Fixed to route on `device.deviceUuid`. (c) upload-e2e `public_file`
    `toBeUndefined()`→`toBeNull()` (finalize writes null by design to clear
    stale pointers; still falsy → fail-closed holds).
  - **cli/me ×2 (STALE tests):** FA-CLI-003 hardened the token-guidance message;
    updated the two assertions to the current strings.
  - **STILL OPEN (deeper isolation issue, unchanged):** several files
    (users/records/security-features/auth) fail only on DIRTY checkouts
    (leftover users → 409s) because `createAPITestContext` shares a repo-level
    `.system-data` users DB across files. Not required for the burn-down (clean
    CI runs pass), but the proper fix is the `CentralConfigManager.reset()` /
    per-test system-data isolation item below.
  - **DONE 2026-07-17 (phase-7f), defense-in-depth (BB):**
    `SessionController.startSession` now inspects the `executeCommand` result's
    `.success` and fails closed — `executeCommand` RESOLVES with
    `{success:false}` (it does not throw) on disconnect/timeout/nack, so the
    session no longer flips to `recording` on an unacked send (the FA-BB-008
    invariant). Unit test added for the failure path; the device-ws e2e tests
    now have the fake device actually ACK commands (they previously relied on
    the 5s timeout-then-proceed and never confirmed an ack).
- [x] **`CentralConfigManager.reset()` in setup/teardown — DONE 2026-07-17
      (phase-7g).** Root cause of the cross-file dirty-state 409s: the repo-root
      `.civicrc` has no `dataDir`/`database`, so `CentralConfigManager` defaults
      the sqlite path to the shared `<repo>/.system-data/civic.db`; the cached
      static singleton was resolved once (cwd = repo root, before a test's
      temporary chdir) and never reset, so every API test — even across separate
      `forks` — wrote users into that one on-disk DB and 409'd on
      re-registration. Fix (`tests/fixtures/test-setup.ts`): import
      `CentralConfigManager` and `reset()` right after the chdir-into-testDir
      (so config re-resolves from the per-test `.civicrc` → isolated
      `testDir/test.db`) and on teardown; `createExtendedAPITestContext` also
      gained the missing chdir+reset (it never chdir'd, so it always hit the
      shared DB). Verified: the formerly dirty-sensitive cluster
      (users/records/security-features/auth/ user-management) now passes **twice
      back-to-back with no cleaning** and the shared repo-root DB is never
      created; a 12-file parallel probe is likewise clean. **Parallelism
      restored — DONE:** the shared-DB contention the CI "flakes under load"
      comment blamed is gone (`forks` already isolates memory; the shared DB was
      the only cross-file coupling). The FULL root suite was validated green in
      parallel (165 files / 1530 tests at `fileParallelism:2`, shared DB never
      created), so CI dropped `--fileParallelism=false` (`ci.yml`) and the root
      suite runs in parallel again. The empty `CIVIC_TEST_QUARANTINE` hook is
      retained for parking a future regression with a tracker entry.
- [x] **Un-skip 8 security-critical auth tests — DONE 2026-07-17.** Un-skipped
      all 8 in `security-features.test.ts`; now pass. The "400-vs-403" was real:
      **4 code bugs** (external-auth password rejection returned 400 not 403
      across change-password/set-password/PUT-update; non-existent set-password
      target → 500 not 404) fixed in the API handlers WITH the external-auth
      guards preserved and the admin(403) check kept ahead of the existence(404)
      check; **4 stale tests** (`password`→`newPassword` field,
      `body.data.message`/`body.error.message` paths, verify-email token read
      via raw DB query NOT `getUserById` — that column is a live verification
      secret).
- [x] **`isLosslesslyRoundTrippable` tests — already DONE (stale entry, verified
      2026-07-24).** `tests/ui/editor/content-loss-guard.test.ts` (16 cases,
      green under `vitest.config.ui.mjs`) landed with the feature in `0fbb660`
      (W5-T9): round-trippable path (paragraph/headings/GFM
      table/civic-ref/lists/code/blockquote/empty/literal-`<`),
      non-round-trippable fallback (raw HTML block, inline `<span>`/`<br>`,
      non-civic-ref comment, footnotes), and malformed input (never throws →
      false). No gap.
- [x] **FA-BB-002 redaction e2e mandatory in CI — DONE 2026-07-24.** The
      redaction e2e (`tests/broadcast-box/redaction-e2e.test.ts`) is the only
      proof that published A/V bytes are actually blanked/silenced, but it was
      `describe.skipIf(!HAVE_FFMPEG)` — a broken ffmpeg install in CI would drop
      it out of coverage with a green build. Added a `CIVIC_REQUIRE_FFMPEG`
      gate: when set (CI sets `=1` on the Root-test-suite step, right where
      ffmpeg is already apt-installed), a missing ffmpeg now FAILS a guard test
      loudly instead of skipping; unset (local dev) keeps the clean self-skip.
      Verified all three modes: required+present → real suite runs+passes (guard
      skips); required+missing → hard fail; unset+missing → clean skip.
- [x] **HW capture-builder tests; frontend tests — DONE 2026-08-01**
      (device-repo PRs #3 and #5).
  - **Capture builders (PR #3, 65 tests).** `ffmpeg_capture.py` had eight
    builder methods; only `_build_ffmpeg_command` had direct coverage, and the
    rest were untested or mocked out by the process-startup tests — despite
    being where two appliance bugs already landed (the multi-output filtergraph
    pad reuse, and FA-HW-016's `-vf` beside `-filter_complex`). Now covers
    per-platform input selection (v4l2/avfoundation/dshow), overlay position
    maps, PiP index resolution and sizing, watermark input indices, VAAPI
    hwupload chains and the split-per-output pad discipline. Verified the tests
    bite by mutating the source five ways (pad reuse, `-vf` beside
    `-filter_complex`, watermark index ignoring the audio input, VAAPI mapping
    pre-hwupload pads, dropped `format=yuv420p`) — each fails the suite.
  - **Frontend (PR #5, 51 tests → 54 with PR #6).** `frontend/` had **no test
    runner at all**. Stood up standalone Vitest + `@vue/test-utils` on happy-dom
    (not `@nuxt/test-utils` — the app is `ssr: false`, so booting real Nuxt per
    file buys nothing), with shims for `#imports`, `useState`, the `U*`
    components and the auto-imported globals. `pnpm test` now runs in CI between
    typecheck and build. Covers `useApi` (the FA-HW-001 setup-token path),
    `useWebRtc`, `useSetupProgress`, `DangerAction`, `SetupChecklist`; seven
    source mutations confirmed to fail.
    - ⚠️ **`import.meta.client` needs a source transform under Vitest.** Vite's
      `define` does NOT substitute it, so it arrives `undefined` and every
      client-guarded branch silently dead-ends **while the suite still reports
      green** — false confidence, not a visible failure. Fixed with an
      `enforce: 'pre'` plugin that rewrites it space-padded to identical width
      (stack traces stay accurate). This is the same wall that had deferred
      `useCsrf`/`useRecordDetail` in this repo; now ported here (`f6199b7`).
    - The new tests surfaced **2 pre-existing UI defects**, fixed in PR #6:
      `SetupChecklist`'s dismiss button was unreachable (guarded on
      `allComplete`, but `app.vue` only mounts it when `showBanner` —
      `!allComplete && !dismissed` — is true, so `dismiss()` was dead code); and
      `useWebRtc.start()` called `stop()` without awaiting it, so a failed
      preview settled on `'stopped'` rather than `'error'` — user-visible, since
      `preview.vue` renders `errorMessage` only in the `'error'` state, leaving
      the operator with no reason for the failure.
- [x] **Skip triage — DONE (skip portion; 2026-07-24, commit `7502987` on
      `origin/develop`).** The "36 skips" (2026-07-14/15 count) is burned down:
      phases 7e–7j cleared the quarantine cluster, and a 2026-07-24 sweep took
      the draft→publish/workflowState cluster + the fully-disabled Auto-Indexing
      suite. Un-skipping AGAIN surfaced **2 real prod bugs** — (a) workflowState
      never cleared on publish (first-publish stored `workflow_state='draft'`
      via `undefined→'draft'` defaults + a `null||'draft'` read coercion →
      published records leaked into `listUnpublishedRecords`); (b) record locks
      never renewed (`acquireLock`'s atomic ON CONFLICT rejected the SAME
      holder, and the UI's `refreshLock()` re-POSTs the acquire endpoint → every
      renewal 409'd → holder's own lock silently expired mid-edit). 10/12
      un-skipped + passing; stale tests fixed (draft-GET needed `?edit=true`;
      me.test.ts `--silent` asserted a non-existent string → real
      banner-suppression differential). **Remaining real skip = 1 justified
      deferral:** `realtime-server.test.ts:390` needs
      `RecordRoomHandler.onConnect` (W5). (Auto-indexing test 3 was the other
      deferral; it was **un-skipped once core-002 wired the hook→WorkflowEngine
      path** — see the core-002 entry below.) Every other skip is an env-gated
      `skipIf` (ffmpeg/whisper). Test-isolation landmine also fixed: the
      auto-indexing test's dataDir sat inside the repo, so the record saga
      git-committed test records into THIS repo → moved to `os.tmpdir()` via
      `createTestDirectory` + a `.gitignore` guard for repo-root scratch dirs.
- [x] **fake-timer adoption — DONE 2026-07-24** (the other half of the old
      "Triage 36 skips" line). Converted the 7 unit-test files whose sleeps were
      _incidental waits_ on a timeout / TTL / duration to `vi.useFakeTimers()` +
      `advanceTimersByTimeAsync`: both circuit-breakers (core diagnostics +
      storage), diagnostics cache (TTL), resource-monitor (duration), storage
      timeout-utils (`withTimeout` race), diagnostics check-executor
      (single-check timeout), storage health-checker (check timeout + latency).
      Each went from real 50–600ms sleeps to a few ms and is now deterministic
      (no more "sleep must out-race the timeout" flakiness). Verified per-file +
      full suites green (core diagnostics 94, storage 234). **Deliberately left
      on REAL timers** (documented inline): tests that assert genuine
      concurrency/periodicity via wall-time — concurrency-limiter,
      check-executor's max-concurrency, health-checker's periodic-checks — and
      the integration/e2e suites (realtime/device-ws/saga/upload), which wait on
      real async I/O, not fakeable clocks.
- [x] **core-002 — WorkflowEngine wired + made honest — DONE 2026-07-24.** The
      2026-05-16 manifesto-fit audit flagged
      `WorkflowEngine.approval/publication/archivalWorkflow` as "log-only stubs
      registered as if functional" and `HookSystem`'s workflow integration as a
      stub. Resolution did BOTH halves of the audit's "retire OR wire":
  - **Wired** the hook→engine path: `HookSystem.setWorkflowEngine` (setter
    injection in `civic-core-services.ts`, no cycle), and `executeWorkflow` now
    calls `WorkflowEngine.startWorkflow` — **fire-and-forget** (keeps the record
    op non-blocking) and **guarded by `hasWorkflow(name)`** so config-only names
    (`validate-record`, `notify-*`) skip quietly instead of throwing per op.
    `record:updated → update-index` now really re-indexes; the skipped
    auto-indexing test 3 is un-skipped and green.
  - **Retired** the three fake stubs (removed their `registerWorkflow` +
    methods) — nothing triggered them, and the spec's real design is sandboxed
    user `.js` (docs/specs/workflows.md), not hardcoded engine methods.
  - **Dedupe:** dropped `update-record-saga`'s `QueueReIndexingStep` (the hook
    now re-indexes published-record updates) so an update indexes once, not
    twice. Create/publish keep their saga indexing (their hooks aren't mapped to
    `update-index`).
  - **Capped** `activeWorkflows` (previously never pruned) now that it's driven
    at record-op volume. Verified: auto-indexing 3/3,
    hooks+workflows+saga+di+indexing 148 green, record/publish regression 104
    green, core builds + lints clean.

## Roadmap-tier (scope with user before starting)

- [x] **Supply-chain CI hardening (dependency scanning + disclosure policy) —
      DONE 2026-07-25.** Added `.github/SECURITY.md` (private-disclosure policy,
      supported versions, coordinated- disclosure targets) and a SHA-pinned
      GitHub Action:
  - **osv-scanner** (`google/osv-scanner-action` v2.3.8 reusable workflows) — PR
    diff-scan FAILS on a newly-introduced vuln; weekly `schedule` +
    `workflow_dispatch` full scan REPORTS to Security > Code scanning
    (`fail-on-vuln: false`, so a pre-existing advisory surfaces without breaking
    a build). No `push` trigger, so it can't red-CI `develop` on introduction.
  - ~~dependency-review~~ **removed** (`404a82c`-era):
    `actions/dependency-review-action` requires the repo's **Dependency Graph**,
    which is disabled here (org/repo setting we can't toggle) — it errored
    "Dependency review is not supported on this repository" on every PR.
    osv-scanner's PR diff-scan already provides the dependency-vuln gate, so
    this was dropped rather than left permanently red. Re-add
    `dependency-review.yml` if Dependency Graph gets enabled (it also brings
    license checks + an inline PR comment osv-scanner lacks). **Remaining
    supply-chain sub-items** (folded into the roadmap line below): CodeQL SAST
    (a code-security axis, distinct from these dependency-focused tools) and the
    Node-pin reconcile (actions are SHA-pinned; a `.nvmrc`/`engines` audit is
    still outstanding). **First-scan finding (osv-scanner v2.4.0 on
    `pnpm-lock.yaml`, 2026-07-25):** the current tree has **94 known
    vulnerabilities across 36 packages (3 Critical, 45 High, 33 Medium, 13 Low)
    — all with fixes available.** These pre-date the tooling and are why the
    full scan runs report-only. Remediation is tracked as its own item ↓.
- [x] **Dependency vulnerability remediation — DONE 2026-07-25 (94 → 2).**
      Remediated via a centralized `pnpm.overrides` block (forces non-vulnerable
      versions tree-wide; Renovate can retire entries as real ranges advance),
      each batch build+test verified:
  - **Same-major (semver-safe):** ajv, axios, body-parser,
    brace-expansion(1/2/5), diff, dompurify, esbuild, fast-uri, form-data(2/4),
    glob, happy-dom, js-yaml, morgan, nuxt (4.4.7, minimal), postcss,
    shell-quote, svgo, undici, valibot, vitest+@vitest/ui, yaml.
  - **Compatible-API majors (tested):** nodemailer 7→9, @tootallnate/once 1→2,
    uuid 8/9→11, markdown-it 13→14 + linkify-it 4→5, **multer 1→2** (upload
    paths retested), **tar 6→7** (needed a one-line `import * as tar` fix in
    `backup-service.ts` — tar 7 dropped its default export; backup
    create/restore retested).
  - Verified: all workspaces build; ~350 tests across
    core/api/integration/storage/bb-upload/ backup/editor-schema — all green.
  - **Residual (2, accepted):** `brace-expansion` GHSA-mh99-v99m-4gvg (CVSS 7.5
    DoS) is modelled as a flat range (fixed only in 5.0.8), and 5.x is ESM-only
    — forcing it under old CJS `minimatch@3`/glob would break foundational
    pattern-matching. brace-expansion is reached only via INTERNAL glob patterns
    (test/config/gitignore matching), never user request input, so the DoS is
    not exploitable in the request surface. Left at the highest safe same-major
    versions (1.1.16 / 2.1.2 / 5.0.8); revisit when the old CJS minimatch
    consumers age out. The scheduled osv-scanner (report-only) will keep it
    visible.
- [x] **CodeQL SAST + Node-pin reconcile — DONE 2026-07-30 (finishes the
      supply-chain bundle).**
  - **CodeQL** (`.github/workflows/codeql.yml`): SHA-pinned
    `github/codeql-action` v3, language `javascript-typescript`,
    `build-mode: none` (JS/TS needs no compile, no dep install; a fresh checkout
    has no node_modules/dist so only first-party source is scanned). REPORT-ONLY
    — the analyze step succeeds even with alerts, so it never gates CI (only
    build-test + audit-truth-check are required). Runs on PRs to main/develop,
    pushes to main, weekly, and `workflow_dispatch`. Findings land in Security >
    Code scanning (SARIF, same channel osv-scanner already proved works).
  - **Node-pin reconcile**: added `engines` to the root `package.json`
    (`node: ">=22"`, `pnpm: ">=9"`) — previously absent. Now all Node/pnpm pins
    agree: `.nvmrc` 22.22.3, `.npmrc` `use-node-version=22.22.3`, CI
    `node-version-file: .nvmrc`, `packageManager pnpm@9.15.9`, and the new
    `engines` floor. Metadata-only (no `engine-strict`), so it declares the
    requirement without breaking installs on patch drift.
- [ ] `ui-003` SSR; signed appliance image; HW config-apply/reboot/button;
      equity/i18n; doc-drift sweep
- [x] **Uncleared-surface follow-up — AUDITED + hardened 2026-07-30.** The
      2026-07-02 carry-forward surfaces (quick-start/by-meeting authz, FTS
      injection, config reflection, `core/src/indexing` rebuild, geography
      `generateFilename`) were audited via 4 parallel read-only passes +
      verification: **no live vulnerability on any** (prior FA-\* fixes +
      admin-only gating hold). Low / defense-in-depth hardening applied anyway
      (#2–#8) + dead-code cleanup (#9):
  - **#2** 512-char cap on the two PUBLIC search endpoints (`search.ts`) —
    unbounded `q` built an oversized FTS5 expression on the event loop.
  - **#3** `system:admin` gate on credential-bearing config (`notifications`) so
    it stays admin-only even if `config:manage` is ever delegated (chose a gate
    over redaction to avoid the save-back-`[REDACTED]` clobber footgun).
  - **#4** fail-closed auth on the config router (`!civicPress` was
    fail-open-shaped, saved only by the next `requirePermission`).
  - **#5** `quick-start` validates a supplied `meetingId` resolves to a real
    `meeting` record (was spread into `linked_records` unchecked).
  - **#6** YAML parse-validation on raw config writes (an invalid file used to
    500 the PUBLIC `GET /info`).
  - **#7** core-layer `type`/`category` path-segment guard in
    `createGeographyFile` (self-defends regardless of caller).
  - **#8** single-flight guard on `IndexingService.generateIndexes` —
    overlapping calls coalesce with a trailing re-run instead of concurrent full
    re-scans.
  - **#9** removed the dead `IndexingOptions.rebuild` flag (+ the `--rebuild`
    CLI option, a no-op) and dead `query-parser` funcs (`buildPostgreSQLQuery`,
    the unused JS Levenshtein).
  - **False positive:** `POST /diagnose/fix` is already admin-only via
    `requireDiagnosticAuth` (verified from source — no change). **By-design
    (recorded, not gaps):** quick-start `createRecord` bypasses the per-type
    `can_create` ACL; `by-meeting` `:view` is coarse-grained/global.
    **Consciously deferred:** a dedicated per-mount `/indexing` throttle
    (redundant with the single-flight guard + the global limiter for an
    admin-only Low item).
  - Verified: 4 modules `tsc`-clean; 120 targeted + regression tests (11 new)
    green; eslint + truth-check pass. Audit doc annotated
    (`docs/audits/2026-07-02-full-audit.md` carry-forward section).

## Discovered during the 2026-07-30 status-doc verification

> **RESOLVED 2026-07-30** — the four highlighted issues (plus the concrete
> honesty/UI items in the bundle) are FIXED and pushed to `develop`: `b77974a`
> notifications-truthfulness, `42ab1f0` storage.yml-applied, `9e81c9a` realtime
> per-record authz + realtime tests now run in CI, `0268ce7` advertised-but-stub
>
> - UI defects. The remaining `[ ]` items below are the test-coverage gaps and
>   dead-code cleanup, which were out of that scope.

The `project-status.md` rewrite ran three parallel read-only feature audits
across the whole platform. They confirmed the honest status now in that doc and
surfaced these **real** (non-doc) findings — captured here so they become
tracked work rather than getting lost. None are regressions from recent work;
they are pre-existing gaps the audit made visible.

### Correctness / truthfulness (worth fixing)

- [x] **Notifications mis-report SMTP failures as success.**
      `NotificationService` ignores `ChannelResponse.success`
      (`notification-service.ts:286-297`) and the adapters catch SMTP errors and
      `return {success:false}` instead of throwing — so a real delivery failure
      is audited as `notification_sent / success:true`. Email is also
      `enabled:false` by default and the auth flow swallows the error and
      returns the token anyway, so "verification email sent" can succeed with no
      send. (Ironic given the truth-check culture — this is a real
      audit-truthfulness bug.)
- [x] **API ignores `storage.yml`.** `initializeStorageService`
      (`storage-services.ts:114-160`) loads the config then discards it
      (`:150`), so the API always runs the local provider; S3/GCS/Azure and
      `global.*` tuning are unreachable via the API (the CLI honors them).
- [x] **Realtime has no per-record authorization.**
      `RecordRoomHandler.onConnect` (`record-room-handler.ts:136-139`) is
      `return {success:true}` — authentication is enforced (`validateSession`),
      but any authenticated user can open/edit any record room (incl. a
      nonexistent id). The real `authenticateConnection` (`auth.ts:36`) is dead
      code, its test skipped (`realtime-server.test.ts:390`, the "W5" item).
      Client even has 4003/4004 close-code copy the server never emits.
- [x] **`hooks.yml` advertises unregistered workflows.** Default config
      references `validate-record` / `notify-council` / `notify-stakeholders` /
      `notify-author` (`hook-system.ts:191-217`) but only `update-index` is
      registered, so those 4 are silently skipped — 1 of 5 default hooks does
      real work.

### CI / test-coverage gaps

- [x] **Realtime module unit suite (13 files, ~5,200 LoC) does not run in CI.**
      `modules/realtime/src/**/__tests__` is not in the root vitest `include`
      and there is no realtime CI step; only the 3 `tests/realtime/` integration
      tests gate CI. Add a realtime test step / include.
- [x] **Seven routers now have HTTP tests — DONE 2026-07-30.** Added supertest
      integration suites for `info` (5), `cache` (7), `notifications` (4),
      `diagnose` (7), `diff` (6), `templates` (6), and `validation` (9) — 44
      tests. Surfaced + fixed 4 real defects: `requirePermission`'s 403 dropped
      `success:false` (broken envelope); `GET /diff/:recordId/commits` 500'd on
      every default call (`git.log({author:undefined,since:undefined})` →
      malformed git args); the API fixture never seeded `.civic/org-config.yml`
      (500'd public `/info`); the fixture admin role lacked `templates:view`
      (production admin has it). Full `tests/api/` suite green (38 files).
  - **Mislabeled-tests follow-up — DONE 2026-07-30.** `sort-api.test.ts` was a
    placeholder that asserted inline logic (a locally-defined `getKindPriority`,
    `typeof sort === 'string'`) and hit no real code — **upgraded** to a real
    supertest suite over `GET /records?sort=` (default `created_desc`, each
    accepted value echoed back, actual ascending/descending title ordering,
    invalid → 400, `relevance` → 400). Noted in passing that the handler's
    `INVALID_SORT_CONTEXT` branch is unreachable dead code — the validator's
    `isIn` allowlist rejects `relevance` first (left as-is; behavior is
    correct). `pagination-sql-side.test.ts` is a legitimate service-layer test
    (drives `RecordsService` directly, real DB) — **relocated** to
    `tests/integration/` (alongside `draft-publish-workflow.test.ts`) so
    `tests/api/` honestly means HTTP; content unchanged.
- [ ] **UI page-component / e2e coverage — IN PROGRESS 2026-08-01.** Using the
      established `@vue/test-utils` `mount` + `#imports`-shim harness (not
      `@nuxt/test-utils` `mountSuspended`, which would need a divergent
      `environment: 'nuxt'` config fighting the root-based setup). - **Done:**
      auth-flow pages (`login`, `forgot-password`, `reset-password` — 12 tests);
      editor composables `useRecordEditorActions` (save/publish/ delete),
      `useRecordLock` (acquire/409/release/lost-lock/refresh), and `useAuth` (13
      tests). Also fixed the test config's `#app` alias (was a dir with no index
      → any `from '#app'` import failed to resolve; now points at the
      nuxt-imports shim like `#imports`). Also ported an `enforce:'pre'` Vite
      plugin (from the HW frontend harness) that rewrites
      `import.meta.client`→`true` (space-padded) so client-guarded composables
      run under test — `useCsrf` (7) and `useRecordDetail` (fetch, link
      navigation, status-history normalization — 6) are now covered. Then the
      **records-editor page SFCs were mounted end-to-end (2026-08-01, cont.):**
      `records/[type]/[id]/edit.vue` (11 tests — mount-time fetch, published-vs-
      draft breadcrumbs, loading skeleton, access-denied gating, fetch-failure
      toast, the `@saved`/`@delete` wiring driven through real child emits,
      delete→navigate, and the `realtimeEnabled`→`collaborativeMode`
      passthrough) and `records/[type]/new.vue` (6 tests — role-gated create,
      POST→navigate on success, and both create-failure paths). ⚠️ Harness
      gotcha worth remembering: `edit.vue` _imports_ RecordForm so it stubs via
      `vi.mock('~/components/RecordForm.vue')`, but `new.vue` _auto-imports_ it
      (no import statement in the SFC) — `vi.mock` can't intercept an
      auto-import, so there RecordForm must be a global stub component or the
      mount fails to resolve it. UI suite 239→256. Then the **page tail was
      covered (2026-08-01, cont.), UI suite 256→331 (+75 across 13 files):** the
      record **detail cluster** — `records/[type]/[id]/index.vue` (6, mocking
      the already-tested `useRecordDetail`) plus its seven `_components/*`
      panels (RecordHeaderInfo, RecordContentBody, LinkedRecordsPanel,
      AdditionalInfoPanel, AttachmentsPanel, TranscriptViewer,
      RecordDetailAccordion = 33 tests); the **list/create pages**
      `records/drafts.vue` (11 — mount-fetch+sort, `confirm()`-gated delete,
      perm-gated actions) and the generic `records/new.vue` (4); and the **edit
      pages** `settings/users/[username]/edit.vue` (7 — the self-or-manager
      onMounted guard + PUT/DELETE), `geography/[id]/edit.vue` (5), and
      `settings/configuration/[configFile]/edit.vue` (9 — load, field
      getters/updaters, save + post-save validate, reset, perm gate). ⚠️ Two
      more harness notes: (a) a component importing `useRoute`/`useRouter`
      straight from `vue-router` needs a `vue-router` alias in
      `vitest.config.ui.mjs` (added — same transitive-dep resolution gap as
      `vue-i18n`) or `vi.mock('vue-router')` silently fails to intercept and the
      real one throws "injection Symbol(router) not found"; (b) a
      `<UButton @click="$emit('click')">` stub must declare `emits: ['click']`
      or `@click` also falls through as a native DOM listener and the handler
      fires twice. - **Still open:** only the browser-e2e layer
      (Playwright/Cypress) for a few journeys — independent of the `ui-003` SSR
      decision.
- [x] **Cloud storage providers now covered — DONE 2026-07-31 (PR #23).** The
      S3/Azure/GCS SDK code (reachable via the API since `42ab1f0` applied
      `storage.yml`) had zero coverage — every prior suite drove
      `active_provider:'local'`. Added two hermetic suites (38 tests) that mock
      the `sdk-loader` seam so they never import the real, often-absent cloud
      SDKs (Azure/GCS are `optionalDependencies` and were not installed on the
      VM):
  - `cloud-provider-ops.test.ts` (21) — upload/download/delete/stream across all
    three providers: provider_path formatting, prefix handling, not-found →
    null, S3 `transformToByteArray` vs async-iterable Body, Range headers,
    streamed byte-count sizing, and the GCS-stream-download-unsupported → null
    limitation (pinned explicitly rather than left silent).
  - `provider-init.test.ts` (17) — client bootstrap: S3
    creds/endpoint/sessionToken/forcePathStyle, Azure connection-string vs
    shared-key, GCS bucket exists/create/keyFilename, and every
    missing-credential error path.
  - Storage suite now 204 green (was 166); `tsc --noEmit` + eslint clean. The UI
    page-component/composable gap above remains open.

### UI rough edges (quick)

- [x] `ConfigurationField.vue:19` ships a debug artifact —
      `<pre class="…bg-amber-200">{{ fieldType }} ??</pre>` on every structured
      config field.
- [x] `GeographySelector.vue:25` uses `:options` (should be `:items` for
      `@nuxt/ui` v4) → dead category dropdown; `canDeleteGeography` hardcoded
      `true`.
- [x] **Structured config editor wired 2026-07-31.** The config cards linked
      only to `/raw`; each now has a primary **Edit** button →
      `/settings/configuration/:file/edit` (the structured editor) plus the
      existing **Edit Raw**. The editor + its endpoints
      (`/config/metadata/:type`, `/config/:type`, `PUT`) already existed and the
      `[configFile]/index.vue` detail page already redirected to `/edit` — only
      the cards bypassed it. ⚠️ Found + fixed a real gap in the "nicer" editor:
      `ConfigurationField.vue` rendered array/select fields with
      `USelect :options`, but `@nuxt/ui` v4 wants `:items` — so those dropdowns
      (e.g. org-config `timezone`) were dead (same v4 bug as the fixed
      `GeographySelector`). Verified end-to-end with a live browser smoke test
      (Nuxt UI + API): the structured form renders and the `default_role`
      dropdown populates (Administrator / Clerk / Public). `nuxt typecheck` +
      eslint + prettier clean; endpoints covered by the config API suite. The
      smoke test also surfaced two more `@nuxt/ui` v4 `:options` selects + a
      dev-CORS papercut — **all fixed 2026-07-31 (`bcd24ee`)**:
      `RecordList.vue:339` pagination select (`:options`→`:items`),
      `GeographySelector` v-model type (added `value-key="value"` + typed the
      ref `GeographyCategory | null`), and the API dev-default CORS origin now
      includes the UI dev port `:3030` (was `:3000`-only, blocking `pnpm dev`).
- [x] **DONE 2026-07-31.** `forgot-password.vue` was a `mailto:` stub with no
      backend route. Now a real self-service reset flow (channel-by-audience:
      email/console deliver a token link, else an operator task) + a reset page,
      backing API (`/auth/forgot-password`, `/auth/reset-password`), the
      operator notification center, and CLI. On `origin/develop`
      (`7f7ef4d`→`8795802`).

### Advertised-but-stub (honesty — either implement or stop advertising)

- [x] Geography **KML / GPX / Shapefile** appear in every API/UI/CLI type enum
      but `createGeographyFile` throws "not yet implemented" — GeoJSON is the
      only real type.
- [x] Search **"typo tolerance"** only re-ranks substring title suggestions, not
      the main FTS query; `enable_typo_tolerance` / `enable_accent_insensitive`
      are dead options.
- [x] User `.js` **programmable workflows** (`workflow-engine.ts:64` comment)
      have no loader and no JS sandbox — spec-only (`docs/specs/workflows.md` is
      unimplemented design).

### Dead-code cleanup (low)

- [x] **Storage failover / retry / metrics — DELETED 2026-07-30.** Even deader
      than described: the wiring setters (`setRetryManager` /
      `setFailoverManager` / `setMetricsCollector`) had **zero** callers
      anywhere, so `retryManager` / `failoverManager` / `metricsCollector` were
      permanently `null` and every `if (host.X)` branch in the ops files was
      unreachable. Removed the 3 manager classes + their 4 test files (55
      tests) + the setters/fields + the dead ops-branches (keeping the live
      circuit-breaker + direct-provider path) + the barrel exports, and the
      advertised-but-dead retry config (`retry_attempts` + `retry_initial_delay`
      / `retry_max_delay` / `retry_backoff_multiplier` / `retryable_errors`)
      from `storage.types.ts` / `storage.yml` / `civic init` — `42ab1f0` had
      just made the API apply storage.yml, so those keys were
      loaded-then-ignored. The circuit breaker stays (live, 18 tests; fail-fast
      on a down provider has standalone value). Verified 276 tests green across
      the storage unit suite (183), the characterization + API
      upload/download/delete/range suite (65), and the CLI storage suite (28).
      See follow-up below re: the now-orphaned health checker.
- [x] **Follow-up — REMOVED 2026-07-30.** `StorageHealthChecker` +
      `providerProbes` + `ProviderInit.performHealthCheck` + the dead config
      (`failover_providers`, `health_checks`, `health_check_interval`,
      `health_check_timeout`) were the failover subsystem's last leftovers — the
      checker ran a background `setInterval` probing providers, but
      `getProviderHealth` / `getHealthChecker` had **zero callers** (its sole
      consumer was the deleted failover recovery loop). **Removed** rather than
      wired: health-probing a single local-FS provider on a timer is near-zero
      value, and wiring it would mean inventing a consumer to keep
      failover-shaped code. If provider-health diagnostics is ever wanted, the
      right vehicle is an on-demand `StorageDiagnosticChecker` in the diagnose
      router (like the DB/search/config checkers), not this background timer —
      so removing it doesn't foreclose that. Also swept the stale
      `### Health & Metrics` doc section in `uuid-storage-system.md` (documented
      `/storage/health`, `/storage/metrics`, `/storage/usage` — **none of which
      exist**; metrics was removed in the prior pass, health now, usage never
      built). Circuit breaker stays. Verified: storage unit 166 +
      characterization/API/CLI 93; full api+integration+storage suite green.
- [x] **Realtime `PresenceManager` + `awareness.ts` — DELETED 2026-07-30.** Both
      were unwired dead code, reachable only through the `index.ts` barrel and
      never constructed in any live path (live presence runs through
      `y-protocols/awareness` in `yjs-sync.ts`). Removed the two files + the
      barrel exports + the 26-test `presence-manager.test.ts` (`awareness.ts`
      had **0** tests — untested dead code, not "false confidence"). ⚠️ The
      second half of this item was **stale**: `revokeUserConnections` is real
      AND core DOES emit `auth:sessions:revoked` (added `b82825b`, 2026-07-20) —
      `SessionOps.deleteUserSessions` fires it on the HookSystem `AuthService`
      receives via `initializeHooks()`, so the teardown is live end-to-end.
      Corrected the two comments that still claimed "core never emits"
      (`realtime-server.ts` + `session-revocation.test.ts`). Realtime suite
      green (12 files / 131 tests).
- [x] **CLI `cleanup.ts` — routed through core 2026-07-30.** It's a live,
      legitimate command (factory-reset complementing `civic init`), so **fixed,
      not deleted.** It now resolves its delete targets through
      `CentralConfigManager` (new `getProjectRoot()` + `getDataDir()` /
      `getSystemDataDir()`) instead of paths hardcoded relative to the CLI's
      install location, so a relocated `dataDir` / `CIVIC_DATA_DIR` — or the
      command run from a real install rather than the monorepo — targets the
      actual project. Dropped the stale `modules/api/{data,.civic}` hardcodes
      (unreferenced in source) and now removes the WHOLE `.system-data` dir
      (secret + storage creds too — the old code deleted only `civic.db` and
      left crypto material behind, so a re-init silently reused the old secret).
      ⚠️ The smoke test uncovered a **pre-existing** bug: cac camelizes
      `--yes-i-know` to the key `yesI-know`, so `options.yesIKnow` was always
      undefined and the FA-CLI-002 `--force` guard **refused every
      non-interactive run** (the documented CI path never worked) — fixed with a
      defensive `isForceAcknowledged()` read. Extracted
      `resolveCleanupTargets()` + `isForceAcknowledged()` as testable helpers;
      added `cleanup.test.ts` (8 tests) — the command had zero behavioral
      coverage before. Verified: a real relocated-`dataDir` project wipes +
      recreates the right locations; CLI suite green (12 files / 89),
      characterization test green (17).

## Discovered during the 2026-08-08 InstanceContext / DevX pass

- [x] **🔴 BLOCKING — `develop` CI is red: vitest exits 1 on an unhandled worker
      error.** `[vitest-worker]: Timeout calling "onTaskUpdate"`, raised inside
      vitest's own worker↔main RPC layer (no CivicPress frame in the stack).
      **All 201 test files and 1845 tests PASS** — vitest counts the unhandled
      error as a run failure, so the process exits 1 and `build-test` goes red.
      Reproduced on two consecutive CI runs of `efe7559`
      (`gh run     31283421555`) and in ~3 of 4 local full-suite runs. **FIXED
      2026-08-09.** Root cause, measured rather than bisected — an
      event-loop-lag probe in the main process and in every worker, plus per-RPC
      timing:

      Vitest's worker↔main RPC (birpc) puts a hard **60s** timeout on every
      round trip, and `onTaskUpdate` is one. A worker can only read the reply
      when its event loop reaches the **poll** phase. CLI tests drive the
      product with `execSync('node cli/dist/index.js …')`, which blocks the loop
      for the whole subprocess, and the `await`s between those calls resolve
      from an already-warm cache — awaiting a settled promise drains only the
      **microtask** queue and never advances the loop to timers or poll. So an
      all-synchronous test file runs start to finish without one loop turn.
      `tests/cli/users.test.ts` measured a **single continuous 44.0s block on an
      idle machine and 64.2s under full-suite contention** — the only block in
      the entire suite over 60s, matching the single error exactly. Meanwhile
      the main process's worst block was **0.0s** across 2020 task updates: the
      reply had arrived long before and simply sat unread, and when the worker
      came up for air Node ran the timers phase _before_ the poll phase, so the
      expired timeout fired ahead of the delivered response.

      **Why it was a regression:** this batch replaced
      `await simpleGit(dir).init()` in `createCLITestContext` with
      `createTestInstance()`'s synchronous `execSync('git init')`. That await
      was a real async child process — the one thing per `beforeEach` that
      yielded the loop. Removing it merged the fixture's two `node cli` spawns
      and the whole file's `execSync` calls into one unbroken synchronous run.

      **Fix (two layers):** `createCLITestContext` now `await`s its CLI
      subprocesses via `promisify(exec)` instead of `execSync`; and
      `tests/fixtures/event-loop-yield.ts` (a global `setupFiles` hook) gives
      every test one genuine `setImmediate` turn, which bounds the worst-case
      block to a single test's synchronous work and covers files like
      `tests/cli/sync.test.ts` that spawn the CLI from their own `beforeEach`
      rather than through the shared fixture. After the fix no worker block in
      the full suite exceeds 3s. ⚠️ **Watch out when measuring:**
      `npx vitest … | tail` reports _tail's_ exit code, which is how this stayed
      hidden — always capture vitest's own `$?`. Not papered over with
      `dangerouslyIgnoreUnhandledErrors`, which would mask real unhandled errors
      too.

- [x] **Stale rationale in `vitest.config.mjs`.** `pool: 'forks'` was justified
      by a comment saying it is needed "for API tests that use
      `process.chdir()`". **Re-evaluated 2026-08-09: keep forks.** The premise
      was wrong — `process.chdir()` was removed from the API fixtures but is
      still called by `tests/cli/sync.test.ts`,
      `tests/core/config-discovery.test.ts` and `test-setup.ts`'s cleanup, and
      it is simply unavailable in worker threads. Switching pools would also not
      have helped the RPC-timeout item above: a blocked thread cannot read its
      MessagePort any more than a blocked fork can read its IPC channel. Comment
      corrected to the real reason.

- [x] **`fileParallelism: 2` was a no-op** (found while investigating the
      above). `fileParallelism` is a **boolean**; any truthy value just means
      "run files in parallel", so the documented two-file cap never applied and
      the suite has always run at the pool default of
      `availableParallelism() - 1` forks. Left at the default deliberately —
      that is what CI has actually been exercising — with the config comment
      corrected and `maxWorkers` named as the knob for a real cap.

## Discovered during the 2026-08-09 post-fix housekeeping

Both found by inspecting what a full test run leaves behind on disk. Neither is
caused by the CI fix; both are the same cwd-resolution class the InstanceContext
pass closed elsewhere, in two places it did not reach.

- [x] **🔴 The API writes its audit trail to `process.cwd()`, not to the
      instance.** **FIXED 2026-08-09.** `AuditLogger` now resolves its path
      **lazily, per use**, from `getInstanceContext().systemDataDir`; the
      constructor option is renamed `dataDir` → `dir` (that name is precisely
      what invited core to pass `config.dataDir` and split the trail), and every
      caller that was passing a directory — core's DI singleton, three API
      diagnose sites, two CLI diagnose sites — now passes nothing and lets the
      context decide. Lazy matters: the five route modules construct at import
      time, before any context is installed, so an eagerly-computed path could
      never be right for them.

      All three locations now agree on `<systemDataDir>/activity.log`, which is
      where the bulk of the trail already lived — the API's cwd default landed
      there whenever the process started from the instance root, the normal case
      and the one the Docker image arranges. So this converges on the existing
      history rather than moving it. Pinned by
      `tests/core/audit/audit-logger-location.test.ts` (4 tests), which was
      negative-controlled: reverting the resolver to the old relative default
      fails 2 of the 4. ⚠️ Leftover: an orphaned `data/activity.log` (core's old
      `<dataDir>` location) may exist on instances created before this — nothing
      reads it now; delete or merge it by hand.

      Original report: `AuditLogger`'s constructor defaulted to the **relative**
      `dataDir = '.system-data'` (`core/src/audit/audit-logger.ts:54`), so
      `path.join` resolves it against the working directory at write time. Five
      API route modules construct it with **no argument at module scope** —
      `routes/config.ts:15`, `routes/notifications.ts:12`, `routes/audit.ts:7`,
      `routes/records/handlers-common.ts:6`, `routes/users/handlers-common.ts:3`
      — so records/users/config/notification audit entries land in
      `<cwd>/.system-data/activity.log`. This is the transparency trail, so it
      matters more than the notification-config equivalent already fixed.

      Two consequences, both observed. (1) **The trail is split in two.** Core
      builds the logger correctly but as `{ dataDir: config.dataDir }`
      (`civic-core-services.ts:251`), which writes `<dataDir>/activity.log` —
      note `dataDir`, not `systemDataDir`, so that is a _third_ location. The
      API routes write `<cwd>/.system-data/activity.log`. `GET /api/v1/audit`
      reads the cwd one, so the two agree only by coincidence when cwd happens
      to be the instance root (true in the Docker image, WORKDIR `/instance`;
      false for `civic serve` started from anywhere else). (2) **Tests pollute
      the checkout.** A full suite run appended 2204 entries to this repo's own
      `.system-data/activity.log` — including one whose payload points at
      `/tmp/api-test-…/data/.civic/org-config.yml`, i.e. the audited object was
      in a temp instance while the audit record went to the repo.

- [x] **The signing-secret writer runs after teardown and can strand a
      `secrets.yml` anywhere.** **FIXED 2026-08-09.** `cleanupAPITestContext`
      deletes its temp root correctly, yet 1186 `/tmp/api-test-*` directories
      had accumulated since 2026-07-20 (~125–240 per full-suite day, 442 MB
      total) containing **nothing but `.system-data/secrets.yml`**.

      Cause — the same shape as the `AuditLogger` item above.
      `SecretsManager` is a process-wide singleton that computed
      `secretsFilePath` **once, in the constructor**, from the FIRST caller's
      `dataDir`; `getInstance(otherDataDir)` then silently ignored its arguments
      forever after. So from the second API test onward, `initialize()` looked
      for the secret at the FIRST test's path, found nothing (that tree had been
      deleted), generated a fresh secret, and `generateAndSaveSecret`'s
      `mkdir(recursive)` **re-created the deleted directory** to hold it. Not a
      race with shutdown as first supposed — a stale pointer. It also means
      every test after the first was signing with a secret belonging to a
      different instance.

      Two more strays had the same root. `/tmp/.system-data/` (secrets.yml +
      storage/, 2026-07-20) came from `tests/core/security/secrets.test.ts`
      passing a bare temp dir as `dataDir`: `resolveSystemDataDir` takes
      `dirname(dataDir)` as the root, so the root was the shared `/tmp`. And
      `modules/realtime/.system-data/secrets.yml` (2025-12-22) is the same
      writer landing wherever the resolution pointed.

      Fix: `secretsFilePath` resolves **per use**, and `getInstance` actually
      re-points to the requested location, dropping the cached root secret and
      derived keys with it (they belonged to the previous instance). Added
      `SecretsManager.resetInstance()` to replace the
      `(SecretsManager as any).instance = undefined` reach-in the tests were
      using, and pointed the secrets tests at `<tempDir>/data` so their
      generated secrets land inside what they clean up. Pinned by
      `tests/core/security/secrets-instance-scoping.test.ts` (4 tests),
      negative-controlled: making `repointTo` a no-op — the old behavior — fails
      2 of the 4, including the cross-instance key leak.

      Measured after the fix: a full suite run writes **no `secrets.yml`
      anywhere under `/tmp`** (`find /tmp -maxdepth 3 -name secrets.yml
      -newermt <run start>` → empty), against ~125–240 stranded per run before.
      All three strays cleared 2026-08-09.

- [x] **Temp-directory litter: a full run left ~37 of its own directories
      behind.** **FIXED 2026-08-10.** Started as "ordinary teardown litter with
      no secret material" and was mostly that — but measuring it turned up **two
      production bugs**, both write-after-shutdown, which is why it is worth
      more than a line.

      Method: sweep `/tmp`, snapshot it, run the full suite, diff, then group
      the new directories by mkdtemp prefix — the prefix names the fixture. That
      gave an exact inventory (37 across 10 prefixes) instead of a guess, and it
      is how the two real bugs surfaced at all.

      **Production bug 1 — every transcription job leaked its source
      recording.** `CoreRecordsGateway.prepareAudio` stages the A/V in a
      `mkdtemp` dir and returns the path; `worker.ts` transcribed and never
      removed it. The whisper engine cleans its own scratch dir, so nothing
      owned the container — and the gateway's own comment notes "single-digit GB
      is normal, the upload cap is 16 GiB". A long-running instance fills its
      disk one meeting at a time. `AudioRef` now carries an optional
      `cleanup()`, the gateway supplies it, and the worker calls it in a
      `finally` so the failure path (the one that repeats on a retry loop) is
      covered too.

      **Production bug 2 — the realtime server wrote snapshots after
      `shutdown()` resolved.** Three separate undrained paths, found by tracing
      the writes and correlating them per-directory against teardown:
      (a) the periodic snapshot was `void this.runPeriodicSnapshots()`, so
      `clearInterval` stopped future ticks but not a pass in flight;
      (b) `RoomManager` fired `void this.finalizeRoom(...)` at two sites, which
      `clearAllGraceTimers()` cannot cancel once started; and (c) — the one that
      actually survived the first two fixes — `shutdown()` closes every socket
      *after* its final snapshot pass, and each close fires the disconnect
      handler, which armed a **fresh** finalize after the drain. Now:
      `pendingPeriodicSnapshot` and `RoomManager.drainFinalizations()` are
      awaited by shutdown, and a `shuttingDown` flag stops a client-leave from
      arming a finalize at all during shutdown (the final pass is authoritative,
      so this also removes a duplicate snapshot).

      The rest was genuine fixture litter: missing teardown in
      `discovery-characterization` (12/run), `password-recovery-service`
      (6/run), `csrf-middleware` (2), `audit-logger-failures` (3),
      `di/test-utils.test.ts` (1) — plus that last file's hardcoded
      `/tmp/custom-test`, a fixed path shared with every concurrent run that had
      been sitting there since 2026-07-20.

      ⚠️ Two more instance-root sites in the **realtime module's own** suite
      (`src/__tests__/test-utils.ts` ×2 and `realtime.integration.test.ts`) also
      needed the explicit `systemDataDir` — the module suites run from inside
      the package with their own vitest config, so a root-suite check does not
      cover them. **Check `modules/*` and `services/*` suites separately.**

      Verified: full root suite leaves **0** new temp directories; every module
      suite (`realtime`, `transcription`, `broadcast-box`, `storage`) leaves no
      `/tmp/.system-data` and no stray `secrets.yml`. 204 root files, lint 0
      errors, UI 56, realtime 12, transcription 7, broadcast-box 17, storage 18.

      ⚠️ **Follow-up 2026-08-10 — that "0" was the ROOT suite only, and the
      module suites had their own litter.** Measuring every suite the way CI
      runs them found ~88 more directories per full pass: 60 from the three
      storage fixtures (`orphaned-file-cleaner`, `streaming-operations`,
      `sidecar-manifest` — none had teardown, and two inline `mkdtemp`s in the
      first were missed by the first sweep), 20 from
      `broadcast-box/redaction-worker`, plus `bb-authz` and the newly-merged
      `config-defaults-resolution`. All now clean up.

      That sweep also surfaced a **third transcription bug**: `prepareAudio`
      creates its staging dir before the fetch that can fail, and a caller that
      gets an exception never receives the `AudioRef` — so it never receives the
      `cleanup()`. A session whose A/V could not be fetched stranded one empty
      directory **per retry, every cycle, indefinitely**. It now releases the
      directory itself before rethrowing. Its own tests never noticed because
      they asserted only on the rejection.

      **Measured end state: 1 directory after ALL suites** — `civicpress-uploads`,
      the fixed multer staging path created by production code and reused rather
      than accumulated. Everything else is zero. Lesson recorded: measure module
      and service suites separately; a root-suite number says nothing about them.

- [x] **e2e fixtures pass a bare tmpdir as `dataDir`, so their instance root
      becomes the SHARED `/tmp`.** **FIXED 2026-08-10.** Found 2026-08-09 by
      noticing `/tmp/.system-data` had reappeared after being cleared.
      **Test-only — not a production defect:** `resolveSystemDataDir` derives
      the root as `dirname(dataDir)` only as a fallback for a config built
      directly, never through `CentralConfigManager`, so a real
      `.civicrc`-backed instance is unaffected.

      The pattern is `testDir = mkdtemp(os.tmpdir(), 'bb-…')` followed by
      `new CivicPress({ dataDir: testDir })`. `dirname(testDir)` is `/tmp`, so
      `systemDataDir` resolves to **`/tmp/.system-data`** — shared by every test
      and every concurrent run on the machine, and outside the temp directory
      the test cleans up. Observed there: a `secrets.yml` and a populated
      `storage/recordings_raw/` full of `.mp4` fixtures. The tests clearly do not
      intend this — several of them go on to reference
      `path.join(testDir, '.system-data', 'test.db')` explicitly, so the fixture
      and the resolver disagree about where the instance root is.

      **Fix applied:** every affected construction now passes an explicit
      `systemDataDir: path.join(testDir, '.system-data')`. That was chosen over
      the originally-sketched `dataDir: join(testDir, 'data')`: the explicit
      value short-circuits the `dirname()` inference entirely (it is the first
      branch of `resolveSystemDataDir`), it is a single added line per site
      rather than a restructuring of each fixture's `records/` seeding, and it
      is exactly the path each file already assumes for its own sqlite database
      — so the fixture and the resolver now agree instead of merely coinciding.

      ⚠️ **The original file list above was incomplete — it was the result of
      grepping, and grep found the ones that say `dataDir: testDir`.** Fixing
      those seven and re-running the full suite showed `/tmp/.system-data`
      coming back anyway. Bisecting by directory, then by file, turned up
      **nine more sites**, none of which the grep pattern would have caught:
      `core/src/di/test-utils.ts` (the shared `createTestConfig` helper) and
      eight `core/src/**/__tests__` integration tests —
      `di/civicpress-integration`, `records/record-manager-audit-channel`, and
      the six saga tests (`saga-e2e`, `saga-failure-injection`,
      `create-/update-/archive-record-saga.integration`,
      `publish-draft-saga.integration`). **16 sites total.** Worth remembering:
      for "where does this stray file come from", bisecting the suite is
      reliable where grepping for a remembered code shape is not.

      Verified by measurement at each step. With the fixture unmodified a single
      run of `backfill-e2e` recreated `/tmp/.system-data` containing
      `secrets.yml` and a populated `storage/`; with the line added it does not.
      Bisecting all 57 `core/src` test files reported eight polluters before the
      fix and **zero** after. A full suite run now ends with no
      `/tmp/.system-data` and zero stray `secrets.yml` anywhere under `/tmp`.

The rest of this section is carried over from
`docs/plans/2026-08-08-contributor-devx-and-hardening.md` (now closed) so it
stays discoverable. Those items are **pre-existing** — surfaced by that work,
not caused by it.

- [x] **Legal numbering does not reach the primary editor path. FIXED
      2026-08-10.** `DocumentNumberGenerator` had exactly TWO production call
      sites (`RecordManager.createRecord`, `create-record-saga`). The draft →
      publish flow goes through `RecordManager.createRecordWithId`, which had
      **no numbering block at all**, so those records landed with **no
      `document_number`** — permanently unnumbered and invisible to
      `getDocumentNumbers()`, and so to the sequence of every record numbered
      after them. Numbering itself was already correct wherever it happened
      (fixed 2026-08-08); this was the gap in _where_ it happened.

      All three of these were fixed together, because they are one thing: the
      rule was written out twice and reached two of the three create paths.
      There is now a single authority, `core/src/records/document-numbering.ts`
      (`resolveDocumentNumber`), that every path calls — so a fourth create
      path cannot quietly miss one of the rules.

      Numbering happens at PUBLISH on this path, which is also the right moment
      for a legal register: an abandoned draft does not burn a sequence.

      ⚠️ **The index-sync path is deliberately exempt** (`skipDocumentNumbering`
      on `CreateRecordRequest`, set at `indexing-service.ts`). Sync is not
      creating records, it is re-reading ones that already exist on disk: the
      frontmatter is the authority for its own number, a number assigned during
      sync would live only in the database and vanish on the next re-index, and
      validating there would fail the sync of any corpus predating these rules.

- [x] **A caller-supplied `metadata.document_number` bypasses numbering. FIXED
      2026-08-10.** It was stored with no uniqueness check —
      `DocumentNumberGenerator.validate()` existed but had **zero call sites**,
      and the base record schema declares `document_number` with no pattern. A
      supplied number is now checked against the type's configured format
      (`ValidationError`) and claimed for uniqueness (`ConflictError`).

      ⚠️ `validate()` was itself broken for the case it would first be used in:
      it compared the parsed prefix against **`getDefaultPrefix`**, the built-in
      map, so on any instance configuring `document_number_formats` it rejected
      exactly what `generate()` emits. It now matches against the configured
      format (`matchesFormat`), sharing the regex builder with `matchSequence`
      — the same bug that function's comment already describes, in its sibling.

      Only LEGAL types are policed. A non-legal type has no configured format
      to be judged against (`getFormat` would answer `DOC`), so a
      locally-meaningful identifier on a meeting record is left alone.

- [x] **Document-number assignment is a read-then-write race. FIXED
      2026-08-10.** Two concurrent creates of the same type/year could be issued
      the same number — no lock, and no uniqueness constraint on the column,
      since it lives in the metadata JSON and there is no column to constrain.

      Fix: a `document_numbers` table whose PRIMARY KEY **is** the lock. The
      number is RESERVED before the record row exists, so the loser of a race
      gets a constraint violation and retries with the next sequence instead of
      silently duplicating. The next sequence is read from issued numbers and
      reservations TOGETHER, so a database predating the table gets the right
      answer with no backfill. Saga compensation releases the number rather
      than burning it. No FK to `records(id)` — reservation precedes the insert,
      so with `foreign_keys=ON` an FK would reject every reservation (same
      reason `record_locks` has none).

      **Negative-controlled, not just asserted:** restoring the old
      read-then-write shape makes both concurrency tests fail — 12 parallel
      creates all receive `BYL-2026-001` — and reverting the
      `createRecordWithId` fix fails 3 of the 5 publish-path tests.

- [x] **Make the pre-commit hook a fast, reliable subset. DONE 2026-08-10.** The
      full-suite hook was flaky on the dev VM (parallel DB/auth races), so the
      standing advice became `--no-verify` — which meant the hook gated nothing.
      This was Phase 2b's third bullet.

      ⚠️ **This entry was half-stale, which is worth knowing before trusting the
      next one.** The hook had ALREADY been slimmed to `lint-staged` +
      `registry:check` (by the Tier-A CI commit, which says so in passing). What
      was actually missing was the gate that catches something: `lint-staged`
      ran **Prettier only**, so no lint error could ever fail a commit —
      including `@typescript-eslint/no-explicit-any`, which is an **error** in
      `core`/`cli` `src`.

      **What landed:** ESLint over staged JS/TS/Vue, via
      `scripts/lint-staged-eslint.mjs`. ESLint is installed per package with a
      per-package `eslint.config.cjs` (the root `lint` script fans out with
      `pnpm -r --filter … exec eslint .`), so a staged set spanning several
      packages cannot be linted by one invocation. The script groups staged
      files by owning package and runs each package's own binary on its share.
      Ownership is DISCOVERED — walk up to the nearest directory having both an
      `eslint.config.*` and an installed `eslint` — rather than matched against
      a hard-coded package list, so a new package is linted the day it exists.
      Files under no such directory are skipped with a printed note, because a
      silent skip reads as "this passed lint".

      Warnings do not block; errors do. That matches CI (0 errors required, 8
      known warnings).

      **Measured, end to end:** a file with two `no-explicit-any` errors is
      REFUSED (verified `HEAD` did not move), and a real clean commit through
      the full hook takes **1.9s** — `registry:check` alone is 0.23s, ESLint on
      two files ~1.4s.

      ⚠️ **Tests and `tsc` are deliberately NOT in the hook.** Tests need a
      database and built `dist`; a sound typecheck is whole-program and needs
      sibling packages built. Both fail on a fresh clone for reasons unrelated
      to the commit — the identical trap that produced the `--no-verify` habit
      in the first place. Contract now written down in `CONTRIBUTING.md`.

      ⚠️ Note for this multi-worktree VM: `lint-staged` takes its own backup via
      **`git stash`**, and the stash stack is shared across worktrees. It
      creates and drops its own entry automatically, but see
      [[civicpress-precommit-suite-flaky]] before running concurrent commits.

      ⚠️ **Found by the new hook blocking this very commit — the markdown half
      was ALREADY a `--no-verify` generator.** `markdownlint --fix` has been in
      `lint-staged` all along, and it fails on any pre-existing violation in a
      file you touch, whether or not your edit caused it and whether or not
      `--fix` can repair it. Editing THIS tracker was impossible without
      `--no-verify`: five `MD036` (emphasis-used-as-heading) violations at lines
      1138–1307, none auto-fixable, none anywhere near a line being changed.
      Fixed properly here — those five labels are now real `###` headings, so
      they reach the document outline too — but the general shape remains: **a
      per-file linter will always be able to block you for somebody else's
      debt.** Worth watching; if it bites again, the answer is to fix the
      offending file rather than to loosen the hook.

- [ ] **`pnpm lint` reports 8 warnings, and they should be left alone until
      someone checks the unbuilt case.** 0 errors, so CI is green. Seven are
      "Unused eslint-disable directive" (`civic-core-services.ts:348`, four in
      `saga-hardening.integration.test.ts`, two in `single-file-handlers.ts`)
      plus one pre-existing `vue/multi-word-component-names`.

      ⚠️ **Do not just `--fix` them.** An earlier note claimed `1292aab` had made
      lint silent; it had not, and the reason the directives look dead is
      probably state-dependent: the rules they suppress
      (`no-unsafe-assignment`, `no-explicit-any`) only fire when
      `@civicpress/core`'s types do NOT resolve. CI builds before linting, so
      the built state is what reports them as unused — remove them and lint may
      go red on an unbuilt tree (a clean clone, or an editor before first
      build). Verify against both states before touching them; deliberately
      skipped 2026-08-09/10 as poor risk/benefit next to the correctness work.

- [x] **`ci.yml` (`build-test`) does not run on pushes to `develop`** — only on
      PRs, pushes to `main`, and `renovate/**`. So a branch can land on
      `develop` without the heavy suite ever running in a clean environment.
      That is exactly where the 2026-08-08 pass's one CI-only failure would have
      hidden (a test asserting on the gitignored `.civicrc`, green locally), and
      it is why the red `build-test` of 2026-08-08 sat unnoticed for a day.
      **FIXED 2026-08-09:** `develop` added to the push triggers. The manual
      stopgap (`gh workflow run ci.yml --ref develop`) is no longer required.
- [x] **Which types get numbered is a hard-coded list, not the config. FIXED
      2026-08-10 — maintainer chose the union.** Surfaced the same day while
      unifying the three numbering call sites, and deliberately left open then:
      `LEGAL_RECORD_TYPES` (bylaw, ordinance, policy, proclamation, resolution)
      was what triggered numbering, so an instance configuring
      `document_number_formats` for some OTHER type got a format that was never
      used, with no error saying so.

      Put to a maintainer as three options — leave hard-coded / union with the
      configured formats / warn but don't number — and **the union was chosen**.
      `isNumberedRecordType` is now "a built-in legal type OR a type with a
      configured format": writing the format down is how you ask for numbering.

      ⚠️ **Behaviour change on upgrade** for any instance already configuring a
      format for a non-legal type — those records begin receiving numbers at
      their next create. Nothing backfills, so such a type starts its sequence
      at 001 from the day of the upgrade rather than renumbering its history.

      A format entry only counts if it has a usable prefix: `getFormat` copies
      `prefix` straight through, so honouring a malformed entry would mint
      `undefined-2026-001` — a citable identity built from a typo. Config
      access stays non-fatal (matching `getFormat`), so an unreadable config
      leaves the built-in types numbering as they always did instead of failing
      every record creation on the instance.

- [ ] **`resolveModulesDir` precedence is exclusive** — a `modules/` directory
      beside the data root hides every installed-code module rather than
      merging. Intended (it preserves the dev/Docker layout) but sharp; revisit
      if instance-local modules become a real use case.

- [x] **🔴 The published-only gate — public reads were not gated at all.**
      **FIXED 2026-08-09.** The read path decided visibility by LOCATION:
      `read-handlers.ts` said "No status filter - table location (records table)
      determines published state" and `RecordStore.listRecords` agreed ("all
      records in records table are published by definition"). Nothing enforced
      it — `RecordStore.createRecord` inserts `status || 'draft'`, and
      `IndexingService.syncToDatabase` copies every on-disk index entry in
      whatever status it carries (a sync the API runs at startup).

      **Measured, not inferred.** Inserting one row per status and asking as an
      anonymous caller returned **every one of them** — draft, pending_review,
      under_review, approved, rejected, published, archived, and a custom status
      nobody declared. `GET /api/v1/records/<draft-id>` answered **200 with the
      full body**, and `/:id/frontmatter` served the frontmatter plus the entire
      markdown body. `GET /geography/:id/linked-records` had **no auth
      middleware at all**, so `req.user` was never populated and it returned the
      unfiltered corpus to everyone.

      Fix — visibility is now a property of the STATUS, fail-closed:

      - `RecordStatusConfig` gains `public?: boolean`; absent means not public,
        so a municipality's custom status ("in_camera", "legal_hold") cannot
        become world-readable by omission. `published`, `archived` and `expired`
        are the declared-public defaults — a repealed bylaw stays part of the
        public record. `mergeRecordStatuses` carries `public` across an override
        so re-labelling `published` cannot silently blank a public site.
      - `CentralConfigManager.getPublicRecordStatuses()` is the one authority.
      - `RecordsService.listRecords` gates any caller with no user; asking for a
        non-public status by name yields an empty result rather than falling
        through to "no filter". `getFrontmatterYaml` and the by-id read gate
        too (404, not 403 — whether an unpublished record exists at an id is
        not public either). `/linked-records` got `optionalAuth` so anonymous
        callers are gated while authenticated ones keep their view.

      Pinned by `tests/api/public-published-only.test.ts` (6 tests) which drives
      the read path with a row in every status, so it holds regardless of which
      writers exist. ⚠️ The one test that changed,
      `tests/integration/pagination-sql-side.test.ts`, called the service with
      no user while seeding `adopted`/`draft` fixtures — it now lists as an
      authenticated caller, because its subject is SQL filtering, not
      visibility.

      **Both follow-ups CLOSED same day (2026-08-09).**

      - **`GET /search` was the worst of the read paths** — it returned
        unpublished records **in full** to anonymous callers, not merely their
        existence. Gated.
      - **`GET /records/summary`** published a per-status histogram, so
        "3 drafts, 1 pending_review" was readable straight off the public API —
        the count and existence of unpublished work. Gated. Like
        `/linked-records` it had **no auth middleware**, so it also needed
        `optionalAuth` or authenticated callers would have been gated as
        anonymous.
      - All three read paths now share ONE function, `statusFilterFor(user,
        status)` in `records-service/listing.ts`. List, search and summary each
        reasoned about visibility independently before, which is exactly how the
        hole stayed open; there is now a single place to get it wrong.

      ⚠️ **A latent bug this surfaced, worth remembering.** The gate expresses
      "any publicly-visible status" as a comma-separated LIST, but three SQL
      builders accepted only a bare `status = ?` — `search/sqlite/sql-builder.ts`,
      `search/sqlite/facets.ts` and the LIKE fallback in `record-store.ts`. The
      list path had supported `IN (...)` for years; search never did. So the
      first version of this fix made public search return **nothing at all**
      rather than a filtered set — caught by probing the endpoint, not by the
      suite, which had no test for public search content. All three now parse a
      list the same way `type` already did.

Still open from the plan's own list, unchanged: the device `--enroll`
signing-key registration, the three metadata representations, and the
core↔storage circular build dep.

## Silent-no-op config sweep (2026-08-11)

Run deliberately, after hitting the same bug class three times in a week by
accident: **configuration that is documented and declared, and that nothing
reads.** Each earlier instance surfaced while doing something else —
`document_number_formats` for a non-legal type (never used),
`recordTypes.<type>.transitions` / `.roles` (declared in the spec AND the
TypeScript interface, never read), and `getControlledStatuses` skipping its own
gate. Three in one corner of the config surface is enough evidence to go looking
on purpose.

Method: enumerate declared keys (the `core/src/config` interfaces, the shipped
`core/src/defaults/*.yml`, and `docs/specs/workflows.md`), then grep for a
reader of each. A key with no reader is the finding.

⚠️ **Why a config no-op is worse than a missing feature:** the operator believes
it took effect. Nothing errors and nothing warns, so the belief survives until
something is audited.

### Findings

- [x] **`hooks.enabled`, `workflows.enabled` and `audit.enabled` are written
      into every instance and read by nothing. FIXED 2026-08-11 — removed from
      `civic init`** rather than implemented, per maintainer decision. New
      instances no longer carry keys that do nothing; existing `.civicrc` files
      keep theirs, still inert and now harmless to delete by hand. The comment
      at the write site records what reintroducing any of them would require,
      and flags that making the audit trail switchable from config is a decision
      to take deliberately rather than inherit from a template.

      ⚠️ **The first pass fixed ONE of four write sites**, and the miss is worth
      recording because it is the same shape as the bugs this sweep exists to
      find. `civic init` builds `.civicrc` on several paths — from-file,
      `--data-dir`, defaults, and interactive — each with its own object
      literal, and only the from-file one was patched. Caught by grepping
      `audit:` again after the merge, purely because the count looked wrong;
      nothing failed, because inert keys cannot fail. Two shipped **demo
      profiles** (`cli/src/demo-data/config/*.yml`) carried them too, plus
      `pre_commit` / `post_commit` / `auto_index` / `approval_process` /
      `log_changes`, none of which appear in `CentralConfig` at all. All now
      removed. **Lesson: for "stop emitting X", grep for X repo-wide after the
      edit — finding the reader is not the same as finding every writer.**
      Test fixtures keep their copies on purpose: they exercise the loader's
      tolerance of a pre-existing `.civicrc` that still has the keys, which is
      exactly the upgrade case. `civic init`
      writes all three into `.civicrc` (`cli/src/commands/init.ts`, `?? true`),
      and a whole-repo grep finds **no reader** — not under those names, not as
      `hooksEnabled` / `auditEnabled`, nowhere. They read as feature switches
      and are inert.

      The sharp one is `audit.enabled`. Setting it `false` does not stop the
      audit trail, and — worse for an operator reasoning about the system —
      seeing it `true` suggests the trail is on *because* of it.

      Deciding what to do needs a product call, not just a patch: either wire
      the three up, or delete them from what `civic init` generates. Note that
      for a civic system "the audit trail can be switched off in config" may be
      undesirable on purpose, in which case the honest fix is to remove the key
      rather than implement it.

- [x] **`workflows.yml` `can_edit` / `can_delete` / `can_view` are never
      consulted; `can_create` only by the CLI. FIXED 2026-08-11 — `roles.yml`
      documented as the authority** rather than wiring a second permission
      system, per maintainer decision. The three unenforced keys are gone from
      the shipped defaults; `workflows.yml` gained a header stating it governs
      status transitions only; and the spec's "Role Permissions" section is now
      a per-key enforcement table with an explicit warning that `can_view` does
      NOT control public visibility. ⚠️ One structural note: the `public` role
      kept an explicit empty `can_transition: {}` — deleting its only key would
      have left an empty mapping, and `validateTransition` would then report
      "role not found" instead of "that role may not make that transition".
      `docs/specs/workflows.md` documents all four under **"Role Permissions"**.
      Their only reader is `WorkflowConfigManager.validateAction`, which has
      exactly **one** call site — `cli/src/commands/create.ts` — and that call
      passes the literal `'create'`. So three of the four keys are dead
      everywhere, and the fourth is enforced in the CLI but not the API.

      The API enforces permissions through a *different* system entirely:
      `roles.yml` via `userCan` / `RoleManager`, at ~59 `requirePermission`
      sites. So there are two role configurations, one of which is largely
      decorative.

      ⚠️ **Security-adjacent, though NOT a vulnerability.** The spec's example
      is `public: can_view: [bylaw, policy, resolution]`, which an operator can
      reasonably read as "this is what the public may see". It is not: public
      visibility is governed by the status `public` flag added 2026-08-09,
      which is fail-closed and independent of this key. So nothing is exposed
      that should not be — but an operator could believe they had restricted
      public visibility here and be wrong.

### Checked and NOT findings

Recorded so they are not re-investigated:

- `analytics.yml`, `attachment-types.yml`, `link-categories.yml` and
  `geography-presets.yml` all have real readers.
- **The `org-config` fields are fine, despite appearances.** `timezone`,
  `repo_url` and the `custom.*` branding fields are written by `civic init` and
  never referenced by the bundled UI — but `GET /info` returns the org config
  **wholesale** (`organization: orgConfig`), so they are served to any client
  and a custom frontend can consume them. Unused by our UI is not the same as
  unread. This one was a false positive until the `/info` route was checked.
- `actions:` (manual UI triggers) in `docs/specs/workflows.md` is not
  implemented, but the spec's own status banner says so plainly. Honestly
  documented as a design target, not a silent no-op.

### Not yet swept

This pass covered `core/src/config`, `core/src/defaults` and the workflow spec.
Not yet examined: `roles.yml`'s own permission keys, `storage.yml`'s `global.*`
tuning block, `notifications.yml` channel options, and the `module.json`
manifest schema.

## Config sweep, pass 2 (2026-08-12)

The surfaces pass 1 left unswept. Same method: enumerate declared keys, grep for
a reader, report the orphans. Five findings; three fixed here, two need a
decision. ⚠️ Process correction carried over from pass 1: after removing a key,
grep it repo-wide AGAIN — finding the reader is not the same as finding every
writer.

### Fixed

- [x] **`storage.yml` `global.max_file_size`, `global.cross_provider_backup`,
      `global.backup_providers` — declared and written, read by nothing.**
      Present in `GlobalStorageSettings` and written by `civic init`; no reader
      anywhere. Removed from the type, the shipped defaults and `init`. The
      sibling keys in that block (`max_concurrent_uploads`,
      `circuit_breaker_enabled`, …) were checked and ARE read — they stay.

      ⚠️ `max_file_size` was the one that mattered. It reads as a
      platform-wide upload ceiling, but the only enforced limit is the
      **per-folder `max_size`** (`cloud-uuid-storage/validation.ts`), which
      reaches **4096MB** in the shipped folders. An operator setting a global
      100MB cap was capping nothing — the same false-belief shape as pass 1's
      `can_view`, and this one concerns resource exhaustion.

### Needs a decision

- [x] **🔴 FIXED 2026-08-12 — removed, leaving ONE transition authority.**
      Maintainer chose removal over fixing the format, consistent with the
      2026-08-11 decision that `workflows.yml` `can_transition` governs
      transitions and `roles.yml` governs record permissions; fixing the format
      would have created a second enforced system with no precedence rule.

      Removed: `status_transitions` from the shipped `roles.yml` (3 roles) and
      from the programmatic fallback `role-manager/default-config.ts` (**6**
      roles — the compiler found the extra three after the type field went,
      which is why the type was deleted first); the `RoleConfig.status_transitions`
      field; the 60-line `fromStatus`/`toStatus` branch in
      `RoleManager.checkPermission`; the dead, unexported `userCanTransition`;
      and `fromStatus`/`toStatus` from the `userCan` context type in
      `role-utils.ts`, `role-manager.ts` and `auth-service.ts` — leaving them
      would have kept a silently-ignored way to ask the question, which is the
      very defect this sweep exists to remove.

      Test fixtures were the point of the finding, so they were fixed too:
      `test-setup.ts` (3 roles) and `role-authorization.test.ts` no longer write
      a `status_transitions` shape no instance had, and the assertion that
      depended on it now checks the plain permission.

      ⚠️ Kept as the durable lesson: **a fixture that does not mirror the
      shipped configuration turns a green suite into evidence of nothing.** The
      original entry follows.

- [ ] **🔴 `roles.yml` `status_transitions` ships in a format the code rejects —
      and the test fixture hides it.** `RoleManager` reads this key when a
      permission check carries `fromStatus`/`toStatus`, and requires an OBJECT
      map (`{ draft: ['proposed'], any: ['archived'] }`). It explicitly bails on
      the other shape:

      ```ts
      if (Array.isArray(statusTransitions)) {
        // If it's an array, it's the old format - no status-specific transitions
        return false;
      }
      ```

      The shipped `core/src/defaults/roles.yml` declares it as an **array**
      (`['draft','review','approved','rejected','archived']`) for all three
      roles. So on a real instance this check denies **every role, including
      admin**. The suite does not catch it because
      `tests/fixtures/test-setup.ts` builds its own roles config using the
      OBJECT form — tests prove the feature works against configuration no
      instance ever has.

      **No live impact today**, and worth saying so plainly: the only function
      that supplies that context is `userCanTransition`, which has **zero call
      sites** and is not exported from `core/src/index.ts`. The hazard is
      latent — the moment anything calls `userCan(u, p, {fromStatus, toStatus})`
      (and `userCan` IS public), real instances deny what tests permit.

      Decision needed, because the options differ in kind:
      - **Remove** `status_transitions` from the shipped defaults, plus the dead
        `userCanTransition`. Consistent with 2026-08-11: `workflows.yml`
        `can_transition` is THE transition authority, and this would be a third.
      - **Fix the format** in the defaults so the mechanism works — but that
        deliberately creates a second enforced transition system.
      - **Delete the branch entirely** from `RoleManager`, and the test with it.

      ⚠️ Whichever is chosen, the fixture/default divergence is the real lesson:
      a fixture that does not mirror the shipped config can turn a green suite
      into evidence of nothing.

- [x] **`module.json` capability flags `routes`, `audit`, `cli`, `lifecycle`
      have no readers — DROPPED 2026-09-30 (maintainer decision).**
      `ModuleCapabilities` declared five; only `schemaExtensions` is consumed
      (`record-schema-builder.ts`, `module-resolver.ts`). A module author
      setting `capabilities.routes: true` got nothing — and unlike the other
      findings this one was a promise made to third-party module authors, so
      removing it from the type is a published-surface change rather than
      housekeeping. Removed from the type, from `module.schema.json` (whose
      `capabilities` rejects unknown keys, so a manifest still setting one fails
      validation naming the key rather than being ignored) and from the
      contract. Found on the way: **nothing loads a manifest's `entry` either**
      — `docs/specs/module-contract.md` §5 now says so, and withdraws the
      `ModuleEntry` interface that described dispatch that was never built.

### Still not swept

`notifications.yml` channel options (large, and channel wiring changed recently
— worth its own pass).

## Release-readiness review (2026-09-29)

Run to answer "what is left before v0.4.x is cut?". The trackers were read
first, then each claim was checked against source — and, for the first time,
against the repository's **code-scanning alert list**
(`gh api repos/CivicPress/civicpress/code-scanning/alerts`), which no document
in this repo had ever referenced. Most of this section comes from that list: 249
alerts were open on `main`, and none of them was recorded anywhere.

The roadmap-level answer — what the milestone still needs decided — is in
`docs/plans/2026-08-11-v04x-scoping.md` ("Release-readiness review"). This
section tracks the work.

⚠️ **Why nobody had looked.** Both scanners were introduced as _report-only_, so
they can never turn a build red, and the pull-request gate only reports alerts a
change **introduces**. A finding that was already there when the scanner was
switched on, or an advisory published against a dependency that has not moved,
is therefore invisible to every check the project runs. Green CI says nothing
about either.

### Security

- [x] **🔴 A record file can execute code. FIXED 2026-09-29.** Front matter is
      now read and written through `parseFrontmatter` / `stringifyFrontmatter`
      (`core/src/utils/frontmatter.ts`, exported from `@civicpress/core`), which
      replace the JavaScript engine with one that refuses. The `language` option
      cannot do this — an inline tag overrides it — so the engine itself is
      swapped. A refused file raises `ValidationError`, the indexer logs it and
      skips that file, and the rest of the index is built.

      Pinned three ways. A unit suite whose payload sets a global, with a
      **control test** that runs the payload through the unguarded library to
      prove the probe detects execution — without it, "was not executed" could
      pass vacuously. An integration test that plants a hostile record in a real
      instance and runs the indexer and the database sync, with a payload that
      writes a marker file, so the filesystem answers the question rather than
      the parser. And `@typescript-eslint/no-restricted-imports` in the core,
      cli and api lint configs, so a new direct import is an error.

      ⚠️ **The integration test was run against the old behaviour first, and it
      failed** — the marker file was written. So "the indexer executes a planted
      file" is a measurement, not an inference from reading the library.

      Correcting the count given when this was recorded: 24 call sites is the
      total — **22** `matter()` calls plus the **two** `matter.stringify()`
      calls — not 24 plus two. A 25th, `scripts/update-geography-colors.mjs`,
      runs unbuilt and cannot import the wrapper, so it passes the same
      `engines` option inline.

      `stringifyFrontmatter` deliberately does **not** re-parse the body.
      `matter.stringify(body, data)` does, which is both what made it a parse
      site and a bug of its own: a body beginning with `---` was read as front
      matter and folded into the record's metadata. The body is now opaque.

      The original entry follows.

      `gray-matter` 4.0.3 ships three front-matter engines — YAML, JSON and
      **JavaScript** — and picks one from the text that follows the opening
      delimiter. A file that begins `---js` or `---javascript` is handed to
      `eval`. Measured on the installed version rather than read off the
      documentation: `matter('---js\n{ probe: 6 * 7 }\n---')` returns
      `{ probe: 42 }`, with `process` in scope.

      **Reachability, stated carefully.** Every writer the API owns — the three
      record sagas, geography, templates — serializes with a header the server
      builds itself (`---\n` followed by YAML), so a request body cannot choose
      the engine; those paths were traced and no HTTP-reachable route to the
      evaluator was found. The exposure is a file that reaches the data
      directory **any other way**: `civic import` (which parses the file
      immediately), a restored backup, or a data repository edited or merged
      through Git. The indexer then parses it at API startup. For a platform
      whose stated archive format is Markdown-in-Git, "a contributor's file runs
      as the server" is the wrong property to have.

      This is CodeQL alert #118 (`js/code-injection`, critical), open since the
      scanner was enabled on 2026-07-30.

      A second defect rides along. Called **without** options, `matter()` stores
      every distinct input in a process-wide cache keyed by the entire file
      content, never evicts it, and returns the cached `data` object by
      reference — unbounded growth in a long-running API, and a mutation made by
      one caller is seen by the next caller that parses the same text. Going
      through the wrapper fixes this too, because passing options bypasses the
      cache.

- [x] **Dependency advisories have drifted: 54 open across 25 package versions —
      CLOSED 2026-09-30 (87 → 1).** The 2026-07-25 remediation took the tree
      from 94 to 2. Nothing in the lockfile has moved since, but the advisory
      database has: 26 alerts were opened in August and 28 in September. Several
      are on the request path — `multer` (uploads, 3 High), `qs`, `fast-uri` (5
      High, reached through `ajv`), `undici`, `nodemailer`, `js-yaml`, and
      `dompurify`, which is the XSS sanitizer. `nuxt` carries 7. The one
      Critical is in `@nuxt/devtools`, a development-only tool. Reachability of
      each advisory has **not** been assessed; the count is what the scanner
      reports.

      ⚠️ The pull-request gate will not catch this. It fails on advisories a
      change introduces, and the lockfile is byte-identical on `main` and
      `develop`.

      **Outcome.** Scanned the lockfile directly against OSV rather than
      trusting the dashboard count: 26 package versions, 87 advisory hits.
      Patch/minor bumps close all but GHSA-82fw-gwwq-j7x9 on `vitest` 3.2.6
      (dev-only; fix is vitest 4, a separate migration — **needs a decision**).
      Two gotchas worth keeping: (1) advisories published the same day the
      refresh was done made four already-chosen "clean" targets vulnerable
      (`brace-expansion`, `fast-uri`, `ip-address`, `markdown-it`) — rescan the
      lockfile right before opening the PR, not after choosing versions;
      (2) `pnpm -r update "@tiptap/*"` does not touch the transitive copies
      @nuxt/ui pins, so tiptap is held at one version by seventeen overrides.
      The tree also carried two copies each of `vue`, `vue-router` and
      `prosemirror-model/-view`, which is what broke `nuxt typecheck`; `pnpm
      dedupe` fixed it and should follow any future refresh. `@nuxt/scripts`
      (never registered or imported) and `@types/nodemailer` (nodemailer 10
      ships types) removed. (3) `scripts/audit-package-imports.mjs` reported
      `vue-i18n` as imported-but-undeclared in `modules/ui`, and it was
      dismissed as pre-existing — then CI failed on a clean clone: the UI test
      config aliased it to a hard-coded `.pnpm/vue-i18n@…_vue@3.5.35_…`
      directory that survived locally as a leftover and vanished once the tree
      moved. ⚠️ **An undeclared import that "works" is working through an
      accident; treat the audit script's `✗` lines as failures.** `vue-i18n` is
      now declared and the alias resolves through `modules/ui/node_modules`.
      Still reported, still pre-existing: `@civicpress/editor-schema`,
      `@tiptap/core`, `yjs` imported by root `tests/`. Refreshed, deduplicated
      and verified in the dependency PR.

- [x] **The CodeQL baseline was never triaged: 195 alerts. TRIAGED 2026-09-29**
      — `docs/audits/2026-09-29-codeql-baseline-triage.md` has a verdict for
      every production alert, what was fixed, and the dismissal reason for the
      fourteen that remain. Of the 79 in production source, one described
      something exploitable as the scanner described it (#118, the `gray-matter`
      engine); three groups were real but blind (a type walked out of the
      records root, the template root, the geography root); the rest were
      guarded, dead, or false positives — and are now confined where the
      filesystem call is, so the guarantee no longer depends on a validator
      elsewhere.

      ⚠️ **The findings that mattered were beside the alerts, not in them.**
      Each was found while checking whether an alert was right:

  - 🔴 `commit1`/`commit2` on `GET /diff/:id` were passed to git as arguments;
    `--output=<path>` wrote a file. **Measured as a self-registered user.**
    Fixed.
  - 🔴 Registering an account bypasses the published-only gate — below.
  - Template preview interpolated variable NAMES into a `RegExp`: exponential,
    from `templates:view`. Fixed.
  - Every email's HTML part was assembled without encoding; the reset email
    carries the username. Fixed.
  - The device-registration limiter keyed on the client's own `X-Forwarded-For`.
    Fixed.
  - `validateRequest` scanned notification data before checking its size: 169 s
    for 1 MB. Fixed.
  - `/diff/:id`'s filters always 500'd and its compare returned an empty diff by
    default; `/status/records` never counted a status; the raw config routes
    resolved paths against the working directory. Fixed.

  The 116 alerts in tests and scripts are not triaged individually; the document
  offers two ways to make that count honest, both a maintainer's call.

- [x] **🔴 Registering an account bypasses the published-only gate. FIXED
      2026-10-01 (PR #45).** The gate added on 2026-08-09 asks one question:
      `if (user) return { visible: 'all' }`
      (`modules/api/src/services/records-service/listing.ts`). Any authenticated
      user sees every status. `POST /api/v1/users/register` needs no
      authentication, no email verification and no switch to turn it off, and
      gives the `public` role.

      **Measured:** registered `passerby`, logged in, and as that user listed
      records in every status (`approved`, `draft`, `pending_review`,
      `rejected`, …), read a draft's body in full with a 200 where the anonymous
      request got a 404, and got the same set back from search. The gate
      protects against exactly one thing — not being logged in — and logging in
      is free.

      Not changed here, because the fix is an authorization-model choice: which
      permission grants sight of unpublished records? Using `records:edit` as
      the line matches the shipped roles (admin and clerk have it; `public`
      does not) but would hide unpublished records from a custom reviewer role
      that has `records:view` only. A dedicated permission is cleaner and
      changes `roles.yml`. Closing registration by default is a third shape.
      The 404 bodies of `/diff/*` and `/validation/*`, which list every record
      file on disk as `availableRecords`, are the same gap by another door.

      **Outcome.** Decided 2026-09-30 and landed in PR #45: a dedicated
      `records:view_unpublished` permission (granted to admin, clerk and
      council in the shipped `roles.yml`, not to `public`), an
      `auth.registration.enabled` switch in `.civicrc` (default on), and the
      404 bodies of `/diff/*` and `/validation/*` no longer list the record
      tree.

- [x] **`sanitizeVariableValue` in the template generator. DECIDED 2026-09-30,
      REMOVED 2026-10-02.** Five CodeQL alerts. It strips `<script>`,
      `<iframe>`, `javascript:` and `on\w+=` from values substituted into a
      **Markdown** template. It is bypassable (`<scr<script>ipt>` reassembles)
      and it **corrupts text**: "The condition = approved" becomes "The c
      approved", because `ondition =` matches. Every in-repo HTML render runs
      DOMPurify, so no active payload survives today. The choices: remove it and
      rely on output encoding at render (two characterization tests assert the
      current stripping); or keep it and accept both defects. Input to it is now
      bounded (20 KB per preview) so the quadratic patterns cannot stall the
      process meanwhile.

      **Outcome (2026-10-02).** Removed, with its call; values are substituted
      as given and the two characterization tests now pin that (including the
      text-corruption case). Markup safety stays with the renderers, which all
      run DOMPurify. The preview size bounds stay. The five CodeQL alerts close
      with the next scan of `main`.

- [ ] **A username has no length limit at registration.** `POST /users/register`
      requires a username and checks nothing else about it. It is stored, it is
      interpolated into the password-reset email (now encoded), and it is
      scanned by `validateRequest` (now after the size check). A bound is not
      controversial; what the bound and the character set should be is a call.

- [x] **`notifications.yml` privacy settings do nothing. DECIDED 2026-09-30,
      DONE 2026-10-02.** `security.filter_pii`,
      `security.encrypt_sensitive_data` and `security.audit_all_notifications`
      ship as `true`, are written into every instance by `civic init`, and are
      read by nothing — `NotificationConfig.getSecuritySettings()` has no
      caller. The functions they would control,
      `NotificationSecurity.sanitizeContent()` and `encryptSensitiveData()`,
      have no callers either, so the behaviour is absent rather than merely
      unconditional.

      Same defect class as the two config sweeps above, with a sharper edge: an
      operator reading `filter_pii: true` believes personal data is being
      filtered out of outgoing notifications. Removing a key from generated
      instances is a maintainer decision, so this is recorded, not changed.
      `notifications.yml` is the one configuration surface neither sweep
      covered; the full pass is recorded under "Notification configuration
      sweep" at the end of this section.

      **Outcome (2026-10-02).** All three implemented as decided (decision 5):
      `filter_pii` redacts what is persisted — the notification audit log and
      operator-inbox `body`/`data` — through `pii-redaction.ts`, never the
      sent message; `audit_all_notifications` mirrors every send attempt into
      the unified `AuditChannel` (channels, template, outcome, hashed
      recipient); `encrypt_sensitive_data` seals inbox `body`/`data` at rest
      with `AtRestCodec` (AES-256-GCM, `SecretsManager.deriveKey`), migrating
      plain rows once at start and decrypting through if later switched off.
      Wired in `completeServiceInitialization`; verified on a booted instance.
      The `sanitizeString` tag filter CodeQL flagged (#181, #186) is removed.

### Correctness and honesty

- [x] **`EditorHeader.vue` still decides for itself what "published" means.
      FIXED 2026-09-29.** `GET /api/v1/system/record-statuses` now serves the
      `public` flag for every status, `useRecordStatuses` exposes
      `isPublicStatus()`, and the editor asks instead of keeping a list. Unknown
      or not-yet-loaded statuses answer "not public", the same fail-closed
      default as the read gate.

      The list turned out to be the smaller half of the problem. Three dialogs
      **stated** things about public visibility that configuration did not back:
      publish promised "will become publicly accessible" for any status; archive
      said archived records are "not publicly accessible", which has been false
      by default since 2026-08-09; unpublish warned about leaving public view
      for records that were never in it. All three now follow the flag.

      Behaviour changes, stated rather than buried: "Return to draft" is offered
      from any status the workflow allows it from (it was offered for the
      hardcoded statuses only, and `draft` was also filtered out of the generic
      list, so other statuses had no route back from this menu); and the menu
      lists every transition the workflow allows except `draft` and `archived`,
      which have their own items — so a reviewed record now shows "Change
      status to Approved".

      Pinned by 17 component tests that read the real menu and the real dialog
      text, against a status table the test can reconfigure. Run against the old
      component, 9 of them fail. The 8 tests that existed before only asserted
      that the component rendered.

      The original entry follows. The v0.4.x scoping document lists this as gap
      4 and its outcome note says shape A — which included it — "is done". Half
      of A is: `modules/ui/app/components/editor/EditorHeader.vue` still
      hardcodes `['published', 'active', 'approved']` in two places. Since
      2026-08-09 the authority is the `public` flag on each record status, and
      the two disagree: `approved` is not public, but the editor treats an
      approved record as published.

- [x] **🔴 The shipped review chain cannot be walked. FIXED 2026-10-01 (PR
      #46).** Found while checking the fix above against a default instance, and
      **measured** on one built from the shipped `workflows.yml` and
      `roles.yml`. The project ships two status vocabularies and they do not
      agree:

  | Source                                   | Statuses                                                                                              |
  | ---------------------------------------- | ----------------------------------------------------------------------------------------------------- |
  | `workflows.yml` (transitions)            | `draft`, `proposed`, `reviewed`, `approved`, `archived`                                               |
  | `record_statuses_config` (record schema) | `draft`, `pending_review`, `under_review`, `approved`, `published`, `rejected`, `archived`, `expired` |

  `proposed` and `reviewed` — the first two steps of the shipped workflow — are
  not valid record statuses. Walking the chain as an admin, and again as a
  clerk:
  - A draft saved with `status: proposed` is accepted (200).
  - Publishing it answers **500**:
    `Schema validation failed: /status must be one of: draft, pending_review, under_review, approved, published, …`.
  - Publishing straight to `approved` is refused (403): "Allowed transitions:
    proposed, archived". The guard insists on the step that cannot be taken.
  - Publishing as `published` succeeds (201), and the record is then readable
    anonymously. `published` is not a workflow-controlled status, so this needs
    only `records:edit`.

  So in a default instance the review chain is unreachable **and** unnecessary:
  the one route to a public record goes around it. `approved`, where the shipped
  workflow ends, is not public.

  Which vocabulary wins is a product decision and it changes shipped defaults,
  so nothing was changed. The shapes: rename the workflow's steps to statuses
  the schema accepts; add `proposed` / `reviewed` to the record statuses; or
  make `published` a workflow target so publication is reached through the chain
  rather than beside it.

  ⚠️ The suite could not have caught this. The API fixture's `workflows.yml`
  does not define the `admin` role at all — the same probe against the fixture
  stops at "Role 'admin' not found in configuration" — so no test exercises the
  shipped chain. It is the fixture-versus-shipped-configuration lesson from the
  2026-08-12 sweep, again.

      **Outcome.** Decision 6 of 2026-09-30: `proposed` and `reviewed` are record
      statuses (non-public) and the shipped workflow gains `approved → published`,
      so the chain ends on a public status; the inline default gains `admin`.
      `tests/api/shipped-review-chain.test.ts` walks it on the shipped files.

- [x] **A draft that was never published has no transitions. FIXED 2026-10-01
      (PR #46).** `GET /api/v1/records/:id/transitions` returns `[]` for it, for
      every role: `getAllowedTransitions` looks the record up in the `records`
      table, and a never-published draft is only in `record_drafts`. The
      editor's status menu is therefore empty for exactly the records that are
      still moving through review. Measured alongside the entry above.

      **Outcome.** `getAllowedTransitions` falls back to the `record_drafts` row.

- [x] **"Change status to …" answers 500 when there is nothing to publish. FIXED
      2026-12-12** — `publishDraft` now answers `404 DRAFT_NOT_FOUND` (test in
      `tests/api/shipped-review-chain.test.ts`). Original note: The editor's
      generic status items go through `POST /records/:id/publish`, which
      requires a draft. For a record with no draft it throws a plain
      `Error('Draft not found')`, which surfaces as `500 INTERNAL_ERROR`
      ("Failed to publish record") rather than a 4xx. Return-to-draft and
      archive do not have this problem: they use `POST /records/:id/status`.

      Still open after the v0.4.x batch — PR #46 did not touch the publish path.

- [x] **Two routers promise the milestone that is about to ship. DECIDED
      2026-09-30, DONE 2026-10-01 (PR #44).** `/api/v1/workflows` and
      `/api/v1/hooks` answer every request with `501` and the message "planned
      for v0.4.x" (`retry_after_milestone: 'v0.4.x'`); the OpenAPI description
      in `modules/api/src/routes/docs.ts` repeats it. Tagging 0.4.0 with these
      unchanged makes the API state something false about itself. The options
      differ in kind — implement read-only views over `workflows.yml` and
      `hooks.yml`, re-point the milestone, or delete the routers.

      **Outcome.** Kept and retargeted: the `501` message names no release and
      `retry_after_milestone` is gone, in both routers and in the OpenAPI text.

- [x] **The audit trail: what "comprehensive" would have to mean. DECIDED
      2026-09-30, DONE 2026-10-02.** Scoping question 4 asked whether the audit
      log is a gap at all, and said it could not be closed without a statement
      of what is missing. This is that statement, verified from source:
  - `GET /api/v1/audit` — and therefore the Settings → Activity page — reads
    only the JSONL file, and only its newest 5,000 entries
    (`AuditLogger.tail(5000)`).
  - That file **deletes** its oldest entries. Past 10,000 lines `rotateIfNeeded`
    rewrites it keeping the newest 8,000. Nothing is archived, so the trail has
    a fixed horizon measured in events, not time.
  - The `audit_logs` database table is written by `AuditChannel` and read by
    nothing outside a test (`getAuditLogs` has no production caller).
  - Events raised in the API layer — configuration, users, record status and
    draft writes — go to the file only. Events raised in core go to both. So the
    file is complete but lossy, and the table is durable but partial.
  - Geography, templates, file upload and delete, indexing and record locks
    write no audit entry in either layer.

    **Outcome (2026-10-02).** All four parts landed: the activity file (and the
    notification audit log) archive past the line limit instead of deleting;
    `audit_logs` gained source / outcome / message / metadata / actor_username /
    actor_role / target_name through the migration ledger and the API's events
    go through `AuditChannel.log` (every `new AuditLogger()` in the API routes
    is gone; `civic create`, `commit`, `publish` and `diagnose` use the channel;
    `civic config` and `civic status` keep the file, they run without an
    initialized database); `GET /api/v1/audit` reads the table, filtered and
    paged in SQL, with a one-time import of the existing file on the first read;
    geography, templates, storage (single + batch), indexing and record locks
    log with the acting user. Verified by API tests through the reader.

### Test hygiene — found 2026-10-02

- [x] **Tests that boot without a hermetic instance context write into the
      repository's own `.system-data`. FIXED 2026-12-12** in the test setup, not
      in product code: `tests/fixtures/ambient-instance-guard.ts` (a vitest
      setup file) swaps the repository's ambient context for a throwaway
      instance before each test, in both copies of core. Measured: eleven
      `tests/core` files grew `activity.log` / `notification-audit.jsonl`
      before; the full suite (243 files) now leaves `.system-data` untouched.
      The "fail loudly" variant below was not built — it would need every bare
      test rewritten first. Original note: During a suite run the repo's
      `.system-data/notification-audit.jsonl` grows (mtime moves), and until
      2026-10-02 the same was true of `activity.log`: core tests that call
      `new CivicPress({ dataDir })` without `createTestInstance` /
      `setInstanceContext` inherit the ambient (repo) context, so their audit
      and notification writes land in the developer's instance. A test that
      wrote through `CentralConfigManager.getSystemDataDir()` overwrote the dev
      `activity.log` the same day (history before 2026-08-09 survives in
      `.system-data/archive/`). Fix shape: make the ambient fallback refuse to
      resolve to the repository root under `NODE_ENV=test` (fail loudly), and
      sweep `tests/core/*.test.ts` for bare `new CivicPress(` without a hermetic
      context (`user-management`, `database-integration`,
      `record-manager-audit-channel`, …). Test writes should assert their target
      starts with `os.tmpdir()`.

### Tracker corrections

Recorded because "the tracker said so" is how each of these survived:

- The scoping document's outcome note says shape A is done. Per-record-type
  transitions are; the hardcoded status list is not (above).
- The same document offers `routes/hooks.ts` as evidence that the hooks system
  "exists". That file is one of the two `501` stubs.
- `docs/project-status.md` listed the editor's activity feed as a stub. It has
  been real since 2026-08-03 (`EditorActivity.vue`, backed by Git history).
- The `[ ]` under "Needs a decision" in the 2026-08-12 sweep —
  `roles.yml status_transitions` — is the original text of an entry that was
  fixed the same day and kept for the record. It is not open work.

### Notification configuration sweep

The pass the two config sweeps left undone. Same method — enumerate the declared
keys, find a reader for each — with one addition that turned out to matter more
than the method: the file was loaded through the real reader, in the shape an
instance actually has, and the result was looked at.

- [x] **🔴 No notification could be sent on an instance created by
      `civic     init`. FIXED 2026-09-29.** Every writer the project owns
      produces `notifications.yml` in the _field_ shape
      (`enabled: { value: false, type: 'boolean', … }`): `civic init`, which
      copies the shipped defaults byte for byte; the config editor;
      reset-to-defaults; the migration. `NotificationConfig.loadConfig()` cast
      the parsed file to its typed plain shape without unwrapping it.

      Measured, on the shipped file:

  | Read                         | Got                       | Consequence                                  |
  | ---------------------------- | ------------------------- | -------------------------------------------- |
  | `isChannelEnabled('email')`  | the field object (truthy) | a channel switched **off** reads as on       |
  | `rate_limits.email_per_hour` | the field object          | `limit - count` is `NaN`; `NaN > 0` is false |
  | `checkRateLimit(['email'])`  | `allowed: false`          | **every send refused** as rate-limited       |

  It made no difference what the operator configured: with email switched on and
  SMTP details entered, the send was still refused. And because "off" read as
  on, a forgot-password request **minted a reset token that nothing could
  deliver**, against the documented rule that a token is minted only when a
  channel can reach the user.

  The reader now unwraps once, at load (`core/src/config/config-values.ts`), and
  accepts either shape or a mix. Pinned by tests that load the **shipped** file;
  against the old reader 10 of 11 fail, including the one that shows the token
  being minted.

  ⚠️ **This is the fixture lesson a third time, and the costliest.** Every
  notification test loads `tests/fixtures/notifications.yml`, which is written
  in the plain shape — a shape no tool in the project produces. The suite
  certified a feature that did not work on any instance. The rate-limit tests
  additionally mock `checkRateLimit`, so nothing pinned the path from a number
  in the file to a decision.

- [x] **A failed test email was reported as sent. FIXED 2026-09-29.**
      `POST     /api/v1/notifications/test` answered
      `{ success: true, data: result }` whatever `result.success` said, so the
      settings page showed "Test email sent" for mail that never left, and the
      raw channel errors went out in `data.errors`. Now a `500` with the generic
      message.

- [x] **Settings that are written, documented, and read by nothing. DECIDED
      2026-10-01, DONE for nine of twelve.** Each was checked by searching every
      spelling repo-wide and reading what came back. "Implement or remove" is
      the same call as in the two earlier sweeps, so none was changed.

  | Setting                                      | An operator would believe                     | What happens                                                                        |
  | -------------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------- |
  | `security.filter_pii`                        | personal data is filtered                     | nothing is filtered; `sanitizeContent()` has no caller                              |
  | `security.encrypt_sensitive_data`            | credentials or payloads are encrypted         | nothing is encrypted; `encryptSensitiveData()` has no caller                        |
  | `security.audit_all_notifications`           | it switches auditing on                       | auditing is unconditional                                                           |
  | `rules.retry_attempts`, `rules.retry_delay`  | a failed send is retried 3 times              | nothing retries; the queue is constructed and never used                            |
  | `auth_templates.*` (four templates)          | editing the subject or body changes the email | the text is hard-coded at the call site                                             |
  | `auth_templates.two_factor_auth`             | a verification-code email exists              | there is no two-factor feature                                                      |
  | `auth_templates.security_alert`              | the account owner is emailed                  | no email path; an operator-inbox row is written                                     |
  | `channels.email.provider`                    | it selects the provider                       | real mail always uses the `smtp` block; the setting is consulted by test sends only |
  | `channels.email.ses.*`                       | AWS SES is supported                          | there is no SES transport                                                           |
  | `channels.email.replyTo`                     | replies go to that address                    | never passed to the mailer                                                          |
  | `channels.email.sendgrid.sandboxMode`        | test sends do not deliver                     | no reader                                                                           |
  | `SMTP_*`, `SENDGRID_*`, `AWS_SES_*` env vars | the "preferred" way to supply credentials     | no code reads any of them; `docs/notifications.md` recommends them                  |

  ⚠️ The ones that misstate a protection are `security.*`, `two_factor_auth` and
  `security_alert`. `provider` is the one that misleads in practice: with
  `provider: sendgrid` and an untouched `smtp` block, a test email succeeds
  through SendGrid while real mail goes to `localhost:587`.

  `channels.sms.*` and `channels.slack.*` are not findings: they do nothing, and
  `docs/project-status.md` and the notifications spec say so.

      **Outcome (2026-10-01).** The three `security.*` keys are to be
      implemented (decision 5 of 2026-09-30; see the privacy-settings entry
      above). The other nine were decided and landed the same day:
      implemented — `replyTo` (applied to every email) and `provider` (real
      mail now builds the transport the file names; it always used the `smtp`
      block) and the `email_verification` / `password_reset` templates (the
      emails now take subject and body from the file, with a placeholder
      guard); removed — `two_factor_auth`, `security_alert`, `channels.email.ses`
      and the `ses` option, the `nodemailer` provider and block,
      `sendgrid.sandboxMode`, `rules.retry_*` with the unused queue and the
      `notify:retry` stub, and the `SMTP_*` / `SENDGRID_*` / `AWS_SES_*`
      environment-variable section and example file. An existing instance's
      file keeps working (unknown keys ignored, `nodemailer` read as `smtp`).

      Recorded for the deployment epic, not done: environment-variable
      overrides for the mail credentials would keep secrets out of a YAML the
      settings page can display; it adds a second source of truth and a
      precedence rule, so it wants designing with the Docker deploy, not here.

#### Checked and NOT findings

Recorded so they are not re-investigated:

- The limiter looks up `<channel>_per_hour`, which matches the key names in the
  file, and it is consulted on the send path. It was the **shape** that broke
  it, not the wiring.
- `channels.email.smtp.*`, including `tls.rejectUnauthorized`, is read and
  unwrapped correctly by the production wiring.
- No public or non-admin route serves the notification configuration. The three
  that return it are behind `config:manage` plus `system:admin`, and
  configuration export excludes it.
- Notification audit rows carry no recipient and no template data.

## BroadcastBox — found during the 2026-12-11 hardware test

Found while running the appliance end to end from a phone (start → in camera →
stop → redacted video + transcript) and during a Chrome pass on the new live
session controls. "Device" paths are in the BroadcastBox hardware repo.
Narrative and reproduction detail:
`docs/handoff/2026-12-11-bb-live-session-controls.md`.

### Landed on `feat/bb-live-session-controls` (not yet merged)

- [x] **Live session controls on the session record page** — public ↔ in camera,
      device-confirmed (`POST /broadcast-box/sessions/:id/visibility`);
      `LiveSessionPanel.vue`.
- [x] **A recording the device has lost is noticed** — status-report
      reconciliation (`SessionController.reconcileWithDeviceReport`), 409
      `SESSION_LOST_ON_DEVICE`, "Recording interrupted" on the page. Verified on
      the appliance (failed 67 s after its service was restarted mid-recording).
- [x] **A page reload signed the user out** — duplicate `Authorization` header
      (`app/utils/http-headers.ts`, `plugins/01-civicApi.ts`). Every full load
      by a signed-in user, on any page.
- [x] **Bearer token logged to the browser console** on auth restore
      (`stores/auth.ts`).

### Open — reliability of an unattended appliance (do these first)

- [ ] **Device tokens expire and nothing renews them** (`TOKEN_EXPIRY_HOURS` in
      `modules/broadcast-box/src/services/device-auth.ts`; the server has
      `refreshToken`, nothing calls it and nothing on the device asks for a new
      token). An appliance left alone for longer than the lifetime goes
      `AUTH_FAILED` → dormant and needs a manual re-enrol
      (`POST /devices/:id/enroll` + `configure_device.py --enroll`). Hit for
      real twice: the test appliance had been offline since September, and again
      on 2026-12-28 after fifteen days away. PARTLY DONE 2026-12-28 — the
      lifetime is 90 days instead of 7 (maintainer's decision: 90 days plus
      renewal), so an absence has to be three months long before it locks a box
      out. RENEWAL BUILT 2026-12-29, not merged or installed: server branch
      `feat/bb-device-token-renewal` (`POST /device-token/renew` under
      `/api/v1/broadcast-box`, behind the device token; the box signs a
      120-second server challenge with its enrollment Ed25519 key; tokens last
      91 days; the old token is never retired; `refreshToken` is deleted; a
      revoked device can no longer be switched back on), device branch
      `feat/device-token-renewal` (hourly check). Still to do: merge, install,
      and the live proof on the appliance. A device row without a signing key
      cannot renew (403 `SIGNING_KEY_REQUIRED`) and needs one re-enrolment.
- [ ] **`sources.set` accepts an audio source the device cannot open, then
      records from a fallback without saying so** (device
      `command_handler.py:1767`, "Using fallback audio source"). The ack says
      `configured`. A meeting can be recorded from the wrong microphone with no
      warning anywhere. Should refuse, or report the source actually used.
      PARTLY DONE 2026-12-12 — the "report the source actually used" half: the
      device says so in its start acknowledgment
      (`config_applied.source_fallbacks`, device repo branch
      `feat/report-source-fallback`, pushed, not installed), the server records
      it (`metadata.sourceFallbacks`, a `session.source_fallback` event) and the
      session page shows a red "Recording from a different microphone / camera"
      warning. Server and page are on this branch. Whether to refuse instead
      stays open (see the Decision item).
- [x] **Capture devices are enumerated only at device startup** — FIXED and
      installed on the test appliance 2026-12-12 (device repo
      `fix/capture-device-cache`): a camera or microphone plugged in later is
      now seen.
- [x] **`stop` on a session the device has already lost leaves it `stopping` for
      ever.** FIXED `a11bc072` (acknowledged stop; verified on the appliance).
      Was: Reconciliation only covers `recording`; extend it (or fail the
      session when the device nacks `stop_session`).
- [x] **The device does not report its current visibility.** Built 2026-12-12,
      in two halves. Server and page (this branch, live on the test instance):
      when two status reports in a row say something else than the recorded
      state, the session gets `metadata.visibilityMismatch`, a
      `session.visibility_mismatch` device event is logged, and the session page
      shows a red "The device and this page disagree" warning. Neither side is
      overwritten; a confirmed switch or an agreeing report clears it. Appliance
      (device repo branch `feat/status-reports-visibility`, pushed, **not
      installed on the test appliance yet**): the status report's session block
      carries `visibility`. Until that is installed the check has nothing to
      compare and stays silent (verified with a real recording).
- [ ] **A partial recording on the device is orphaned when its service restarts
      mid-session** — the file stays in `storage/<session>/`, is never uploaded,
      and nothing reports it. Looked into on 2026-12-12; not built, because the
      honest fix is a retention design, not a patch. What the code does today
      (device repo): (1) the upload queue is in memory only (`upload_queue.py`),
      so a restart also drops uploads that were queued or in flight, not just a
      recording in progress; (2) nothing records which sessions were delivered —
      there is no ledger or marker; (3) `StorageService.delete_session` is never
      called, so **every recording stays on the appliance's disk for ever, raw
      and unredacted, in-camera parts included** (27 session folders, about 0.6
      GB, on the test appliance; a real one fills up, and holds closed-session
      audio with no expiry); (4) the public / in-camera switch times live in
      memory (`upload_coordinator.py`), so after a restart the device no longer
      knows which parts of a partial file were in camera — **a leftover file
      must never be uploaded automatically**. Needs the maintainer's decisions:
      how long the appliance keeps a delivered recording, whether switch times
      are written to disk as they happen, and what an operator is shown for an
      undelivered one.
- [ ] **AUTH_FAILED exits the device process and systemd restarts it every ~30
      s** (unit ships `Restart=on-failure`). Needs the maintainer's call: stay
      alive but quiet, or exit with a code the unit does not restart.

### Open — operator experience

- [ ] **No scheduled recordings.** The API has start-now only; the device's
      scheduled/offline recording is a stub. Wants scoping (a meeting model
      exists as a spec:
      `docs/specs/2026-06-26-broadcast-box-meeting-model-design.md`).
- [x] **Device setup controls in CivicPress** — all landed: source picker
      (Settings → Broadcast Box → Sources, `DeviceSourcesDialog.vue`), online
      state + health per device, renaming a device, and (2026-12-12)
      picture-in-picture: choosing "Picture-in-picture (two cameras)" as the
      camera asks for the full-frame camera, the inset camera, its corner and
      its size; the layout is sent first and the camera switched only once the
      appliance accepted it. Offered only when two cameras are connected.
      Verified on the appliance from a 390 px browser, and by recording with it.
- [ ] **Picture-in-picture always records the inset top-right** (device repo).
      The layout stores the corner as `position`; the recording path read
      `pip_position` and fell back to the default. Seen on the appliance:
      bottom-right configured and acknowledged, top-right in the file. FIXED on
      device repo branch `fix/pip-position-ignored` (pushed, **not installed**)
      — until it is, the corner chosen in CivicPress has no effect.
- [x] **The appliance reports "Picture-in-Picture" more than once in its
      capabilities** — the status report appended it to a cached camera list on
      every report (and a single camera then counted as two). FIXED on device
      repo branch `fix/status-lists-pip-once` (pushed, not installed).
      CivicPress already shows it once.
- [ ] **Live preview in CivicPress** — the WebRTC relay through the device room
      exists; there is no viewer. Until then the appliance's own config UI is
      the only preview.
- [~] **A device's name does not reach CivicPress** — renaming it in the
  Rename-in-CivicPress LANDED (the practical fix). Still true that a name typed
  into the appliance's own UI goes nowhere. Was: appliance's config UI changes
  only the device.
- [x] **Session manifests arrive UNVERIFIED after
      `configure_device.py --enroll`** — the script built its enrollment service
      without the device's signing key, so no public key was registered. FIXED
      on device repo branch `fix/enroll-script-registers-signing-key` (pushed,
      not installed). The test appliance was enrolled with the old script, so it
      has no key on record and its manifests stay unverified until it is
      enrolled again with the fixed script — the maintainer's call, since that
      issues a new device token.

### Appliance fixes in the device repo

Branches `fix/capture-device-cache` and `fix/config-ui-enrolled-status` are
pushed and were installed on the test appliance on 2026-12-12 (verified:
reconnects, sources listed once, panel reports enrolled, a recording used the
configured microphone and completed). Not yet merged to the device repo's
`develop`.

- [x] **A microphone plugged in after startup is never seen** — root cause of
      the wrong-microphone recording: the video and audio device lists shared
      one cache timestamp, so the audio list was enumerated once at startup.
      Fixed on `fix/capture-device-cache` (separate timestamps, re-check before
      any fallback, fallback from a configured source logged as a warning).
      Installed 2026-12-12.
- [x] **`/api/status` says `enrolled: false` on an enrolled device** — fixed on
      `fix/config-ui-enrolled-status` (holding credentials counts). Installed
      2026-12-12.
- [ ] **Decision:** when the configured source is truly absent, should a
      recording refuse to start instead of using another input? Today it records
      from the first input found (now with a warning in the log).
- [x] **`list_sources` returns "Picture-in-Picture" once more on every call**
      (three times after three calls) — it appended to a cached list. FIXED on
      `fix/capture-device-cache`; installed 2026-12-12.
- [x] **`get_status` is an allowed command in the API but the device answers
      "Unknown command type"** — the device now answers it with its current
      status (device repo branch `feat/get-status-command`, pushed, not
      installed).
- [x] **Device token refresh needs a design before code**: the server could
      rotate (`refreshToken`, revoked the old token) but no route exposed it and
      the device never asked. Rotation can lock a device out if the reply is
      lost after the old token is revoked, and automatic re-enrolment is
      deliberately disabled (one-time codes). DESIGNED 2026-12-29 and built (see
      "Device tokens expire and nothing renews them" above): `refreshToken` is
      deleted, renewal never revokes the old token (it runs out on its own
      date), and a token alone cannot be renewed without the device key.

### Open — the appliance's local config UI (device repo)

- [ ] **`POST /api/config/apply` is a stub** (known: a unit test pins it
      deliberately, `test_is_still_a_stub_that_only_promises_a_restart`)
      (`web/api/routes.py:283`, "For now, just return success") — the UI's
      apply/restart button reports success and does nothing. Implement or remove
      the button.
- [x] **`/api/status` reports `enrolled: false` on an enrolled, connected
      device** — fixed and installed, see "Appliance fixes in the device repo".
- [ ] **The config UI closes itself 15 minutes after the service starts, with no
      setting.** A change adding `AP_MODE_TIMEOUT_MINUTES` (default unchanged)
      exists on a local device-repo branch, `feat/ap-mode-timeout-setting`,
      committed locally, not pushed — needs the maintainer's decision before it
      goes anywhere.

### Open — CivicPress UI and deployment

- [x] **Dev proxy strips `/api`** — FIXED `fce89ad3`
      (`modules/ui/dev-proxy.ts`). Was: (`modules/ui/nuxt.config.ts`,
      `nitro.devProxy['/api']`): with the documented `CIVIC_API_CLIENT_BASE=''`
      the proxied request reaches the API as `/v1/...` and login 404s, unless
      `API_BASE_URL` ends in `/api`. The config comment says the path passes
      through; it does not.
- [x] **A clerk cannot record on an instance made by `civic init`, old or new.**
      FIXED 2026-12-12. The earlier note here ("the shipped defaults are right")
      was wrong: the built-in fallback roles grant the clerk the four
      `broadcast-box:*` recording permissions, but `core/src/defaults/roles.yml`
      — the file `civic init` actually writes — never did. Added there. For
      instances that already exist, `civic doctor` now has a "Recording
      permissions" line that names what the clerk role lacks and where to add it
      (`cli/src/utils/role-status.ts`); verified against a copy of the test
      instance with its original roles file. Existing roles files are not
      rewritten: that stays the administrator's edit.
- [x] **Sidebar user menu shows "Guest" while signed in as admin** — FIXED
      `e75c27b0`: the account had no display name; falls back to the username.
- [x] **Home page "Sign in" button does nothing** — FIXED `52d14a1c`. Real
      cause: the layout opened the (hidden, modal) phone drawer on desktop, so
      the first click on ANY page was swallowed.
- [x] **Page loads spent the sign-in attempt limit** — found while testing;
      FIXED `f161bc34`. The strict /auth window counted the `me`, `csrf-token`
      and `providers` GETs; ~10 page loads locked an address out of signing in.
- [x] **The login page says only "Login failed" when the server answers 429**
      FIXED `19215b99`. — it should show "Too many authentication attempts — try
      again later".
- [x] FIXED `fe389457` (server already refused, cleanly). **"Start session"
      stays enabled while the only device is already recording** — what a second
      start does on a busy device is unchecked.
- [x] FIXED `4b3230b9`. **A record the user may not see says "Failed to load
      record"** — reads like a fault, not "you do not have access".
- [x] **BroadcastBox storage ignores `storage.yml`** — FIXED 2026-12-12; the
      real cause was not `backend.path`. The storage service is registered with
      default settings and applies `storage.yml` only when something initializes
      it. Storage routes and the transcription worker do; the BroadcastBox mount
      did not. On an instance without transcription, a recording uploaded before
      any storage route had been called was written under the default
      `.system-data/storage`, and could not be found once the configured
      location took over. It happened on the test instance: the first recording
      of 2026-12-11 is in the wrong folder. The mount now applies the file first
      (`modules/api/src/broadcast-box-bootstrap.ts`;
      `tests/broadcast-box/storage-config-on-mount.test.ts` fails without it).
      Also: `backend.path` really is a leftover (only `providers.<active>.path`
      is used) — the API log and `civic doctor` ("Storage location") now say so
      when the two differ, and a file with only the old `backend:` section gets
      a local provider at that path instead of failing to start.
- [x] **Production build of the UI on this branch** — checked 2026-12-12 in a
      separate working copy (`nuxt build`: no errors; the built app serves and
      loads its scripts). Only the usual chunk-size warning.
- [x] **A stopped session whose recording never arrives said "Finishing the
      recording" for ever** — FIXED 2026-12-12. When the device no longer holds
      a `stopping` session and reports nothing queued or uploading for a minute,
      the session gets `metadata.uploadMissing`, a `session.upload_missing`
      device event is logged and the session page says "The recording has not
      arrived". The session is not failed: the file may still be on the device
      and a late upload is still accepted. Reproduced on the appliance (service
      restarted as a recording was stopped: flagged after about 100 s; a normal
      stop is not flagged; a new recording can still be started). Appliances
      that do not report their upload queue are left alone.
- [x] **Settings → Broadcast Box, found by the browser pass of 2026-12-12** —
      all FIXED the same day: session rows overflowed a phone screen; status
      chips and dates ignored the site language; a device's "last seen" only
      moved when it connected (now with every status report); sessions were
      listed by record id (new sessions keep their title in `metadata.title`).
- [ ] **Escape does not close the phone drawer after its language submenu was
      used** — focus is left on the user-menu button inside the drawer; the
      first Escape closes the menu, the second does nothing. Tapping outside
      closes it. Minor, keyboard only. NOT REPRODUCED 2026-12-12 in headless
      Chromium at 500 px (open drawer, user menu, Language, choose Français:
      first Escape closes the menu, second closes the drawer). Seen only in
      Chrome on the Mac so far; needs exact steps before anything is changed.
- [x] **BLOCKER — a recording that never goes in camera is never published.
      VERIFIED 2026-12-12 on the test appliance** (fix installed with the
      maintainer's approval): a 30-second recording with no visibility switch
      arrived with one public segment, was published and transcribed within
      minutes. The device-repo branch still has to be merged. Original note:
      (found by the browser pass, 2026-12-12). The appliance sent an empty
      segment list for a fully public recording; the server reads an empty list
      as "visibility unknown" and holds it (correctly — fail closed). Only
      sessions with at least one switch were published. FIXED in the device
      repo, branch `fix/all-public-manifest-attests` (one public segment
      covering the recording; still empty when the device did not see the
      session start). Server unchanged. Open until installed on a device and a
      never-switched recording is seen to publish.
- [ ] **No way in the interface to release a held recording** — the API has
      `POST /broadcast-box/sessions/records/:id/redaction` (`retry`,
      `publish_public`, needs `storage:manage`), but nothing in the interface
      calls it, so a recording "waiting for review" stays there. Needs a
      Decision on who may attest and where the button lives.
- [x] **Record pages ignored the site language for dates and "Record ID"**, and
      the finishing line contradicted the "has not arrived" notice — FIXED
      2026-12-12.
- [x] **The API process ran out of memory after about three hours and died.
      FIXED 2026-12-12.** Cause, from a heap sample of the running process:
      `RecordSchemaValidator.validate` compiled the record schema on EVERY
      validation, from a fresh deep copy, and Ajv keeps every schema object it
      compiles. Every record read (`getRecord` → `parseFromMarkdown` →
      `validate`) therefore leaked a compiled schema; the workers that re-read
      held session records every ten seconds only made it fast. It affects any
      long-running server, not just this instance. The suite could not see it:
      under test the validator built a new Ajv per call. Now each distinct
      schema is compiled once (bounded at 200). Measured on the test instance
      over 150 s idle: 298 → 389 MB before, 44 → 45 MB after. Still open,
      separately: nothing restarts the API if it dies (a deployment question).
      Original note: (test instance, 2026-12-12 02:20 → 05:28 UTC; heap at the 4
      GB limit, "Ineffective mark-compacts near heap limit"). Nothing restarted
      it, so the instance was down for nine hours unnoticed. Not diagnosed. What
      was unusual in that run: about ten session records held at "visibility
      unknown", which the redaction and transcription workers re-examine every
      cycle (the log has ~14,000 "holding" lines), so a leak per held record per
      cycle is the first thing to rule out. Needs a heap profile before a fix; a
      process supervisor for the API is a separate, deployment question.
- [x] **An open session record page did not show the video and transcript when
      processing finished** (browser pass, 2026-12-12) — FIXED: the page
      re-reads the record quietly while the public video or the transcript is
      outstanding (`useSessionProcessingRefresh`).
- [ ] **Decision: session record page layout** — the recording is only inside
      the collapsed "File Attachments" panel, and "Additional information" shows
      the raw `capture` block (device id, file ids, segments) as JSON to anyone
      who can read the record. Not a leak: the raw file id answers 401 / 403 to
      signed-out and public users (checked 2026-12-12). Should a session show
      its player up front, and should the capture block be hidden from
      non-staff?
- [ ] **A public variant can be fetched by its file id without signing in, even
      while its session record is still a draft** (checked 2026-12-12:
      `GET /storage/files/<public variant id>` → 200 signed out). The id is
      unguessable and only shown to people who can read the record, so exposure
      is narrow; whether the file should follow the record's visibility is a
      Decision.
- [x] **The cookie notice returned on every page load after "Opt out"** (browser
      pass, 2026-12-12) — FIXED: a refusal is remembered in local storage
      (`useCookieConsent`). Nothing reads the answer yet: no code behaves
      differently after an opt-out, which is worth a look when analytics or any
      optional cookie is added.

### From the platform-wide UI audit (`docs/audits/2026-12-12-ui-audit.md`)

- [x] **Route-guard messages were hard-coded English and some named the wrong
      task** — FIXED: one translated message for all guards (`denyAccess`).
- [x] **`/geography/create` and `/geography/[id]/edit` had no guard** — FIXED
      (`require-geography-manage`); the create / edit buttons now check
      `geography:manage`, the permission the API enforces, instead of a
      permission and a role that do not exist.
- [x] **Raw record page used the browser's date format** — FIXED.
- [x] **`/auth` showed a lone English "Login" button** — FIXED: redirects.
- [x] **A refused request was shown as empty data** — FIXED: `/settings/storage`
      says "no access" after a 403 (and "could not be loaded" otherwise) instead
      of "0 files"; `/settings/broadcast-box` no longer requests devices for a
      role that may only see sessions. Still open: Storage is linked from
      Settings for roles that cannot use it (which permission the config
      endpoint should need is a Decision).
- [x] **Hard-coded English** from the audit — moved to the translation files on
      2026-12-13 (store toasts, record page, Drafts, geography, media player,
      verify-email, user detail, status-change control, configuration index,
      setup page, record-form lock messages).
- [ ] **English that is not in this code**: "Show popup" aria-labels on the
      records filters come from the component library defaults; the
      configuration file names and descriptions come from `/config/list`.
      Translating either needs a small design choice (library locale setting;
      keys or a name map for the config list).
- [x] **Record edit page** breadcrumb ("Drafts" for a published record) and
      sideways scroll at 500 px — FIXED 2026-12-13.
- [ ] **Decision (data integrity): a record read returns an id it cannot be
      fetched by.** The indexer keys a file-imported record by its slug
      (`entry.slug || file name`, `indexing-service.ts` `syncToDatabase`), while
      `RecordManager.getRecord` returns the id parsed from the file's
      frontmatter. For the six sample records these differ (`noise-ordinance` vs
      `record-1723248000000`): list and read disagree,
      `GET /records/<returned id>` is 404, and the edit form saves its draft
      under the returned id, which the API treats as a _new_ draft ("Title and
      type are required for new drafts" on an empty body) rather than an edit of
      the published record. Records created through the API or the appliance are
      unaffected. Options: (a) the read returns the id it was looked up by; (b)
      the indexer keys by the frontmatter id and slugs become an alias; either
      way existing rows or files need a one-time reconciliation. Until decided,
      editing imported records in the UI is unsafe.
- [x] **Verify-email** repeated its failure message and offered "back to
      profile" when signed out — FIXED 2026-12-13.
- [ ] **Decision: reset-password shows the form for a bad token.** Checking on
      load needs an endpoint that tells an anonymous caller whether a reset
      token is valid (a small oracle, and one more thing to rate-limit). Today
      the answer comes only on submit.
- [x] **`settings/users/[username]`** redirected silently and was in English —
      FIXED 2026-12-13 (message via `denyAccess`, page translated).
      `settings/configuration/[file]` only forwards to its guarded edit page.
- [x] **Unauthenticated compute endpoints** `/geography/validate` and
      `/geography/presets/:key/apply` — CHECKED 2026-12-13: both sit under the
      API's global per-address limit (1000 requests per 15 minutes, `RateLimit`
      headers present on the response). No stricter window of their own; none
      added.
- [ ] **Decision: record identity in the UI** — the `<h1>` and breadcrumb show
      the record id, the URL uses the slug for some types and the id for
      sessions, and the id in a slug URL gives 404.
- [ ] **Decision: lists** — items are not links (no new-tab, no middle click);
      previews show raw Markdown; the home page and the record page show
      different dates for the same record.
- [ ] **Decision: hide Drafts** from roles that cannot create records.
- [ ] **Decision: cookie notice position** — it sits over the Language submenu
      until answered.
- [x] **The live panel polled every 5 s for a session whose upload was flagged
      missing** — FIXED 2026-12-13: once a minute in that state.
- [x] **Bare ":" after translated labels** (no French space) in 31 places —
      FIXED 2026-12-13 (`common.colon`).
- [x] **Session record showed "No attachments" for a few seconds after the
      recording completed** — FIXED 2026-12-13: the page says the recording
      (then the transcript) is being prepared while it waits.
- [ ] **Unexplained sign-out** seen once by the browser session (a fresh page
      load's token check answered 401 for a ten-minute-old token). The API had
      not restarted; a second sign-in does not end the first. It coincided with
      a UI dev-server restart. Watch for a repeat.
- [ ] **Decision: two meanings of "draft"** — session records carry a "Draft"
      status badge while the Drafts page (unpublished edits) is empty for the
      same user.
- [x] **Six appliance branches installed on the test box** 2026-12-13, with the
      maintainer's approval: `fix/pip-position-ignored`,
      `feat/report-source-fallback`, `fix/status-lists-pip-once`,
      `feat/get-status-command`, `feat/status-reports-visibility`,
      `fix/enroll-script-registers-signing-key`. The combined tree (those six
      plus the three installed earlier, on `develop`) is the appliance branch
      `integration/box-2026-12-13`; 950 unit tests pass on it. None of the nine
      is merged to appliance `develop` yet.
- [x] **Inset corner fix verified on the box** 2026-12-13: configured
      bottom-left, recorded bottom-left (`fix/pip-position-ignored`).
- [x] **Verified on the box** 2026-12-13: picture-in-picture listed once per
      source listing; `get_status` answered; status reports public / in camera
      through a switch and back. Not exercised: the start message when a
      configured input is absent (needs an unplugged device), and the enrol
      script's signing-key registration (needs a re-enrol).
- [x] **🔴 Nobody could change a record's status from the record page** — the
      buttons sat in a `default` slot the timeline component does not have, and
      the test stub had one. FIXED 2026-12-13 (`wrapper` slot; stub now mirrors
      the real slots). Found by the browser session as admin.
- [x] "1 fichiers" on the record page; setup breadcrumb wording — FIXED
      2026-12-13.
- [x] **Configuration edit page**: unset values in a plain-format file were
      shown as "Unsupported or missing field definition" (ten org fields and the
      four social ones had no input); labels doubled; English — FIXED
      2026-12-13.
- [x] **Raw YAML page and user edit card header** were English — FIXED
      2026-12-13.
- [x] **Activity page**: US date format in French; filter row overflowed at 800
      px; raw "success" badge — FIXED 2026-12-13. Action names and messages stay
      as the server wrote them (audit data).
- [x] **BroadcastBox settings, small**: revoked device offered Sources and
      rename; "— ·" with no room; rename's Save enabled before a change; the row
      did not show the camera — all FIXED 2026-12-13.
- [ ] **Camera names end with a stray colon** (appliance device string).
- [ ] Storage folder descriptions are English (from the storage config).
- [x] **Public `/info` returned `{value, type, …}` objects for the
      organization** whenever `org-config.yml` was in the form editor's format
      (the shipped default, or after any save through the settings form) — FIXED
      2026-12-13: `CentralConfigManager.getOrgConfig` unwraps.
- [ ] **Decision: what a form save does to a plain config file.**
      `saveConfiguration` rewrites it into the wrapped format, drops `version` /
      `created` / `updated`, synthesizes a description equal to the key, writes
      a cleared field as `""` instead of null, and leaves the change uncommitted
      in the data repo. Options: keep a plain file plain; or convert once using
      the shipped default's metadata and keep the three header fields under
      `_metadata`.
