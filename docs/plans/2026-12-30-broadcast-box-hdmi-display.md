# Broadcast Box: HDMI room screen

Status: plan; trial (WP0) passed on a real box 2026-12-31, feature not built.
Written 2026-12-30. Repos: `civicpress` (platform) and
`civicpress-broadcast-box` (firmware). Code references were read on
`origin/develop` of both repos (platform `bc16a29e`, firmware `f1dc47c`), plus
the unlanded P2 branches.

## 1. Goal

The box's HDMI port drives a TV or projector in the meeting room. It shows a
branded waiting screen between meetings, and the live picture with clear REC and
LIVE signs during them. Everything is managed in the CivicPress install the box
is registered to.

### Agreed behaviour

| State                 | Screen                                                                              |
| --------------------- | ----------------------------------------------------------------------------------- |
| Waiting               | Background image, clock, Ready / Offline, next meeting (release 2)                  |
| Starting              | Waiting screen with "Starting…". No REC until media is really written               |
| Recording             | Live picture, REC, meeting title, elapsed time                                      |
| Broadcasting          | Live picture, LIVE (with REC only if also recording)                                |
| Closed session        | Live picture stays, plus a "Closed session" label; no LIVE, the broadcast has ended |
| Camera lost           | "No camera signal"                                                                  |
| Recording interrupted | "Recording interrupted", REC removed until it resumes                               |
| Meeting over          | "Meeting ended, thank you" for 60 s, then waiting                                   |

- Audience: people in the room. No technical details, and no sound.
- Picture: the recorded picture, including picture-in-picture and watermark.
- Delay behind the room: target 0.5 s or less.
- Language: the town's CivicPress language, one at a time.
- Image: town default, replaceable per box.
- The screen is only ever in the meeting room, so the picture stays on in closed
  sessions. The settings page says so next to the on/off switch.

### Not in this project

- Community plugins (only the internal widget interface is prepared).
- Cards in the recording or broadcast (section 9).
- Sound, touch or remote control, several screens per box.
- Starting recordings automatically from the schedule.

## 2. Rules the design must keep

1. **The screen can never harm a recording.** A crash, a stall or an unplugged
   TV must not slow, stop or restart capture.
2. **REC never lies.** It comes from evidence that media is being written.
3. **It works offline.** Settings, image and schedule are cached on the box.
4. **CivicPress is the only place to configure it.**
5. **Only public information appears while waiting.** Draft or non-public
   meetings never reach the box's schedule.

## 3. Architecture

```
CivicPress                              Box
----------                              ------------------------------------------
Settings page ── display.apply ───────> broadcast-box.service (existing)
Image store  <── image download ──────    ├─ DisplayService: settings, cache, state
Meetings     ── schedule.push ────────>   ├─ local page + state feed (127.0.0.1)
Device card  <── status.display ──────    └─ ffmpeg ── picture copy (lossy) ──┐
                                        broadcast-box-display.service (new)   │
                                          └─ full-screen browser <────────────┘──> HDMI
```

### 3.1 Separate screen service

`broadcast-box-display.service` runs a full-screen browser under a minimal kiosk
compositor (candidate: `cage` with Chromium). It has its own systemd unit with
lower CPU priority and a memory limit, and its restart never touches
`broadcast-box.service`. It opens a page served by the box on `127.0.0.1` only.
That page is read-only and is not the box's setup page.

Fallback, if the trial shows the browser is too heavy: `mpv` for the picture
with simple drawn overlays. The settings, protocol and state work stays the
same; the widget interface would become image and text layouts only.

### 3.2 Getting the live picture

The camera can only be opened by one process, so the running ffmpeg must supply
an extra output. The existing preview cannot be reused: it defaults to 640×360,
`WebRTCService` holds a single viewer connection, and in the single-camera path
it maps the raw camera (`0:v`) before the watermark.

Proposed: one extra hardware-encoded H.264 output to a **localhost UDP** port,
taken after picture-in-picture and watermark. UDP drops data when nobody reads,
so a dead screen cannot block ffmpeg. A pipe would block it, which would break
rule 1. Low-latency settings: no B-frames, a keyframe every second.

A small relay in the box hands the stream to the page over a local WebSocket,
and the page decodes it. The trial compares this with a second local WebRTC
viewer.

First results on the dev VM: MJPEG over the same localhost UDP reached the page
in 40 ms (median) at 30 fps, and killing or freezing the receiver cost the
recording no frames. MJPEG is now the first candidate: any browser can decode
it, and a lost frame does not affect the next. It uses more local bandwidth, so
the box trial compares both on the GPU.

- The output is added in all capture paths in `command_builder.py`: single
  camera, picture-in-picture compositor and stream-only.
- Adding or removing it would restart ffmpeg, so it is fixed when capture
  starts. Turning the screen on mid-recording shows the signs over the
  background image until the next recording, and CivicPress says so.
- If the extra encoder cannot start, the recording must start without it.

### 3.3 What the screen believes

A new `DisplayStateResolver` turns box events into one of the states in
section 1.

