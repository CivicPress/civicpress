/**
 * Regression (resilience P0-A, G17): the logger used to drop the structured
 * `data` argument. In text mode formatMessage returned only the message; in
 * JSON mode an Error serialised as `{}`. Every ENOSPC, hash mismatch and
 * storage failure reached the server log without its cause.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Logger, serializeLogData } from '../logger.js';

function captured(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls
    .map((c: unknown[]) => c.map(String).join(' '))
    .join('\n');
}

describe('Logger prints structured data', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.CIVIC_LOG_FORMAT;
  });

  it('text mode: error() includes the Error name, message and code', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logger = new Logger({ noColor: true });
    const err = Object.assign(new Error('no space left on device, write'), {
      code: 'ENOSPC',
      errno: -28,
      syscall: 'write',
    });

    logger.error('redaction failed — will retry next cycle', {
      recordId: 'rec-1',
      error: err,
    });

    const out = captured(spy);
    expect(out).toContain('redaction failed — will retry next cycle');
    expect(out).toContain('no space left on device, write');
    expect(out).toContain('ENOSPC');
    expect(out).toContain('rec-1');
    expect(out).toContain('"name":"Error"');
  });

  it('text mode with colour: data is still printed', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    new Logger().warn('Stream upload failed:', new Error('disk quota'));
    expect(captured(spy)).toContain('disk quota');
  });

  it('text mode: info() appends data and an empty context prints nothing', () => {
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logger = new Logger({ noColor: true });
    logger.info('Upload finalized', { uploadId: 'u-1' });
    logger.info('plain', { context: undefined, operation: undefined });
    const lines = spy.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe('Upload finalized {"uploadId":"u-1"}');
    expect(lines[1]).toBe('plain');
  });

  it('redacts values under secret-looking keys', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    new Logger({ noColor: true }).error('x', {
      setupToken: 'abc123',
      stream_key: 'live_xyz',
      password: 'hunter2',
      tokenCount: 3,
    });
    const out = captured(spy);
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('live_xyz');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('"tokenCount":3');
  });

  it('redacts storage credentials and secret hashes, keeps file hashes', () => {
    const out = JSON.stringify(
      serializeLogData({
        provider: {
          accessKeyId: 'AKIAEXAMPLE',
          secretAccessKey: 's3-secret-value',
          accountKey: 'azure-key-value',
          connectionString: 'DefaultEndpointsProtocol=https;AccountKey=zzz',
          credentials: { client_email: 'svc@example.invalid' },
        },
        password_hash: '$2b$10$hashvalue',
        tokenHash: 'deadbeef',
        fileHash: 'abc123def',
      })
    );
    for (const secret of [
      's3-secret-value',
      'azure-key-value',
      'AccountKey=zzz',
      'svc@example.invalid',
      '$2b$10$hashvalue',
      'deadbeef',
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('abc123def');
    expect(out).toContain('AKIAEXAMPLE');
  });

  it('server JSON mode (CIVIC_LOG_FORMAT=json): one JSON line with the error expanded', () => {
    process.env.CIVIC_LOG_FORMAT = 'json';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    new Logger().error('finalize failed', {
      error: Object.assign(new Error('Hash mismatch'), { code: 'EHASH' }),
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(spy.mock.calls[0][0]));
    expect(parsed.level).toBe('ERROR');
    expect(parsed.message).toBe('finalize failed');
    expect(parsed.data.error.message).toBe('Hash mismatch');
    expect(parsed.data.error.code).toBe('EHASH');
    expect(parsed.data.error.name).toBe('Error');
    expect(typeof parsed.data.error.stack).toBe('string');
  });

  it('CLI --json mode still suppresses logs (stdout/stderr contract)', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logger = new Logger({ json: true });
    logger.error('x', { error: new Error('boom') });
    logger.info('y');
    expect(err).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('serializeLogData handles cycles, nested causes and Buffers', () => {
    const a: Record<string, unknown> = { n: 1 };
    a.self = a;
    const e = new Error('outer', { cause: new Error('inner') });
    const out = serializeLogData({ a, e, b: Buffer.alloc(4) }) as Record<
      string,
      any
    >;
    expect(out.a.self).toBe('[Circular]');
    expect(out.e.cause.message).toBe('inner');
    expect(out.b).toBe('[Buffer 4 bytes]');
  });
});
