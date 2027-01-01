/**
 * startNeverCaptured: a session is failed as "never started" (nothing
 * recorded) only when the device said the start failed AND nothing says it
 * ever captured (Mac UI test question, 2027-01-01).
 */
import { describe, it, expect } from 'vitest';
import { startNeverCaptured } from '../services/session-controller.js';
import { MAX_CAPTURE_ALERTS } from '../services/recording-status.js';

const alert = (kind: string, part: number | null = null) => ({
  kind,
  detail: '',
  part,
  at: '2027-01-01T10:00:00Z',
  receivedAt: '2027-01-01T10:00:01Z',
});
const session = (metadata: Record<string, unknown>) => ({ metadata }) as any;

describe('startNeverCaptured', () => {
  it('is false with no start_failed', () => {
    expect(startNeverCaptured(session({}))).toBe(false);
    expect(
      startNeverCaptured(session({ captureAlerts: [alert('recovered')] }))
    ).toBe(false);
  });

  it('is true for a start that failed and nothing else', () => {
    expect(
      startNeverCaptured(session({ captureAlerts: [alert('start_failed')] }))
    ).toBe(true);
    // a disk warning at start proves nothing was captured either way
    expect(
      startNeverCaptured(
        session({
          captureAlerts: [alert('disk_forecast_low'), alert('start_failed')],
        })
      )
    ).toBe(true);
  });

  it('is false when the start failed and then recovered or resumed', () => {
    for (const kind of ['recovered', 'resumed']) {
      expect(
        startNeverCaptured(
          session({ captureAlerts: [alert('start_failed'), alert(kind)] })
        )
      ).toBe(false);
    }
  });

  it('is false when a resume failed to start after parts were recorded', () => {
    // recovered/resumed BEFORE the last start_failed still counts
    expect(
      startNeverCaptured(
        session({
          captureAlerts: [
            alert('start_failed'),
            alert('recovered'),
            alert('start_failed'),
          ],
        })
      )
    ).toBe(false);
    // a running part was interrupted, then the resume's start failed
    expect(
      startNeverCaptured(
        session({
          captureAlerts: [alert('process_exited', 1), alert('start_failed')],
        })
      )
    ).toBe(false);
  });

  it('is false when the session counts a resume, though its alert is gone', () => {
    const captureAlerts = [alert('start_failed')];
    expect(startNeverCaptured(session({ captureAlerts, resumeCount: 1 }))).toBe(
      false
    );
    expect(
      startNeverCaptured(
        session({
          captureAlerts,
          resumes: [{ at: 'x', interruptedAt: null, gapSeconds: null }],
        })
      )
    ).toBe(false);
  });

  it('is false while the device holds the session after an interruption', () => {
    expect(
      startNeverCaptured(
        session({
          captureAlerts: [alert('start_failed')],
          interruptedAt: '2027-01-01T09:59:00Z',
        })
      )
    ).toBe(false);
  });

  it('is false when the device says there was nothing to record', () => {
    expect(
      startNeverCaptured(
        session({
          captureAlerts: [alert('start_failed')],
          nothingRecorded: { at: '2027-01-01T11:00:00Z' },
        })
      )
    ).toBe(false);
  });

  it('is false when the capped alert list is full: older entries may be lost', () => {
    const full = Array.from({ length: MAX_CAPTURE_ALERTS }, () =>
      alert('start_failed')
    );
    expect(startNeverCaptured(session({ captureAlerts: full }))).toBe(false);
    expect(startNeverCaptured(session({ captureAlerts: full.slice(1) }))).toBe(
      true
    );
  });
});