- **REC** follows `RecordingSupervisor`, which waits for the first media
  fragment and notices parts that stop growing. `CaptureStateMachine.state` must
  not be used, because it reports `RECORDING` for stream-only too.
- **LIVE** follows the RTMP service's real state, not the command.
- **Interrupted / no camera** follows `capture.alert` (`process_exited`,
  `device_lost`, `start_failed`, `recovered`).
- **Closed session** follows `session.visibility_changed`, and after a restart
  the visibility P2 restores.
- **Elapsed time** counts from the session start and continues across a P2
  resume.
- If the page loses the state feed for more than 3 s, it removes REC and LIVE
  and shows a neutral screen. Stale signs are worse than none.

### 3.4 Widgets

Each widget is one folder with a manifest (name, version, settings schema,
allowed zones) and a component that receives read-only state. Built in:
`background`, `clock`, `status`, `next-meeting`, `rec`, `live`, `title`,
`elapsed`, `closed-session`. REC, LIVE, closed session and error messages are
system widgets: they can be positioned but not switched off, so the room is
always told.

Widgets get no network, file or command access. That boundary is what would
later make community widgets reviewable.

## 4. CivicPress side

### 4.1 Settings

| Setting                           | Town default | Per box             |
| --------------------------------- | ------------ | ------------------- |
| Screen on/off                     | no           | yes, off by default |
| Background image                  | yes          | replace or inherit  |
| Image fit (fill / fit)            | yes          | replace or inherit  |
| Clock, status, next meeting       | yes          | replace or inherit  |
| Meeting title, elapsed time       | yes          | replace or inherit  |
| "Meeting ended" text and duration | yes          | replace or inherit  |

CivicPress merges both levels and sends the box only the result, with a revision
number.

### 4.2 Storage and API

- A new migration (next free number; P2 already uses `009`) adds
  `broadcast_display_settings`: scope (organization or device), settings, image
  id, revision, who changed it and when. Not in `broadcast_devices.config`,
  which has other writers.
- `GET/PUT /broadcast-box/display-defaults`
- `GET/PUT /broadcast-box/devices/:id/display`
- `POST/DELETE …/image` for both levels
- `GET /broadcast-box/device/display-image/:sha256`, for the box, behind
  `deviceAuthMiddleware`, limited to that box's current image

Images: PNG, JPEG or WebP, 10 MB at most, checked by content and re-encoded to
at most 3840×2160 with metadata removed. SVG is refused because it can carry
scripts.

### 4.3 Permissions

- Change a box's screen: `broadcast-box:devices:manage`.
- Change the town default: `config:manage`.
- See the screen's state: `broadcast-box:devices:view`.

In the default roles, clerks have `devices:view` but **not** `devices:manage`,
so only administrators could change the screen. See decision 1.

### 4.4 Interface

On `settings/broadcast-box`: a "Room screen" button per box opens a dialog
beside the existing sources dialog, with on/off, image, widgets and a small
mock-up. A "Default room screen" card holds the town default. The device card
shows: no TV, waiting, live, error, or "settings not applied yet". English and
French.

## 5. Messages between CivicPress and the box

All additive. The box advertises capability `display: 1`; CivicPress hides the
feature for boxes without it.

- **`display.apply`** (command): revision, settings, language, image
  `{sha256, size}` or none. The box downloads the image over HTTPS, checks the
  hash, then swaps atomically. On failure it keeps the previous image and
  reports it. Images do not travel inside the WebSocket message as the watermark
  does.
- **`status.display`** (in each status report): connected, resolution, state,
  applied revision, image hash, last error.
- **Reconnect:** if the reported revision is older, CivicPress resends. Changes
  made while the box is offline therefore arrive later.
- **`start_session`** gains `title`. Today the payload has only ids, quality and
  picture-in-picture, so the box does not know the meeting's name. The P2 resume
  command must carry it too.
- **`schedule.push`** (release 2): already defined in the protocol schema with
  `scheduleItem`, but no code sends or handles it. Titles fit, because
  `scheduleItem` allows extra properties; define `title` explicitly.

Any protocol schema change must be copied to the firmware's vendored schema in
the same step.

## 6. Work packages

### WP0: Trial on the box (decides 3.1 and 3.2)

Check the HDMI output and connected modes; run browser + compositor; add the
extra output by hand; measure during a real 1080p30 recording, with and without
picture-in-picture and RTMP.

Set-up (in place since 2026-12-30): the box's HDMI output is cabled into its own
capture dongle, so the screen can be captured and checked remotely while the
Razer records. The dongle adds its own delay, which must be measured and
subtracted. Capturing the dongle also loads the box, so CPU figures need a run
without it. Unplugging tests, and a check on a real TV, still need a person in
the room.

Pass: no dropped recording frames compared with a run without the screen; at
least 30 % CPU left; delay 0.5 s or less; killing or freezing the browser and
unplugging HDMI leave the recording untouched; 4 h without memory growth.
Output: a short decision note. No product code.

### WP1: Settings in CivicPress

