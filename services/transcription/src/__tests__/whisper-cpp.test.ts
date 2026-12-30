/**
 * WhisperCppEngine — pure mapping units + a real-binary integration test.
 *
 * The integration test is GATED on env pointing at a built whisper.cpp:
 *   WHISPER_CPP_BIN, WHISPER_CPP_MODEL, WHISPER_CPP_SAMPLE (a .wav)
 * (skipped otherwise, so the suite stays green on boxes without whisper).
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WhisperCppEngine,
  toWhisperLanguage,
  mapWhisperJson,
  collapseRepeats,
  vocabularyPrompt,
  MAX_PROMPT_CHARS,
  type WhisperJson,
} from '../engines/whisper-cpp.js';
import { normalizeTranscriptionConfig } from '../config.js';

describe('toWhisperLanguage', () => {
  it('strips region subtags (whisper rejects them)', () => {
    expect(toWhisperLanguage('fr-CA')).toBe('fr');
    expect(toWhisperLanguage('en-US')).toBe('en');
    expect(toWhisperLanguage('FR_ca')).toBe('fr');
  });
  it('passes through a primary subtag', () => {
    expect(toWhisperLanguage('fr')).toBe('fr');
  });
  it('falls back to auto when empty/undefined', () => {
    expect(toWhisperLanguage(undefined)).toBe('auto');
    expect(toWhisperLanguage('')).toBe('auto');
  });
});

describe('mapWhisperJson', () => {
  const json: WhisperJson = {
    result: { language: 'fr' },
    transcription: [
      { offsets: { from: 0, to: 1200 }, text: ' Bonjour.' },
      { offsets: { from: 1200, to: 4000 }, text: ' Bienvenue au conseil.' },
      { offsets: { from: 4000, to: 4200 }, text: '   ' }, // blank → dropped
    ],
  };

  it('converts ms offsets to seconds', () => {
    const r = mapWhisperJson(json, 'fr-CA');
    expect(r.segments[0]).toEqual({ start: 0, end: 1.2, text: 'Bonjour.' });
    expect(r.segments[1].start).toBe(1.2);
    expect(r.segments[1].end).toBe(4);
  });
  it('drops blank segments and joins text', () => {
    const r = mapWhisperJson(json, 'fr-CA');
    expect(r.segments).toHaveLength(2);
    expect(r.text).toBe('Bonjour. Bienvenue au conseil.');
  });
  it('uses whisper result.language, else the fallback', () => {
    expect(mapWhisperJson(json, 'fr-CA').language).toBe('fr');
    expect(mapWhisperJson({ transcription: [] }, 'fr-CA').language).toBe(
      'fr-CA'
    );
  });
});

describe('WhisperCppEngine.available', () => {
  it('false when the binary/model are missing (graceful degradation)', async () => {
    const engine = new WhisperCppEngine({
      binary: '/nonexistent/whisper-cli',
      model: '/nonexistent/model.bin',
    });
    expect(await engine.available()).toBe(false);
  });
});

const BIN = process.env.WHISPER_CPP_BIN;
const MODEL = process.env.WHISPER_CPP_MODEL;
const SAMPLE = process.env.WHISPER_CPP_SAMPLE;
const haveWhisper = Boolean(BIN && MODEL && SAMPLE);

describe('WhisperCppEngine integration (real binary)', () => {
  it.skipIf(!haveWhisper)(
    'available() is true with a real binary + model',
    async () => {
      const engine = new WhisperCppEngine({ binary: BIN!, model: MODEL! });
      expect(await engine.available()).toBe(true);
    }
  );

  it.skipIf(!haveWhisper)(
    'transcribes the whole file (publicRanges null)',
    async () => {
      const engine = new WhisperCppEngine({ binary: BIN!, model: MODEL! });
      const result = await engine.transcribe({
        audio: { path: SAMPLE! },
        language: 'en',
        publicRanges: null,
      });
      expect(result.language).toBeTruthy();
      expect(result.segments.length).toBeGreaterThan(0);
      // offsets are seconds (not ms): a ~11s clip stays well under 60.
      expect(result.segments[0].start).toBeGreaterThanOrEqual(0);
      expect(result.segments[0].end).toBeLessThan(60);
      expect(result.text.length).toBeGreaterThan(0);
    },
    60_000
  );

  it.skipIf(!haveWhisper)(
    'restricts to a public range (in-camera exclusion)',
    async () => {
      const engine = new WhisperCppEngine({ binary: BIN!, model: MODEL! });
      const result = await engine.transcribe({
        audio: { path: SAMPLE! },
        language: 'en',
        // only the first 5s is public; offsets stay absolute from file start.
        publicRanges: [{ start: 0, end: 5 }],
      });
      expect(result.segments.length).toBeGreaterThan(0);
      // nothing past the public window (allow whisper's segment rounding).
      for (const s of result.segments) {
        expect(s.start).toBeLessThan(6);
      }
    },
    60_000
  );
});

function haveFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('WhisperCppEngine: public ranges whisper cannot read', () => {
  // A fake whisper-cli that records each call and, like the real one on a
  // near-empty WAV, exits 0 WITHOUT writing its JSON.
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'whisper-short-'));
    const calls = join(dir, 'calls.log');
    const bin = join(dir, 'fake-whisper');
    writeFileSync(bin, `#!/bin/sh\necho call >> "${calls}"\nexit 0\n`);
    chmodSync(bin, 0o755);
    const model = join(dir, 'model.bin');
    writeFileSync(model, 'x');
    const audio = join(dir, 'clip.wav');
    execFileSync('ffmpeg', [
      '-nostdin',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=3',
      '-ar',
      '16000',
      '-ac',
      '1',
      audio,
    ]);
    return { bin, model, audio, calls };
  }

  it.skipIf(!haveFfmpeg())(
    'a sub-second range is skipped, so the transcript does not fail for ever',
    async () => {
      const { bin, model, audio, calls } = setup();
      const engine = new WhisperCppEngine({ binary: bin, model });
      const result = await engine.transcribe({
        audio: { path: audio },
        language: 'fr',
        // the sliver left after padded in-camera windows (record-1797132372133)
        publicRanges: [{ start: 2.64, end: 3.0 }],
      });
      expect(result.segments).toEqual([]);
      expect(existsSync(calls)).toBe(false); // whisper never run
    }
  );

  it.skipIf(!haveFfmpeg())(
    'a range past the end of the audio is empty, not an error',
    async () => {
      const { bin, model, audio, calls } = setup();
      const engine = new WhisperCppEngine({ binary: bin, model });
      const result = await engine.transcribe({
        audio: { path: audio },
        language: 'fr',
        publicRanges: [{ start: 10, end: 20 }],
      });
      expect(result.segments).toEqual([]);
      expect(existsSync(calls)).toBe(false);
    }
  );
});

describe('mapWhisperJson: cleanup of what nobody said (Mac session, 2026-12-30)', () => {
  const rows = (...texts: string[]): WhisperJson => ({
    transcription: texts.map((text, i) => ({
      offsets: { from: i * 1000, to: i * 1000 + 900 },
      text,
    })),
  });
  const texts = (json: WhisperJson) =>
    mapWhisperJson(json, 'fr').segments.map((s) => s.text);

  it('drops cues with no letter or digit', () => {
    expect(texts(rows(' .', '...', 'Bonsoir.', ' - ', '12.'))).toEqual([
      'Bonsoir.',
      '12.',
    ]);
  });

  it('drops the invented subtitle credits, keeps real short phrases', () => {
    expect(
      texts(
        rows(
          "[Sous-titres réalisés par la communauté d'Amara.org]",
          "Sous-titrage ST' 501",
          'Subtitles by the Amara.org community',
          'Merci.',
          'Je propose.'
        )
      )
    ).toEqual(['Merci.', 'Je propose.']);
  });

  it('collapses a loop of 3+ identical cues into one covering the run', () => {
    const out = mapWhisperJson(
      rows(
        'Bonsoir.',
        'On passe au vote.',
        'On passe au vote.',
        'on passe au vote',
        'Adopté.'
      ),
      'fr'
    ).segments;
    expect(out.map((s) => s.text)).toEqual([
      'Bonsoir.',
      'On passe au vote.',
      'Adopté.',
    ]);
    expect(out[1].start).toBe(1);
    expect(out[1].end).toBeCloseTo(3.9);
  });

  it('keeps a phrase said twice in a row', () => {
    expect(texts(rows('Je propose.', 'Je propose.', 'Appuyé.'))).toEqual([
      'Je propose.',
      'Je propose.',
      'Appuyé.',
    ]);
  });

  it('collapseRepeats leaves an empty list and non-adjacent repeats alone', () => {
    expect(collapseRepeats([])).toEqual([]);
    const s = (text: string, i: number) => ({ start: i, end: i + 1, text });
    const alternating = ['A.', 'B.', 'A.', 'B.', 'A.'].map(s);
    expect(collapseRepeats(alternating)).toEqual(alternating);
  });
});

describe('transcription config: vocabulary', () => {
  it('reads a list of terms, trimmed, non-strings and blanks dropped', () => {
    const c = normalizeTranscriptionConfig({
      vocabulary: [' Sherbrooke ', '', 42, 'rue King Ouest'],
    });
    expect(c.vocabulary).toEqual(['Sherbrooke', 'rue King Ouest']);
  });

  it('defaults to an empty list', () => {
    expect(normalizeTranscriptionConfig({}).vocabulary).toEqual([]);
    expect(
      normalizeTranscriptionConfig({ vocabulary: 'x' }).vocabulary
    ).toEqual([]);
  });
});

describe('WhisperCppEngine: vocabulary reaches whisper as one --prompt argument', () => {
  it.skipIf(!haveFfmpeg())(
    'passes the terms, unparsed by any shell',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'whisper-prompt-'));
      const argsLog = join(dir, 'args.log');
      const bin = join(dir, 'fake-whisper');
      // Writes one argument per line, then a JSON result where -of points.
      writeFileSync(
        bin,
        `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${argsLog}"; done\n` +
          `prev=""; for a in "$@"; do if [ "$prev" = "-of" ]; then echo '{"transcription":[]}' > "$a.json"; fi; prev="$a"; done\n`
      );
      chmodSync(bin, 0o755);
      const model = join(dir, 'model.bin');
      writeFileSync(model, 'x');
      const audio = join(dir, 'clip.wav');
      execFileSync('ffmpeg', [
        '-nostdin',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-ar',
        '16000',
        '-ac',
        '1',
        audio,
      ]);

      const engine = new WhisperCppEngine({
        binary: bin,
        model,
        vocabulary: ['Chiasson', "rue de l'Esplanade; rm -rf /"],
      });
      await engine.transcribe({
        audio: { path: audio },
        language: 'fr',
        publicRanges: null,
      });
      const args = (await import('node:fs'))
        .readFileSync(argsLog, 'utf-8')
        .split('\n');
      const i = args.indexOf('--prompt');
      expect(i).toBeGreaterThan(-1);
      expect(args[i + 1]).toBe("Chiasson, rue de l'Esplanade; rm -rf /.");
    }
  );
});

describe('vocabularyPrompt', () => {
  it('joins the terms and stays under the prompt limit at a term boundary', () => {
    expect(vocabularyPrompt(['A', 'B'])).toBe('A, B.');
    const long = Array.from({ length: 200 }, (_, i) => `Conseiller${i}`);
    const p = vocabularyPrompt(long);
    expect(p.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(p.endsWith('.')).toBe(true);
    expect(p).not.toMatch(/Conseiller\d*[^\d,.]/);
  });
});
