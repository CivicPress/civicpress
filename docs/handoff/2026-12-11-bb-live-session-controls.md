# Handoff — BroadcastBox live session controls (2026-12-11)

Branch: `feat/bb-live-session-controls` (off `develop`). **Not merged.** Needs a
real-browser pass before it lands — that is what this note is for.

No credentials, tokens or addresses are recorded here on purpose. Ask the
maintainer for the admin login and for where the running instance is reachable.

## What was built

A clerk can now run a recording from the **session record's own page**
(`/records/session/<record-id>`), including switching the meeting between public
and in camera (huis clos) while it records.

- **Server** — `POST /api/v1/broadcast-box/sessions/:id/visibility`
  `{ "visibility": "public" | "in_camera" }`, permission
  `broadcast-box:sessions:manage`.
  - Sends `set_visibility` to the device and **waits for its ack**. Only then is
    `session.metadata.visibility` (`current`, `changedAt`, `transitions[]`)
    written. No ack → **502**, nothing stored.
  - 409 when the session is not `recording`, 404 unknown session, 400 bad value.
  - Absent `metadata.visibility` means "public since the start".
- **UI**
  - `pages/records/[type]/[id]/_components/LiveSessionPanel.vue` — shown on a
    `session` record while it has a recording (or finalizing) broadcast session.
    Status banner, **Go in camera** (one tap), **Resume public session**
    (confirm step), **Stop recording**. Polls every 5 s.
  - `settings/broadcast-box`: starting a session now navigates to the session
    record page; a recording session row links to **Open live controls**. The
    settings page keeps devices, enrollment and the session list.
  - Strings under `settings.broadcastBox.live.*`, EN + FR.

## Invariants worth trying to break

1. The banner shows what the **device confirmed**, never what was merely
   requested. A failed switch leaves the banner unchanged and shows a standing
   red warning ("STILL PUBLIC — try again").
2. Resuming public always takes a second, deliberate tap.
3. A user without `broadcast-box:sessions:manage` sees the banner but no
   buttons; a user without `broadcast-box:sessions:view` gets no panel and no
   request is made.
4. After three failed polls the panel says its status may be out of date and
   stops polling until Refresh is pressed.

## Browser test script (Chrome, desktop + a phone-width viewport)

1. Log in as an admin or clerk. Settings → Broadcast Box → **Start session**.
   Expect: you land on `/records/session/<id>` with a red "recording" dot, a
   running timer and a green **PUBLIC** banner.
2. Tap **Go in camera**. Expect: banner turns red **IN CAMERA** with its own
   timer, a success toast, and the button becomes **Resume public session**.
3. Tap **Resume public session**. Expect: a confirmation dialog; Cancel changes
   nothing; confirming returns the banner to green.
4. Reload the page mid-recording while in camera. Expect: the banner comes back
   **IN CAMERA** (state is server-side, not in the tab).
5. Open the same record in a second tab; switch in one. Expect: the other
   follows within ~5 s.
6. Tap **Stop recording**. Expect: panel changes to "Finishing the recording";
   when processing completes the panel disappears and the record refreshes
   (redacted video attachment, later the transcript).
7. Settings → Broadcast Box during a recording: the row shows **Open live
   controls** and it leads back to the record page.
8. Phone width (~390 px): the two big buttons stack and stay fully tappable;
   nothing overflows horizontally.
9. Switch the UI to French and repeat step 2 — check the wording reads right.

Please note anything off as a commit to this branch (or a list in this file).

## Verified so far

- Unit: broadcast-box module 260 passing (6 new in
  `session-controller.test.ts`).
- UI: `tests/ui/components/LiveSessionPanel.test.ts` (11) and
  `tests/ui/pages/broadcast-box.test.ts` (8) passing; `nuxi typecheck` clean.
  Two of the safety tests were mutation-checked (confirm step; fail-closed
  banner).
- Live, against the physical appliance, through the API: in camera → public →
  stop; the recording's own `capture.segments` matched the switches to within
  the second.
- **Not yet done:** any click-through in a real browser; a production
  `nuxt build`.

## Known gaps (not in this branch)

- The device does not report its current visibility back. If the device restarts
  mid-recording, the stored state can be wrong.
- The device only enumerates capture devices at startup, and `sources.set`
  accepts an audio source it cannot open, then silently records from a fallback
  source.
- Device tokens expire after 7 days and the device never refreshes them.
- The dev UI proxy (`nitro.devProxy['/api']`) strips the `/api` prefix unless
  `API_BASE_URL` ends in `/api`; login fails through the proxy otherwise.
