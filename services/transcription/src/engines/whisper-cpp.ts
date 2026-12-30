/**
 * whisper.cpp transcription engine (BroadcastBox W2 default).
 *
 * Spawns the `whisper-cli` binary, transcribes the PUBLIC audio, and maps its
 * JSON output to a {@link TranscriptResult}. Engine-agnostic boundary: the
 * worker only sees the {@link TranscriptionEngine} contract.
 *
 * CLI + JSON shape pinned against whisper.cpp ggml 0.15.2 (commit 43d78af,
 * 2026-06-23) on 2026-06-25:
 *   whisper-cli -m <model> -f <wav> -l <lang> -oj -of <prefix> [-ot <ms> -d <ms>]
 *   → <prefix>.json = { result: { language }, transcription: [ { offsets: {from,to}/*ms*​/, text } ] }
 * Findings that shape this adapter:
 *   - `offsets.from/to` are MILLISECONDS (→ seconds here; capture segments are seconds).
 *   - with `-ot`, returned offsets are ABSOLUTE from file start (no re-mapping needed).
 *   - whisper rejects region subtags: `fr-CA` → must pass `fr`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, access, stat } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type {
  AudioRef,
  Logger,
  TimeRange,
  TranscriptionEngine,
  TranscriptResult,
  TranscriptSegment,
} from '../types.js';

export interface WhisperCppEngineOptions {
  /** Path to the `whisper-cli` binary. */
  binary: string;
  /** Path to the ggml model file. */
  model: string;
  /** Threads for whisper (omit → whisper default). */
  threads?: number;
  /** Default language when `transcribe()` is not given one. */
  language?: string;
  /** ffmpeg binary used to decode the A/V to 16 kHz mono WAV (default `ffmpeg`). */
  ffmpeg?: string;
  /**
   * Names and terms the meeting uses (council members, streets), given to
   * whisper as its initial prompt so it spells them the same way each time.
   */
  vocabulary?: string[];
  /**
   * Longest one child process (ffmpeg decode, one whisper pass) may run
   * before it is killed (P1-C). Default 6 h.
   */
  timeoutMs?: number;
  logger?: Logger;
}

/** Default per-process limit: 6 h. */
export const DEFAULT_PROCESS_TIMEOUT_MS = 6 * 60 * 60 * 1000;
/** stderr kept per child: the tail only, so a chatty child cannot grow memory. */
export const MAX_STDERR_BYTES = 16 * 1024;
/** Grace between SIGTERM and SIGKILL when a child is stopped. */
const KILL_GRACE_MS = 5_000;

/** The subset of whisper.cpp `-oj` output this adapter consumes. */
/** Public ranges shorter than this are not transcribed (see transcribe()). */
export const MIN_RANGE_S = 1.0;
/** A 16 kHz mono s16 WAV header; +3200 bytes = 0.1 s of audio. */
const WAV_HEADER_BYTES = 44;

export interface WhisperJson {
  result?: { language?: string };
  transcription?: Array<{
    offsets?: { from?: number; to?: number };
    text?: string;
  }>;
}

/**
 * Map a BCP-47-ish hint to a whisper language code. whisper.cpp rejects region
 * subtags (`fr-CA` → `unknown language 'fr-ca'`), so keep only the primary
 * subtag. Empty/unknown → `auto` (whisper auto-detects).
 */
export function toWhisperLanguage(language: string | undefined): string {
  if (!language) return 'auto';
  const base = language.split(/[-_]/)[0].trim().toLowerCase();
  return base.length > 0 ? base : 'auto';
}

/** Map pinned whisper JSON → a TranscriptResult (offsets ms → seconds). */
export function mapWhisperJson(
  json: WhisperJson,
  fallbackLanguage: string
): TranscriptResult {
  const rows = Array.isArray(json.transcription) ? json.transcription : [];
  const segments = collapseRepeats(
    rows
      .filter((r) => r && r.offsets && typeof r.text === 'string')
      .map((r) => ({
        start: (r.offsets?.from ?? 0) / 1000,
        end: (r.offsets?.to ?? 0) / 1000,
        text: (r.text ?? '').trim(),
      }))
      // "." or "..." alone: nothing was said.
      .filter((s) => HAS_WORD.test(s.text))
      .filter((s) => !INVENTED_CREDIT.some((re) => re.test(s.text)))
  );

  return {
    language: json.result?.language || fallbackLanguage,
    text: segments.map((s) => s.text).join(' ').trim(),
    segments,
  };
}

const HAS_WORD = /[\p{L}\p{N}]/u;

