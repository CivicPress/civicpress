# Meeting recordings: transcript language, sound level and playback

> **Status: backlog.** Found on 2026-12-29 while testing a 2 h 35 min French
> meeting recorded with the physical BroadcastBox on the test instance. Not
> scheduled. Separate from the upload and resilience work (P0/P1).

## 1. Transcript language, and transcribing again

**What happened.** The instance had `transcription.language: 'auto'`.
whisper.cpp detects the language from the first 30 seconds only. The meeting
opened with music, so the whole French meeting was transcribed as English
("(speaking in foreign language)" almost everywhere).

**Done on the test instance:** `language: 'fr-CA'`. The code default is already
`fr-CA`; the instance's own config overrode it.

**To do:**

- **Language per meeting.** The clerk picks the language when starting the
  session, defaulting to the instance setting. Store it on the record and have
  the worker use it over the instance default.
- **Show the language** of the transcript on the session page, so a wrong one is
  obvious.
- **A "Transcribe again" action** for an operator (`storage:manage`), with an
  optional language. Today there is no way to re-run: the worker only takes
  records without `transcript_status`, and the direct update API now protects
  that field (server-owned). Clear the transcript fields under the capture lock,
  then let the worker pick the record up.
- **Discourage `auto`** in docs and `civic doctor`, or make auto-detection
  sample later in the recording rather than the first 30 s.
- **Model choice.** The instance runs the `base` model; the transcription config
  recommends `small` for French. `civic doctor` could warn when an English-only
  model (`*.en.bin`) or a weak one is used for a French instance.

## 2. Sound level

The recorded audio is very quiet: samples at six points in the meeting average
-52 to -58 dB, with peaks of -34 to -37 dB.

- Check and set the microphone gain on the device; report the input level in the
  device status so the operator sees it before a meeting.
- Normalise the audio before transcription (e.g. `loudnorm` when extracting the
  WAV in `toWav`), and measure how much that helps the transcript.

## 3. The player downloads the whole file

`MediaPlayer.vue` fetches the recording into a blob before showing anything:
2.48 GB for this meeting, for every viewer. Fine on a local network, unworkable
on a phone or a home connection.

- Stream instead: point the `<video>` element at the file URL, since the API
  already answers range requests (206).
- Drafts need authorisation on a plain media URL (the browser cannot add the
  bearer header to a `<video src>`): a short-lived signed URL or a scoped
  cookie, still subject to the S4 rule that a draft's files stay closed to
  guests.
