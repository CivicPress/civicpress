# Known test issues

**Started:** 2026-06-04 (with the dev-state baseline audit — see
`2026-06-04-dev-state-baseline-audit.md`). **Purpose:** central registry of
failing or non-functional tests / test runners that are knowingly deferred. Each
entry has a reproduction recipe, a root cause, and a deferral rationale. New
entries land with a date and a SHA pointer.

This file is not a TODO. It is an honest map of what doesn't work so future
sessions can address each item with full context. Items here are explicitly
**out of scope** for whatever session encounters them unless that session is the
dedicated one named in the "Deferred to" column.

---

## Per-workspace test runners that don't actually run

### W1 — `pnpm -C core test` (jest) is broken

**Status:** RESOLVED 2026-06-17 (workspace-test-runner-setup session, branch
`test/workspace-runners`). Added `core/vitest.config.mjs` (scoped to core's
colocated `src/**/__tests__/**`, node env, forks) and switched
`core/package.json` `"test": "jest"` → `"vitest run"` (+ `test:run`,
`test:watch`). Removed the dead `jest` + `@types/jest` devDeps (no jest
config/key/imports ever existed). `pnpm -C core test` → 35 files / 358 tests
pass. Scope note: the per-workspace runner covers core's colocated unit tests;
the root runner (`pnpm test`) remains canonical and additionally owns
`tests/core/**` integration tests. Mirrors the existing `modules/storage`
pattern; verified the root collection is unchanged (124 files / 1324 cases) and
the sub-config does not leak into root runs.

**Reproduction:**

```bash
pnpm -C core test
```

**Result:** `Test Suites: 36 failed, 36 total / Tests: 0 total`. Every suite
fails at the babel-parse step on `type: 'sqlite' as const` and similar
TypeScript syntax.

**Root cause:** `core/package.json` declares `"test": "jest"` but there is no
`jest.config.*` file and no `"jest"` key in `package.json`. Jest defaults to
babel-jest, which (without `@babel/preset-typescript` or `ts-jest`) cannot parse
TypeScript.

**Why it doesn't matter for current correctness:** the `tests/` at the repo
root + the colocated `core/src/**/__tests__/**/*.test.ts` files are picked up by
the root vitest run (`pnpm run test:run`), which has the right environment +
transformer set up. So the actual test coverage exists; it just doesn't flow
through `pnpm -C core test`.

**Implication for callers:** any plan that says `pnpm -r test:run` or
`pnpm -C core test` will fail in a way unrelated to what it's testing. Use the
root vitest invocation instead.

**Deferred to:** workspace-test-runner-setup session (see `D4` in the 2026-06-04
audit). One-day chore.

### W2 — `pnpm -C cli test` (jest) is broken

**Status:** RESOLVED 2026-06-17 (workspace-test-runner-setup session). Added
`cli/vitest.config.mjs` (colocated `src/**/__tests__/**` + `@civicpress/core` →
`../core/dist/` alias, since some CLI unit tests import core), switched
`cli/package.json` `"test": "jest"` → `"vitest run"` (+ `test:run`,
`test:watch`), and removed the dead `jest` + `@types/jest` devDeps.
`pnpm -C cli test` → 11 files / 84 tests pass. Same scope note as W1
(`tests/cli/**` integration tests stay with the root runner).

**Reproduction:**

```bash
pnpm -C cli test
```

**Result:** `Test Suites: 11 failed, 11 total / Tests: 0 total`. First failure:
`cli/src/commands/__tests__/publish.test.ts:30` — `Missing semicolon (30:9)` at
`let cli: any;`.

**Root cause + implication + deferral:** identical to W1. Tests run via root
vitest.

### W3 — `pnpm -C modules/api test:run` finds no test files

**Status:** RESOLVED 2026-06-17 (workspace-test-runner-setup session). Added
`modules/api/vitest.config.mjs` (colocated `src/**/__tests__/**` +
`@civicpress/core` → `../../core/dist/` alias). The `test`/`test:run` scripts
were already `vitest`/`vitest run`; they just lacked a config to resolve include
globs from the workspace cwd. `pnpm -C modules/api test:run` → 3 files / 35
tests pass. Same scope note as W1 (`tests/api/**`, `tests/e2e/**`,
`tests/integration/**` stay with the root runner).

**Reproduction:**