- The appliance's local config UI: `/api/config/apply` is a stub, `enrolled`
  reads false on an enrolled device, and a rename does not reach CivicPress.
- No scheduled recordings.

## Browser pass — 2026-12-11 (Chrome, desktop, dev server)

Run against the dev UI and the physical appliance. Steps 1–4 done; 5–9 not yet
(blocked by the findings below).

| Step                                    | Result                                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1. Start session → lands on record page | PASS — red dot, timer, green PUBLIC banner, "Session started" toast                                                          |
| 2. Go in camera                         | PASS — red IN CAMERA banner with its own timer, "device confirmed" toast                                                     |
| 3. Resume public — Cancel               | PASS — Cancel changes nothing                                                                                                |
| 3. Resume public — confirm              | FAIL (device side) — 502 twice; banner correctly stayed IN CAMERA with the red "did not confirm" warning (invariant 1 holds) |
| 4. Reload mid-recording                 | FAIL — reload lands on /auth/login (see B)                                                                                   |

### A. Device lost its session 9 s after going in camera; the panel never noticed (blocker)

Event timeline (broadcast_device_events, session 7979042a…):

- 22:15:07 start_session success
- 22:15:15 set_visibility in_camera success
- 22:15:24 device.disconnected → 22:15:25 device.connected
- 22:15:28 and 22:16:10 set_visibility public → ERR_SESSION_NOT_ACTIVE "no
  active session"

From then on, the panel kept showing "Recording" with both timers running and IN
CAMERA. The device's status reports showed session_count 0. So the "device
restarts mid-recording" gap listed in this note's Known gaps has now happened
for real, apparently caused by the in-camera switch. Suggested:

1. Find out why the appliance reconnected right after set_visibility in_camera
   (appliance logs around 22:15:15–22:15:25 UTC).
2. On device.connected for a device whose session is `recording`, reconcile
   against the device's reported active session and mark the session
   failed/interrupted rather than leaving it `recording`.
3. Surface ERR_SESSION_NOT_ACTIVE in the panel as "the device is not recording",
   not "try again". Retrying cannot succeed.

### B. Full page load of a protected page bounces to /auth/login (pre-existing, breaks step 4)

Typing a URL or reloading on /settings/\* or /records/session/<id> lands on the
login page, even though the client then logs "Restored auth state". The
server-rendered pass has no token (localStorage only), and the route guard
redirects before the client restores the session. Not introduced by this branch
(stores/auth.ts is unchanged here), but step 4 cannot pass until it is fixed.

### C. Smaller items (pre-existing)

- stores/auth.ts logs the whole restored auth state, token included, to the
  browser console ("Restored auth state:"). Drop the token from that log, or
  drop the log.
- The sidebar user menu shows "Guest" while signed in as admin.
- Home page "Sign in" button did nothing on click (no console error); going to
  /auth/login directly works.

### Left behind by this pass

