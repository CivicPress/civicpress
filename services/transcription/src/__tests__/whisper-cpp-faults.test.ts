/**
 * whisper.cpp engine process control (resilience P1-C), with fake ffmpeg /
 * whisper-cli shell scripts in os.tmpdir(): the per-process timeout, the
 * bounded stderr, and abort() killing the child and removing the scratch dir.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WhisperCppEngine } from '../engines/whisper-cpp.js';
import { CoreRecordsGateway } from '../gateways/core-records-gateway.js';

const isPosix = process.platform !== 'win32';

function script(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!isPosix)('WhisperCppEngine process control (P1-C)', () => {
  let dir: string;
  let scratch: string;
  let ffmpeg: string;
  let model: string;
  const savedTmp = process.env.TMPDIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'whisper-faults-'));
    expect(dir.startsWith(tmpdir())).toBe(true);
    scratch = join(dir, 'scratch');
    mkdirSync(scratch);
    // The engine's scratch dir comes from os.tmpdir(): point it at ours.
    process.env.TMPDIR = scratch;
    // Fake ffmpeg: create the output file (the last argument).
    ffmpeg = script(
      dir,
      'ffmpeg',
      'for a in "$@"; do last="$a"; done\n: > "$last"\nexit 0'
    );
    model = join(dir, 'model.bin');
    writeFileSync(model, 'x');
  });

  afterEach(() => {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    rmSync(dir, { recursive: true, force: true });
  });

  const input = () => ({
    audio: { path: join(dir, 'in.mp4') },
    language: 'fr',
    publicRanges: null,
  });

  it('fault: a hung whisper is killed at the timeout and the scratch dir removed', async () => {
    const pidFile = join(dir, 'pid');
    const whisper = script(
      dir,
      'whisper',
      `echo $$ > "${pidFile}"\nexec sleep 30`
    );
    const engine = new WhisperCppEngine({
      binary: whisper,
      model,
      ffmpeg,
      timeoutMs: 300,
    });
    const err = await engine.transcribe(input()).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('ERR_PROCESS_TIMEOUT');
    expect(err.message).toMatch(/timed out/);
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    expect(alive(pid)).toBe(false);
    expect(engine.activeChildren).toBe(0);
    expect(readdirSync(scratch)).toEqual([]); // no leaked whisper-* dir
  });

  it('fault: abort() (worker stop) kills the running child at once', async () => {
    const pidFile = join(dir, 'pid');
    const whisper = script(
      dir,
      'whisper',
      `echo $$ > "${pidFile}"\nexec sleep 30`
    );
    const engine = new WhisperCppEngine({ binary: whisper, model, ffmpeg });
    const run = engine.transcribe(input()).catch((e) => e);
    // Wait until whisper itself is running.
    const started = Date.now();
    while (!existsSync(pidFile) && Date.now() - started < 5000) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    expect(alive(pid)).toBe(true);
    engine.abort();
    const err = await run;
    expect(err.code).toBe('ABORT_ERR');
    expect(alive(pid)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
  });

  it('keeps only a bounded tail of a chatty stderr', async () => {
    // ~2 MB of stderr, then fail.
    const whisper = script(
      dir,
      'whisper',
      'i=0\nwhile [ $i -lt 20000 ]; do echo "progress line $i padding padding padding padding padding padding padding" >&2; i=$((i+1)); done\necho "FINAL: model file is corrupt" >&2\nexit 3'
    );
    const engine = new WhisperCppEngine({ binary: whisper, model, ffmpeg });
    const err = await engine.transcribe(input()).catch((e) => e);
    expect(err.message).toMatch(/^whisper exited 3: /);
    expect(err.message).toMatch(/FINAL: model file is corrupt$/);
    expect(err.message.length).toBeLessThan(600);
  });

  it('a new transcribe after an abort runs normally', async () => {
    const out = script(
      dir,
      'whisper',
      'for a in "$@"; do if [ "$prev" = "-of" ]; then pfx="$a"; fi; prev="$a"; done\n' +
        'echo \'{"result":{"language":"fr"},"transcription":[{"offsets":{"from":0,"to":1000},"text":"bonjour"}]}\' > "$pfx.json"'
    );
    const engine = new WhisperCppEngine({ binary: out, model, ffmpeg });
    engine.abort(); // nothing running
    const result = await engine.transcribe(input());
    expect(result.text).toBe('bonjour');
  });
});

describe('CoreRecordsGateway reads a local recording in place (P1-C)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gw-inplace-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const records = {
    listRecords: async () => ({ records: [] }),
    getRecord: async () => null,
    mergeCapture: async () => ({}),
  };

  it('uses provider_path directly: no copy, no temp dir', async () => {
    const raw = join(dir, 'raw.mp4');
    writeFileSync(raw, 'bytes');
    let streamed = false;
    const gw = new CoreRecordsGateway({
      records,
      stagingDir: dir,
      storage: {
        getFileContent: async () => null,
        getFileById: async () => ({ provider_path: raw }),
        downloadFileStream: async () => {
          streamed = true;
          return null;
        },
      },
    });
    const ref = await gw.prepareAudio({
      id: 's1',
      capture: { av_file: 'uuid-1' },
    });
    expect(ref.path).toBe(raw);
    expect(streamed).toBe(false);
    expect(readdirSync(dir)).toEqual(['raw.mp4']); // nothing staged
    await ref.cleanup?.();
    expect(existsSync(raw)).toBe(true); // never deletes the recording
  });

  it('a remote provider (relative key) still gets the streamed copy', async () => {
    const { Readable } = await import('node:stream');
    const gw = new CoreRecordsGateway({
      records,
      stagingDir: dir,
      storage: {
        getFileContent: async () => null,
        getFileById: async () => ({ provider_path: 'recordings_raw/x.mp4' }),
        downloadFileStream: async () => Readable.from([Buffer.from('remote')]),
      },
    });
    const ref = await gw.prepareAudio({
      id: 's1',
      capture: { av_file: 'uuid-1' },
    });
    expect(ref.path.startsWith(dir)).toBe(true);
    expect(readFileSync(ref.path, 'utf-8')).toBe('remote');
    await ref.cleanup?.();
    expect(readdirSync(dir)).toEqual([]);
  });
});