```bash
pnpm -C modules/api test:run
```

**Result:** `No test files found, exiting with code 1`. Vitest reports the
include pattern inherited from the root config:
`tests/**/*.test.ts, tests/**/*.spec.ts, core/src/**/__tests__/**/*.test.ts, ...`
— none of which match `modules/api/src/**/__tests__/**`.

**Root cause:** there is no `modules/api/vitest.config.{ts,mjs,js}` file. Vitest
searches upward, lands on the root `vitest.config.mjs`, and applies its include
patterns. The root patterns DO cover `modules/api/src/**/__tests__/**/*.test.ts`
(line 47 of `vitest.config.mjs`), but only when vitest is invoked from the
**root** (so `process.cwd()` matches the workspace root). From `modules/api`'s
cwd, the paths don't resolve.

**Why it doesn't matter for current correctness:** root vitest does cover
modules/api tests. The Phase 2d closure report's "270/270 api" number came from
there.

**Deferred to:** workspace-test-runner-setup session.

---

## Pre-existing test failures (root vitest, node env)

### W4 — `tests/core/oauth-provider.test.ts` (4/7 failing)

**Status:** RESOLVED 2026-06-17 (test-suite-repair session). Root cause was
deeper than "no mock": the test _did_ `vi.mock('octokit')`, but the source
resolves `octokit` from `core/`'s node_modules while this root `tests/` file
resolves it from the root, so the module mock missed and real `api.github.com`
calls ran. Also, the `OAuthProviderManager` constructs its own internal
`GitHubOAuthProvider`, which a direct-provider mock can't reach. Fixed by
dependency injection: `GitHubOAuthProvider` and `OAuthProviderManager` now take
an optional `OctokitLoader` (defaulting to the dynamic-import loader); the test
injects a fake loader — no module mock, no network. 8/8 pass (added a case for
the Octokit-unavailable branch).

**Was:** pre-existing; the test was never independent of a live GitHub API.

**Reproduction:**

```bash
pnpm vitest run tests/core/oauth-provider.test.ts
```

**Failing cases:**

- `GitHubOAuthProvider > should validate GitHub token and return user info`
- `GitHubOAuthProvider > should handle missing email gracefully`
- `OAuthProviderManager > should validate tokens through registered providers`
- `OAuthProviderManager > should get user info through registered providers`

All fail with `Invalid GitHub token`. The test constructs a
`GitHubOAuthProvider` with a fake token and calls `validateToken(...)` against
the real `https://api.github.com/user` endpoint.

**Root cause:** no mock of the HTTP layer. The test was written against a real
(working) GitHub token during development and committed without the mock.

**Fix outline (for the future session):** mock `fetch` / `undici` at the test
level, return a synthetic GitHub user response, assert the parsed shape. Same
pattern can cover `notification-system > should register and use email channel`
(W5).

**Deferred to:** vitest-mock-strategy session (combined with W5 + D1 below).

### W5 — `tests/core/notification-system.test.ts > should register and use email channel` (1/12 failing)

**Status:** RESOLVED 2026-06-17 (test-suite-repair session) — together with D1,
same root cause and fix. The `vi.mock('nodemailer')` in this file missed for the
same cross-workspace resolution reason as W4/D1, so a real SMTP connection to
`smtp.test.com` was attempted. Fixed by the `EmailChannel` `createTransport`
injection (see D1); this test now passes a fake factory into
`new EmailChannel(...)` and drops the module mock.

**Was:** pre-existing; the test attempts a real SMTP connection to
`smtp.test.com`.

**Reproduction:**

```bash
pnpm vitest run tests/core/notification-system.test.ts -t "should register and use email channel"
```

**Failure:** `expected false to be true` — the `success` field of the
notification result is `false` because nodemailer logs
`Error: getaddrinfo ENOTFOUND smtp.test.com`.

**Root cause:** the test uses a real `EmailChannel` against a non-resolvable
hostname. Whatever passed at Phase 2c either had different DNS behavior or
relied on a local hosts override that no longer applies.

**Fix outline:** mock `nodemailer.createTransport` (via `vi.mock`), provide a
fake transporter, assert the notification service's contract on its own terms.

**Deferred to:** vitest-mock-strategy session.

### W7 — `bcrypt` undeclared at repo root; root `tests/` fail to collect