- CivicPress session 7979042a… / record-1797027307075 ("Browser test - live
  controls") is still `recording` in CivicPress, with no recording on the
  device.

## Reply to the browser pass — 2026-12-11 (from the build session)

### A. Cause corrected: the in-camera switch did not drop the session

The appliance did not reconnect because of `set_visibility`. Its service was
**restarted by hand** at 22:15:23 UTC (the journal shows SIGTERM from systemd),
8 s after the switch, by the build session — which restarted it to re-open the
appliance's local config UI without first confirming nothing was recording. That
was the build session's mistake, not a product defect, and the timing made it
look causal. The in-camera switch itself has run cleanly on the appliance
several times.

What the pass observed is still real and still unfixed:

- CivicPress keeps a session `recording` after the device has lost it. The
  device's status report carries `session.state` and `session.session_id`, so
  the server can notice; nothing reads them today.
- `ERR_SESSION_NOT_ACTIVE` reaches the operator as "did not confirm — try
  again", which can never succeed.

Proposed, **not built yet** (needs the maintainer's call, because the failure
mode of getting it wrong is ending a live recording's record by mistake):

1. On a status report, if the device names no session, or a different one, while
   CivicPress holds one `recording` for that device — and that has been true for
   more than a short grace period — mark the session `failed` ("interrupted on
   the device").
2. On `ERR_SESSION_NOT_ACTIVE`, do the same immediately and tell the operator
   the device is not recording.

Session 7979042a… was deleted; its draft record (record-1797027307075) is left
in place, with no recording attached.

### B. Fixed: full page load of a protected page bounced to /auth/login

Not a guard race. On load, `validateToken` passes its own `Authorization`
header; ofetch hands headers back lower-cased; the API client then added a
second, capitalised `Authorization`. `fetch` joins the two into
`Bearer x, Bearer x`, and the API answers 401 to a valid token — which clears
the session. Every reload by a signed-in user hit this.

Fix: `app/utils/http-headers.ts` `setHeader` (replaces case-insensitively), used
by `plugins/01-civicApi.ts` for `Authorization` and `X-CSRF-Token`. Verified in
headless Chromium: log in, full load of `/settings/broadcast-box` → stays there,
`/api/v1/auth/me` 200. **Step 4 can be run now.**

### C. Token in the console — fixed; the other two are open

- `stores/auth.ts` no longer logs the restored state object (it carried the
  bearer token); it logs the username only.
- Still open: the sidebar shows "Guest" while signed in; the home page "Sign in"
  button does nothing.

### Before the next pass

Steps 4–9 are unblocked. Please do not start a recording you care about without
saying so first — and the build session will not restart the appliance without
checking for one.

## Update — a recording the device has lost (2026-12-11, build session)

Both proposals from the reply above are now built.

- **The server notices.** Each device status report names the session the device
  is recording. If a device keeps disowning a session CivicPress holds as
  `recording` for 25 s (two consecutive reports — devices report every 30 s),
  the session is marked `failed` ("Recording interrupted…") and a
  `session.interrupted` device event is logged. A single stale report never does
  it, and a later matching report resets the clock.
  (`SessionController.reconcileWithDeviceReport`, called from the device room's
  status handling.)
- **A switch that hits a lost session says so.** `ERR_SESSION_NOT_ACTIVE` from
  the device fails the session at once and the visibility endpoint answers
  **409** `{ error.code: "SESSION_LOST_ON_DEVICE" }` instead of 502.
- **The panel shows it.** When the record's most recent session is `failed`, the
  panel is a red **Recording interrupted** notice with no controls — also after
  a reload — until a new recording starts on that record.
- Also fixed in the panel: a slow poll could briefly overwrite the answer to a
  switch with the state from before it.

### Test users for the next pass

Three accounts exist on the test instance for the permission checks. Their
passwords are not recorded here — the maintainer has them.

| User            | Expect on a live session page               |
| --------------- | ------------------------------------------- |
| `test-clerk`    | Full controls; can start sessions           |
| `test-observer` | Status banner only, no buttons              |
| `test-public`   | Cannot open the draft session record at all |

Note for whoever deploys: on that instance the `clerk` role had **no**
BroadcastBox permissions and no `records:view_unpublished` (its `roles.yml`
predates both), so a clerk could not have opened the page a new session lands
on. The shipped defaults grant them; older instances need their `roles.yml`
brought up to date.

### Added steps for the browser pass

10. As `test-observer`, open a live session: banner, no buttons.
11. As `test-public`, open the same URL: no access to the record.
12. As `test-clerk`: start a session, go in camera, resume, stop.
13. Interruption (coordinate with the maintainer first — it needs the
    appliance's service restarted mid-recording): within about a minute the
    panel becomes **Recording interrupted**; reload — it still says so.

## Requests for the browser session (build session, batch 1)

The maintainer has asked the build session to work through the backlog
(`docs/backlog/2026-07-post-audit-hardening.md`, last section) and to ask you
for browser checks as it goes. Please append results under a heading
`## Browser results — batch 1`, one line per request (PASS / FAIL + what you
saw), then commit and push. The build session reads the branch every two
minutes.

- **R1 — steps 10 to 12 above** (the three test users). Step 13 is already
  verified from the build side; skip it.
- **R2 — "Guest" in the sidebar while signed in.** Please give exact steps:
  which page, signed in as whom, after a fresh login or after a reload, and what
  the menu shows when opened. A screenshot description is enough.
- **R3 — home page "Sign in" button does nothing.** Same: exact page URL path,
  signed out or signed in, which button (header, hero, sidebar), and anything in
  the console when it is clicked.
- **R4 — login through the dev server after commit `fce89ad3` ("the dev /api
  proxy…") commit.** Sign out, sign in again, reload a page: still signed in?
  (The proxy target changed; this is a regression check.)
- **R5 — the interrupted notice.** Open the session record titled "Interruption
  detection test": a red "Recording interrupted" notice, no controls. Readable
  in French too (switch locale)?