Migration, merge logic, API, image handling, permissions, dialog, default card,
translations, `display.apply` and revision tracking against a simulated box.

### WP2: Waiting screen on the box

`DisplayService`, cache, local page, state resolver, widgets `background`,
`clock` and `status`, the systemd unit, HDMI detection, setup script additions,
`status.display`. Done when a new image saved in CivicPress appears within 5 s
and survives an offline reboot.

### WP3: Live picture and signs

Extra ffmpeg output in all capture paths, relay, `title` in `start_session`,
remaining widgets, all states of section 1. **Release 1 ends here.**

### WP4: Next meeting

`meeting` records have `scheduled_start`; the box assignment
(`schedule.assigned_device`) exists only on `session` records, so meetings need
one, defaulting to the only box when a town has one. CivicPress sends the next 7
days on connect and on change, only for meetings an anonymous visitor may read.
**Release 2.**

### Order

WP0 first. WP1 and WP2 can run in parallel once section 5 is frozen as a
contract. WP3 needs WP0 and WP2. WP4 needs WP2.

## 7. Coordination with the resilience work

P2 is in progress in another session and changes `status_reporter.py`,
`unified_service.py`, `websocket_client.py` and the start/resume flow.

- WP0 needs the box: agree on a time, and check that nothing is recording.
- WP1 can start now in its own worktree, from `develop`.
- WP2 and WP3 start after P2 is on `develop`, in both repos.

## 8. Tests

- **Platform:** merge of the two levels, permissions per role, image refusals
  (SVG, oversize, wrong content), a box cannot fetch another box's image, resend
  after reconnect, drafts never in the schedule.
- **Firmware:** resolver table test for every state and transition, stream-only
  never shows REC, alert clears REC, ffmpeg command tests for all capture paths,
  extra encoder failing does not stop a recording, corrupt or partial image.
- **On the box:** kill the browser, freeze it, unplug and replug HDMI, boot
  without a TV, pull the camera, kill capture, restart the agent mid-meeting,
  reboot offline, and a full-length meeting. After each, the recording must play
  and upload.

## 9. Later: cards in the recording

Separate project, using the same images and card layouts.

- **Breaks:** switching must happen inside the running ffmpeg, since a restart
  creates a new part and a gap. Sound during a break needs its own decision.
- **Before going live:** needs a broadcast that can run before recording starts.
- **Opening / closing:** best added in CivicPress to the public copy, leaving
  the original recording untouched as evidence.

## 10. Risks

| Risk                                 | Answer                                                       |
| ------------------------------------ | ------------------------------------------------------------ |
| Browser load disturbs recording      | WP0 measures it; limits on the service; `mpv` fallback       |
| Extra encode exceeds the GPU         | Lower the screen to 720p before dropping it                  |
| Screen blocks ffmpeg                 | Lossy local UDP; freeze test                                 |
| Wrong REC sign                       | Evidence-based state; 3 s staleness rule                     |
| Browser security updates on the box  | Local page only, no internet browsing; part of box updates   |
| Screen moved to a public place later | Warning in settings; add the hide option before any such use |

## 11. Decisions

1. **Clerks:** changing a box's screen stays with administrators at first,
   matching who can manage boxes today.
2. **Closed session and live broadcast:** the broadcast ends when a closed
   session starts. Handled separately, in the firmware.

## Trial results on the box, 2026-12-31 (UTC)

- Works: cage 0.2.1 + seatd (no root) + our own tiny WebKitGTK launcher
  (`kiosk.py`). Clean full screen at 1080p60, seen through the HDMI loop.
- Epiphany itself is not usable: toolbar and "default browser" pop-up; its kiosk
  mode shows black. cage 0.2.1 aborts when a window asks for fullscreen before
  its first commit, seen with our launcher (likely the same cause). Never ask
  for fullscreen.
- **MJPEG chosen** (`mjpeg_vaapi`): delay median 64 ms, max 69 ms, 30 fps.
  H.264: the page gets "Decode error"; not pursued.
- Cost of the screen: about +12 points of CPU (27.6% -> 40%), dongle source.
- Isolation, 10 s dongle recordings: baseline 281 frames; normal 283; relay
  killed 283; relay frozen 282; screen killed 282; screen frozen 282. All exit
  0, no warnings.
- **Razer, after a replug on another USB port (3-3), 10 s recordings:** baseline
  300 frames; normal, relay killed, relay frozen, screen killed, screen frozen
  301 each. All exit 0, no warnings. CPU 12.6% -> 40-42% with the screen (about
  +28 points; dongle +12).
- Before the replug the Razer opened but gave no frames, also with the screen
  off, then dropped off USB (error -71, port 3-7). Same errors were logged
  before the trial, so probably not caused by the screen. Cause unknown; watch
  it.
- ffmpeg waiting on a camera that sends no frames ignored SIGTERM; needed
  SIGKILL.
- Also not done: real TV, unplugging HDMI, long run, the box's real recording
  command, PiP.
- On the box: packages cage, seatd (service enabled), epiphany-browser and their
  dependencies. Nothing left running except seatd.