**Status:** RESOLVED 2026-06-17 (test-suite-repair session). Surfaced by a clean
`pnpm install` on the dev VM: `tests/core/auth-service.test.ts` and
`tests/core/user-management.test.ts` both `import bcrypt from 'bcrypt'`, but
root `package.json` did not declare `bcrypt`, so the files failed to collect
(`Cannot find package 'bcrypt'`) whenever bcrypt was not coincidentally hoisted
to the root `node_modules`. This is latent, not VM-specific — any fresh install
(incl. CI) that doesn't hoist bcrypt to root would hit it.

**Fix:** added `bcrypt@6.0.0` + `@types/bcrypt@5.0.2` to root `devDependencies`,
matching the existing pattern (`simple-git`, `gray-matter`, `@types/nodemailer`
are already root devDeps for the same reason — root `tests/` import them
directly). Both files now collect and pass.

### W8 — `tests/api/records.test.ts` times out on slow machines (default 5s)

**Status:** RESOLVED 2026-06-17 (test-suite-repair session). The heaviest API
suite (64 cases, each record write is a real Git commit) exceeded Vitest's 5s
default on a slower VM/CI — ~9 cases failed with `Test timed out in 5000ms`
while passing 62/62 in isolation at a 30s timeout. Not a logic bug.

**Fix:** added `vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 })` at the
top of the file only (still bounded, so a genuine hang surfaces). Other API
suites stay on the 5s default.

---

### W9 — `tests/core/config-discovery.test.ts` fails on macOS (2/12 failing)

**Status:** OPEN (found 2026-12-28 at `ceb4d191`). macOS only; test issue, not a
product bug.

**Reproduce (on macOS):**

```bash
pnpm exec vitest run tests/core/config-discovery.test.ts
```

**Failing cases:** the two `.system-data anchoring (dataDir issue)` tests:
`anchors systemDataDir to .civicrc even when dataDir is nested elsewhere` and
`CIVIC_DATA_DIR sets only the data dir — the DB resolves canonically`.

**Root cause:** on macOS `/var` is a symlink to `/private/var`. The code returns
the resolved path, while the test expects the unresolved temp path.

**Fix outline:** compare against `fs.realpathSync(...)` of the temp directory.

### W10 — UI run sometimes exits 1 with every test passed (`document is not defined`)