/**
 * Subtitle credits the model writes over silence or music, learned from
 * subtitled video: nobody said them, and they must not appear in a council's
 * record. Kept narrow on purpose (credits only, never short real phrases).
 */
export const INVENTED_CREDIT: RegExp[] = [
  /amara\.org/i,
  /sous-titr(?:es|age)\s+(?:r[ée]alis[ée]s?\s+)?par\b/i,
  /sous-titrage\s+st'?\s*\d+/i,
  /\bsubtitles?\s+by\b/i,
];

/** A run of this many identical cues or more is the model looping. */
export const REPEAT_RUN = 3;

/**
 * Collapse a run of REPEAT_RUN+ consecutive cues with the same text into one
 * cue covering the run. Two in a row stay (people do repeat themselves).
 */
export function collapseRepeats(
  segments: TranscriptSegment[]
): TranscriptSegment[] {
  const key = (s: TranscriptSegment) =>
    s.text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const out: TranscriptSegment[] = [];
  for (let i = 0; i < segments.length; ) {
    let j = i + 1;
    while (j < segments.length && key(segments[j]) === key(segments[i])) j++;
    if (j - i >= REPEAT_RUN) {
      out.push({ ...segments[i], end: segments[j - 1].end });
    } else {
      out.push(...segments.slice(i, j));
    }
    i = j;
  }
  return out;
}

/**
 * whisper keeps at most n_text_ctx/2 (224) prompt tokens. Stay well under it
 * by characters, cutting at a term boundary, so the list is never cut
 * mid-name and the excess is dropped rather than rejected.
 */
export const MAX_PROMPT_CHARS = 600;

export function vocabularyPrompt(terms: string[]): string {
  let out = '';
  for (const term of terms) {
    const next = out ? `${out}, ${term}` : term;
    if (next.length + 1 > MAX_PROMPT_CHARS) break;
    out = next;
  }
  return out ? `${out}.` : '';
}

export class WhisperCppEngine implements TranscriptionEngine {
  readonly name = 'whisper-cpp';
  private readonly children = new Set<ChildProcess>();
  private aborted = false;

  constructor(private readonly opts: WhisperCppEngineOptions) {}

  /** Kill every running child; the pending transcribe() rejects (P1-C). */
  abort(): void {
    this.aborted = true;
    for (const child of this.children) killChild(child);
  }

  /** Children still running (tests). */
  get activeChildren(): number {
    return this.children.size;
  }

