import { describe, expect, it } from 'vitest';
import { createTapRetryDetector, EDITOR_TAP_RETRY_EVENT } from '~/utils/faro/editorTapRetry';

// The blur is at t=1000 in every case, so a tap's `t` never equals a window constant by accident.
const BLUR = 1000;

describe('createTapRetryDetector', () => {
  it('counts a second tap on the same spot soon after the tap that left the editor', () => {
    const d = createTapRetryDetector(BLUR);
    expect(d.tap({ x: 100, y: 400, t: 1040 })).toBe(false);
    expect(d.tap({ x: 110, y: 390, t: 1700 })).toBe(true);
    expect(d.done).toBe(true);
    // Once only.
    expect(d.tap({ x: 110, y: 390, t: 1750 })).toBe(false);
  });

  it('ignores a first tap that came long after the blur (it did not leave the editor)', () => {
    const d = createTapRetryDetector(BLUR);
    expect(d.tap({ x: 100, y: 400, t: 1450 })).toBe(false);
    expect(d.done).toBe(true);
    expect(d.tap({ x: 100, y: 400, t: 1500 })).toBe(false);
  });

  it('ignores a second tap that came too late', () => {
    const d = createTapRetryDetector(BLUR);
    d.tap({ x: 100, y: 400, t: 1040 });
    expect(d.tap({ x: 100, y: 400, t: 2200 })).toBe(false);
  });

  it('ignores a second tap somewhere else', () => {
    const across = createTapRetryDetector(BLUR);
    across.tap({ x: 100, y: 400, t: 1040 });
    expect(across.tap({ x: 180, y: 400, t: 1300 })).toBe(false);
    const down = createTapRetryDetector(BLUR);
    down.tap({ x: 100, y: 400, t: 1040 });
    expect(down.tap({ x: 100, y: 470, t: 1300 })).toBe(false);
  });

  it('names the event the RUM query reads', () => {
    expect(EDITOR_TAP_RETRY_EVENT).toBe('generate_editor_tap_retry');
  });
});