**Status:** RESOLVED 2026-12-29 (found by the Mac test session on 2026-12-28,
see `docs/handoff/2026-12-28-ui-test-findings.md`, "Intermittent failure of the
UI test run"). One product bug and two order-dependent tests.

**Reproduce:**

```bash
npx vitest run --config vitest.config.ui.mjs --maxWorkers=3 --sequence.shuffle
```

**1. A scroll timer outliving the page (product).** `scrollToTop` in
`pages/records/index.vue` and `pages/records/[type]/index.vue` scrolls 100 ms
after a change of page or page size, and nothing cancelled it on unmount. When
`tests/ui/pages/records-search-typing.test.ts` ended within those 100 ms of a
`pageChange`, the timer fired after the environment was torn down: Vitest
reported an unhandled `ReferenceError: document is not defined` and exited 1. It
did not reproduce on the Linux VM in 8 runs of the file and 11 full runs; it
depends on how fast the rest of the file runs. In the app the same timer
scrolled a reader who had already left the page. **Fix:** the pending scroll is
kept in `scrollTimer`, replaced by the next one, and cleared in `onUnmounted`.
The test `scrolls nothing once the reader has left the page` (both pages) fails
without the fix, deterministically.

**2. The 200 ms search dedupe across tests (test).** The records store refuses a
search it ran in the last 200 ms (`searchFetchCache`, module-level, so it
survives between tests). Two pairs of tests in `records-search-typing.test.ts`
searched for the same word (`culvert`; `harbour`/`library`). In file order they
passed; shuffled, the second of a pair could run within 200 ms of the first and
its search was never sent (`expected [] to deeply equal ['culvert']`, seed
`1798518914414`). **Fix:** each test searches for a word of its own again.

**3. A stub left behind (test).** In `tests/ui/middleware-guards.test.ts` the
last test stubs `useNuxtApp` to throw and never put the translator back.
Shuffled before the French-message test, that one got the English fallback (seed
`1798518783425`). **Fix:** `beforeEach` restores the translator.

**After the fix:** 8 shuffled + 3 in-order full UI runs with `--maxWorkers=3`,
all green (751 passed, 1 todo). Logs kept outside the repo.

## Pre-existing test failures (root vitest, UI env)

### W6 — `tests/ui/editor/PreviewPanel.test.ts` (4/5 failing)

**Status:** RESOLVED (no longer reproduces) — confirmed 2026-06-17
(test-suite-repair session). The full UI suite (`pnpm run test:ui:run`) is green
at 25 files / 186 tests, this file included. The drift noted in D3 (these files
were already passing while D3 was the active failure) plus the Phase-3
`vue-i18n`/`yjs` alias work (D3) reconciled the UI-vitest picture. No code
change needed in this session.

**Was:** pre-existing.

**Reproduction:**

```bash
pnpm run test:ui:run -- tests/ui/editor/PreviewPanel.test.ts
```

**Failing cases:** every test that mounts `PreviewPanel.vue` fails with
`useMarkdown is not defined`.

**Root cause:** `useMarkdown` is a composable used by `PreviewPanel.vue`. In
Nuxt's runtime it's an auto-import; in vitest's happy-dom env
(`vitest.config.ui.mjs`), the auto-import is not set up. `tests/ui/setup.ts`
does not stub or mock `useMarkdown`. Other composables ARE stubbed there (look
at `tests/ui/setup.ts` for the pattern).

**Fix outline:** in `tests/ui/setup.ts`, add a global stub for `useMarkdown`
that returns a minimal compatible API surface (e.g.,
`{ renderMarkdown: (s) => s }`). One-line fix.

**Deferred to:** UI test-infra triage session (the same session that addresses
D2 below).

---

## Pre-existing UI test infrastructure issues (Nuxt UI v4 stub bypass + test bugs)

### D2 — UI component test failures (13 tests across 4 files)

**Status:** RESOLVED (no longer reproduces) — confirmed 2026-06-17
(test-suite-repair session). All four files (StatusTransitionControls,
RecordSearch, RecordList, UserForm) are among the 186 passing UI tests now. As
the D3 drift note predicted, the UI-vitest failures reconciled once the
`vue-i18n`/`yjs` aliases landed (Phase 3) and the suite was re-baselined. No
code change needed in this session.

**Was:** pre-existing; reproduced at each test's introduction commit. Not a
recent regression.

**Affected files:**

- `tests/ui/components/StatusTransitionControls.test.ts` — 6/6 fail
- `tests/ui/components/RecordSearch.test.ts` — 5/5 fail
- `tests/ui/components/RecordList.test.ts` — 1/6 fail
- `tests/ui/components/UserForm.test.ts` — 1/8 fail

**Reproduction:**

```bash
pnpm run test:ui:run -- tests/ui/components/StatusTransitionControls.test.ts tests/ui/components/RecordSearch.test.ts tests/ui/components/RecordList.test.ts tests/ui/components/UserForm.test.ts
```

**Root causes (per cluster):**

- **StatusTransitionControls + RecordSearch (11/13):** the test's
  `global.stubs.UTimeline` / `global.stubs.UInput` no longer override the actual
  Nuxt UI component. With Nuxt UI v4, global components are registered via a
  plugin that isn't booted in happy-dom; the stub is silently bypassed. The real
  component renders, and either gives a
  `Cannot destructure property 'item' of 'undefined'` (when a scoped slot
  invokes the default slot fn with no scope) or fails the
  `find('input[type="search"]')` lookup because the v4 component doesn't render
  the same selector.

- **RecordList (1/13):** the test sets `mountOptions.global.stubs.UButton` to a
  real template — but the test passes `...mountOptions.global` to a deeper
  mount, which keeps `config.global.stubs.UButton: true` from
  `tests/ui/setup.ts:51` at higher priority. The per-mount override is silently
  shadowed.

- **UserForm (1/13):** the test sets `vm.form.email = 'not-an-email'` then
  asserts both `vm.formErrors.email` (passes) AND `wrapper.text()` contains
  "valid email" (fails). The rendered text is a stale render — needs
  `await wrapper.vm.$nextTick()` between `flushPromises()` and the text
  assertion.

**Why deferred:** the fix is straightforward per cluster (use
`mount({ global: { components: ... } })` to override at the mount level; add the
missing nextTick), but the underlying Nuxt-UI-v4-stub-strategy decision is
intertwined with the `ui-002` v3→v4 migration. Doing it piecemeal without that
decision risks rework.

**Deferred to:** UI test-infra triage session, adjacent to `ui-002`.

### D1 — EmailChannel canonical test `vi.mock` not intercepting (5 tests)

**Status:** RESOLVED 2026-06-17 (test-suite-repair session). The fix-outline's
hypothesis was confirmed and its option 3 (constructor injection) applied:
`EmailChannel` now takes an optional
`createTransport: CreateTransport = nodemailer.createTransport` second
constructor arg. The `vi.mock('nodemailer')` was missing because the source
resolves `nodemailer` from `core/`'s node_modules while the root `tests/` file
resolves it from the root — different module instances. Both
`email-channel.test.ts` (8/8) and `notification-system.test.ts` (W5) now inject
a fake factory and drop the module mock. All four production callers
(`email-channel-setup.ts`, `modules/api/routes/notifications.ts` ×2,
`cli/notify.ts`) pass only `options`, so the optional second arg is
backward-compatible.

**Was:** pre-existing; never worked since the test was added in Phase 2c
(`7b783af` 2026-05-18).

**Reproduction:**

```bash
pnpm vitest run tests/core/notifications/email-channel.test.ts
```

**Failing cases (5/8):**

- `uses SMTP transport when options.smtp is provided`
- `uses SendGrid transport when options.sendgrid is provided`
- `sends with default from when message.from is omitted`
- `passes tls option through to nodemailer.createTransport when provided`
- `joins array of recipients into comma-separated string`

For the create-transport-check cases (3 of 5), the spy reports
`Number of calls: 0` — the mocked `createTransport` was never called, so the
real nodemailer was used. For the send-mail-check cases (2 of 5), the real
nodemailer attempts DNS lookup against `smtp.example.com` and fails with
`getaddrinfo ENOTFOUND`.

**Why the mock isn't being applied:** the test uses `vi.hoisted` +
`vi.mock('nodemailer', factory)` — the supported pattern for sharing refs
between hoisted mock factories and assertions. The pattern is structurally
correct. But the assertion failures prove the mock isn't intercepting
nodemailer's import inside `core/src/notifications/channels/email-channel.ts`.
Possibilities (un-verified):

- Vitest 3.2.4 + nodemailer's specific module shape (CJS interop) interaction.
- The test imports EmailChannel via a relative path to a `.ts` source while the
  workspace alias maps `@civicpress/core` to `core/dist`. The mock might be
  path-sensitive in some edge case.
- A Vitest bug specific to `vi.hoisted` + factories with closures (unverified).

The EmailChannel **source code** is correct:
`core/src/notifications/channels/email-channel.ts:69` explicitly forwards `tls`.
The test failure is about the test setup, not the implementation.

**Phase 2d closure inaccuracy:** the closure report claimed all tests green.
This test was already broken at that time. The closure verification did not run
this test or interpreted its result incorrectly.

**Fix outline (for the future session):**

1. Try replacing `vi.hoisted` + closure-based factory with `vi.fn()` directly
   inside `vi.mock`'s factory.
2. If that fails, import EmailChannel via the `@civicpress/core` workspace alias
   instead of the relative `.ts` path.
3. As a last resort, refactor `EmailChannel` to take a `createTransport` dep via
   constructor injection — eliminates the need to mock the module at all.

**Deferred to:** vitest-mock-strategy session (combined with W4 + W5).

### D3 — UI vitest: `vue-i18n` unresolvable from `useTypedI18n.ts` (2 files fail to transform)

**Status:** RESOLVED in Phase 3 (`vue-i18n` / `y-websocket` / `yjs` vitest
aliases added to `vitest.config.ui.mjs`; see `phase-3-closure-report.md` "UI 122
→ 186 passing"). Re-confirmed green 2026-06-17 (test-suite-repair session):
`RecordForm.test.ts` and `EditorHeader.test.ts` both pass within the 186-test UI
suite.

**Was:** pre-existing at dev `645bf8e`; first observed 2026-06-06 in a fresh
worktree, then confirmed identical in the main checkout. Environmental drift —
see `2026-06-04-dev-state-baseline-audit.md` §9.2.

**Reproduction:**

```bash
pnpm run test:ui:run
```

**Result:** `2 files failed | 18 passed (20); 122 tests passed, 0 failed`. The
two failing files:

- `tests/ui/components/RecordForm.test.ts`
- `tests/ui/editor/EditorHeader.test.ts`

Both fail at transform time:
`Failed to resolve import "vue-i18n" from "modules/ui/app/composables/useTypedI18n.ts"`
(vite `import-analysis`).

**Root cause (partial):** `useTypedI18n.ts` does
`import { useI18n } from 'vue-i18n'`. `vue-i18n` is only a transitive dep of
`@nuxtjs/i18n@10.2.1` (not a direct dep of `modules/ui`), so under strict
hoisting it is not present at any resolvable `node_modules/vue-i18n`. Nuxt
aliases `vue-i18n` at runtime, but the UI vitest config (`vitest.config.ui.mjs`,
happy-dom) does not — so the raw import fails. Why this surfaced now but not in
the 2026-06-04 run at the same SHA is not pinned (node_modules / `.nuxt`
resolution drift).

**Drift note:** the W6 + D2 failures above (PreviewPanel /
StatusTransitionControls / RecordSearch / RecordList / UserForm) do NOT
currently reproduce — those files are among the 18 that pass now. The whole
UI-vitest picture needs reconciliation in the deferred session below.

**Fix outline (for the future session):** add a `vue-i18n` alias (or a
`useTypedI18n` stub) in `vitest.config.ui.mjs` / `tests/ui/setup.ts`, mirroring
the `useMarkdown` stub pattern (W6); then re-baseline the whole UI suite and
reconcile W6/D2.

**Deferred to:** UI test-infra triage session (same session as W6, D2).

---

## Already-deferred elsewhere

### Date-bomb — `tests/core/database-integration.test.ts > Session Management`

**Status:** RESOLVED 2026-06-17 (test-suite-repair session, branch
`test/suite-repair`). The `should cleanup expired sessions` case created a
"valid" session dated `new Date('2025-12-31')` — past as of today — so
`cleanupExpiredSessions()` deleted it and `expect(validSession).toBeDefined()`
failed. Replaced the three hardcoded `2025-12-31` dates with
`new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)` and the `2020-01-01`
"expired" date with `new Date(Date.now() - 24 * 60 * 60 * 1000)`, so the test is
now time-independent.

**Was:** pre-existing; documented in master plan §9.1 since the original signoff
(2026-05-17). Hardcoded `new Date('2025-12-31')`; today is past.

---

## Resolved issues (kept for audit-trail)

### B1 — repo did not build from a clean checkout: `express-augment.d.ts` gitignored

**Status:** RESOLVED 2026-06-06 (the commit adding this entry).

**Symptom:** in a fresh `git worktree` off dev `645bf8e`, `pnpm -r build` failed
with 16 `TS2339 Property 'user'/'requestId' does not exist on type 'Request'`
errors in `modules/api/src/utils/api-logger.ts`.

**Root cause:** `modules/api/src/types/express-augment.d.ts` (the hand-written
`Express.Request` global augmentation authored in `fe31a0b`) was matched by
`.gitignore:28 *.d.ts` and never committed. It existed only in working trees
where it was authored (e.g., the main checkout), so the main checkout built
clean while the committed tree did not. The 2026-06-04 audit ran in the main
checkout and so recorded "build clean" (that audit's §9.1 corrects this).

**Fix:** added a `.gitignore` negation
`!modules/api/src/types/express-augment.d.ts` (preserving the `*.d.ts` rule's
intent for generated declarations in dist/) and committed the file.

**Why it matters:** a clean clone / CI / a fresh contributor would have hit this
immediately. Same class as F1 (missing `simple-git` devDep).

---

## How to add a new entry

When a test starts failing OR a test runner is found broken that fits the
"deferred" disposition:

1. Pick the next ID (W7, D3, ...).
2. Write a section with: status, reproduction (the exact command), failing
   cases, root cause, fix outline, deferred-to session name.
3. Link the SHA where the failure was introduced (if known) or where it was
   first noticed (if pre-existing).
4. If the entry is later resolved, replace the body with "Resolved in `<sha>`"
   and keep the heading for audit-trail.

Do NOT delete entries. Resolution leaves a marker.