  /** Precondition probe: the binary is executable and the model is readable. */
  async available(): Promise<boolean> {
    try {
      await access(this.opts.binary, FS.X_OK);
      await access(this.opts.model, FS.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async transcribe(input: {
    audio: AudioRef;
    language?: string;
    publicRanges: TimeRange[] | null;
  }): Promise<TranscriptResult> {
    const lang = toWhisperLanguage(input.language ?? this.opts.language);
    this.aborted = false;
    const workDir = await mkdtemp(join(tmpdir(), 'whisper-'));
    try {
      // whisper-cli reads 16 kHz mono WAV only — decode the source A/V first.
      const wav = join(workDir, 'audio.wav');
      await this.toWav(input.audio.path, wav);

      // null → the whole recording is public: one pass over the file.
      // [...] → in-camera excluded: one pass per public range, each over a WAV
      //         physically sliced to [start,end] (see runWhisper). The slice
      //         starts at 0, so we shift its timestamps back to absolute here.
      //         An empty list never reaches here — the worker skips a
      //         fully-in-camera session.
      // A public range under MIN_RANGE_S (the sliver left between two
      // padded in-camera windows, or past the end of the audio) holds no
      // speech whisper can use, and whisper-cli cannot read a near-empty
      // WAV: it exits 0 without writing its JSON, which failed the whole
      // transcript on every poll cycle, for ever. Skip those ranges.
      const ranges: Array<TimeRange | null> =
        input.publicRanges === null
          ? [null]
          : input.publicRanges.filter((r) => r.end - r.start >= MIN_RANGE_S);

      const all: TranscriptSegment[] = [];
      let detectedLanguage = lang;
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i];
        const json = await this.runWhisper(wav, lang, range, workDir, i);
        const partial = mapWhisperJson(json, lang);
        if (partial.language) detectedLanguage = partial.language;
        for (const s of partial.segments) {
          if (range) {
            // Slice-relative → absolute, clamped to the public range: whisper's
            // blank/silence spans can overrun the slice and otherwise push
            // segment ends past the recording duration.
            all.push({
              ...s,
              start: Math.min(range.end, range.start + s.start),
              end: Math.min(range.end, range.start + s.end),
            });
          } else {
            all.push(s);
          }
        }
      }

      all.sort((a, b) => a.start - b.start);
      return {
        language: detectedLanguage,
        text: all.map((s) => s.text).join(' ').trim(),
        segments: all,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Decode any A/V to the 16 kHz mono PCM WAV whisper.cpp requires. */
  private async toWav(input: string, output: string): Promise<void> {
    await this.exec(this.opts.ffmpeg ?? 'ffmpeg', [
      '-nostdin',
      '-y',
      '-i', input,
      '-ar', '16000', // 16 kHz
      '-ac', '1', // mono
      '-c:a', 'pcm_s16le',
      '-f', 'wav',
      output,
    ]);
  }

  /** Run whisper-cli once over the whole WAV or a single [start,end] range. */
  private async runWhisper(
    wavPath: string,
    lang: string,
    range: TimeRange | null,
    workDir: string,
    index: number
  ): Promise<WhisperJson> {
    // When a public range is given, CUT it out with ffmpeg BEFORE whisper rather
    // than relying on whisper-cli's -ot/-d flags: -d (duration) is unreliable
    // across whisper.cpp builds (observed: ignored, so a range pass runs to EOF
    // and leaks the in-camera audio it was meant to exclude — civic-critical).
    // Slicing the WAV is build-independent; transcribe() shifts the slice's
    // timestamps back to absolute.
    let inputWav = wavPath;
    if (range) {
      const slice = join(workDir, `slice-${index}.wav`);
      await this.exec(this.opts.ffmpeg ?? 'ffmpeg', [
        '-nostdin',
        '-y',
        '-ss', String(range.start),
        '-t', String(Math.max(0, range.end - range.start)),
        '-i', wavPath,
        '-ar', '16000',
        '-ac', '1',
        '-c:a', 'pcm_s16le',
        '-f', 'wav',
        slice,
      ]);
      inputWav = slice;
      // A range past the end of the audio slices to a header-only WAV.
      if ((await stat(slice)).size <= WAV_HEADER_BYTES + 3200) {
        return { transcription: [] };
      }
    }

    const prefix = join(workDir, `out-${index}`);
    const args = [
      '-m', this.opts.model,
      '-f', inputWav,
      '-l', lang,
      '-oj',
      '-of', prefix,
      '-np', // no progress prints; the JSON file is the contract
    ];
    if (this.opts.threads) args.push('-t', String(this.opts.threads));
    const vocabulary = (this.opts.vocabulary ?? [])
      .map((w) => w.trim())
      .filter(Boolean);
    if (vocabulary.length > 0) {
      // Spawned without a shell: the prompt is one argument, never parsed.
      args.push('--prompt', vocabularyPrompt(vocabulary));
    }

    await this.exec(this.opts.binary, args);
    const raw = await readFile(`${prefix}.json`, 'utf-8');
    return JSON.parse(raw) as WhisperJson;
  }

  /**
   * Spawn a process; resolve on exit 0, reject with the stderr tail
   * otherwise. The child is killed on timeout and on abort(), and only the
   * last MAX_STDERR_BYTES of its stderr are kept.
   */
  private exec(command: string, args: string[]): Promise<void> {
    if (this.aborted) {
      return Promise.reject(abortError(command));
    }
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      this.children.add(child);
      let stderr = Buffer.alloc(0);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killChild(child);
      }, timeoutMs);
      timer.unref?.();
      child.stderr?.on('data', (d: Buffer) => {
        stderr = Buffer.concat([stderr, d]);
        if (stderr.length > MAX_STDERR_BYTES) {
          stderr = stderr.subarray(stderr.length - MAX_STDERR_BYTES);
        }
      });
      const done = () => {
        clearTimeout(timer);
        this.children.delete(child);
      };
      child.on('error', (error) => {
        done();
        reject(error);
      });
      child.on('close', (code, signal) => {
        done();
        const name = basename(command);
        const tail = stderr.toString('utf-8').trim().slice(-500);
        if (code === 0) resolve();
        else if (timedOut)
          reject(
            Object.assign(
              new Error(`${name} timed out after ${Math.round(timeoutMs / 1000)}s`),
              { code: 'ERR_PROCESS_TIMEOUT' }
            )
          );
        else if (this.aborted) reject(abortError(command));
        else
          reject(
            new Error(
              `${name} exited ${code ?? signal}: ${tail}`
            )
          );
      });
    });
  }
}

function abortError(command: string): Error {
  return Object.assign(new Error(`${basename(command)} stopped`), {
    code: 'ABORT_ERR',
  });
}

/** SIGTERM, then SIGKILL if it is still there after the grace period. */
function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  }, KILL_GRACE_MS);
  timer.unref?.();
}
