import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  followTrace,
  interpretTraceLine,
  parseTraceLine,
  traceLineNote,
  traceLineText,
  traceLogText,
  traceLossPoints,
  tracePath,
  traceLineTime,
  traceSilent,
} from './trace';
import { metricKeys, recordReadings, metricSeries, type Reading } from './loss';

describe('traceLineNote', () => {
  // As the Kohya worker logs it right after "saving checkpoint:", in both trace modes.
  const gitWarning =
    '2026-11-16 17:23:37 WARNING  Could not determine git       sai_model_spec.py:303';

  // A narrower console wraps "git" onto the next line.
  const narrowWrap = '2026-11-16 17:23:37 WARNING  Could not determine   sai_model_spec.py:303';

  it.each([gitWarning, narrowWrap, JSON.stringify({ type: 'log', epoch: 1, message: gitWarning })])(
    'explains the harmless sd-scripts git warning: %s',
    (line) => {
      expect(traceLineNote(traceLineText(line))).toMatch(/checkpoint saved normally/);
    }
  );

  it('leaves other warnings unexplained', () => {
    expect(traceLineNote('2026-11-16 17:23:37 WARNING  CUDA out of memory')).toBeNull();
  });
});

describe('traceLossPoints', () => {
  it('reads every tqdm redraw on a concatenated log line, skipping ones without a loss', () => {
    // The exact shape the worker's log capture produces: redraws joined once `\r` is stripped.
    const line =
      ' 10%|#         | 20/200 [00:08<01:12,  2.48it/s, lr: 1.0e-04 loss: 3.213e-01] 11%|#1        | 21/200 [00:09<01:11,  2.50it/s] 11%|#1        | 22/200 [00:09<01:11,  2.49it/s, lr: 1.0e-04 loss: 2.980e-01]';
    expect(traceLossPoints(line)).toEqual([
      { step: 20, losses: { loss: 0.3213 }, lr: 1e-4 },
      { step: 22, losses: { loss: 0.298 }, lr: 1e-4 },
    ]);
  });

  it('keeps every named loss in the postfix', () => {
    const line =
      'job:   2%|2| 5/250 [00:02<01:40, 2.4it/s, lr: 2.0e-04 loss: 1.000e-01 fft_loss: 2.500e-02]';
    expect(traceLossPoints(line)).toEqual([
      { step: 5, losses: { loss: 0.1, fft_loss: 0.025 }, lr: 2e-4 },
    ]);
  });

  it('parses tqdm text inside an events-mode log message', () => {
    const line = JSON.stringify({
      t: 1,
      type: 'log',
      epoch: 2,
      message: 'job:  40%|####| 80/200 [00:30<00:45, 2.6it/s, lr: 1.0e-04 loss: 9.100e-02]',
    });
    expect(traceLossPoints(line)).toEqual([{ step: 80, losses: { loss: 0.091 }, lr: 1e-4 }]);
  });

  it('reads a structured step event carrying a loss number or a loss map', () => {
    expect(
      traceLossPoints(
        JSON.stringify({ type: 'step', step: 7, maxSteps: 100, loss: 0.25, lr: 5e-5 })
      )
    ).toEqual([{ step: 7, losses: { loss: 0.25 }, lr: 5e-5 }]);
    expect(
      traceLossPoints('{"t":1700000000000,"type":"step","step":7,"seq":42,"loss":{"loss":0.31}}')
    ).toEqual([{ step: 7, losses: { loss: 0.31 }, lr: null }]);
  });

  it('reads the loss events the training worker writes', () => {
    const line =
      '{"t":1700000000000,"type":"loss","epoch":2,"step":20,"lr":0.0001,"loss":{"loss":0.3213}}';
    expect(traceLossPoints(line)).toEqual([{ step: 20, losses: { loss: 0.3213 }, lr: 1e-4 }]);
    expect(interpretTraceLine(line)).toEqual({ kind: 'loss' });
  });

  it.each(['logs', 'events'])('plots Kohya metrics from %s traces across resumed steps', (mode) => {
    const readings = new Map<number, Reading>();
    for (const [step, loss, average] of [
      [41, 0.25, 0.3],
      [42, 0.125, 0.1875],
    ]) {
      const message = JSON.stringify({ type: 'loss', step, loss: { loss, average }, lr: 0.00005 });
      const line =
        mode === 'logs' ? message : JSON.stringify({ type: 'log', epoch: 2, t: 1, message });
      recordReadings(readings, 2, traceLossPoints(line));
      expect(interpretTraceLine(line)).toEqual({ kind: 'loss' });
      expect(traceLineText(line)).toContain(`step ${step}: loss:`);
      expect(traceLineText(line)).toContain('lr: 0.000050000');
      if (mode === 'events')
        expect(parseTraceLine(line)).toMatchObject({ kind: 'event', event: { epoch: 2, t: 1 } });
    }
    const sorted = [...readings.entries()];
    expect(metricKeys(sorted)).toEqual(['loss', 'average', 'lr']);
    expect(metricSeries(sorted, 'loss', false)).toMatchObject({ xs: [41, 42], ys: [0.25, 0.125] });
    expect(metricSeries(sorted, 'average', false)).toMatchObject({
      xs: [41, 42],
      ys: [0.3, 0.1875],
    });
    expect(metricSeries(sorted, 'lr', false)).toMatchObject({ ys: [0.00005, 0.00005] });
  });

  it.each(['epoch 226/500', '{broken', '{"type":"other","step":9}', 'null'])(
    'keeps ordinary or malformed trainer output as text: %s',
    (message) => {
      const line = JSON.stringify({ type: 'log', message });
      expect(traceLossPoints(line)).toEqual([]);
      expect(traceLineText(line)).toBe(message);
      expect(interpretTraceLine(line)).toEqual({ kind: 'noise' });
    }
  );

  it('never files a learning rate as a loss', () => {
    expect(
      traceLossPoints(JSON.stringify({ type: 'step', step: 3, loss: { loss: 0.2, lr: 1e-4 } }))
    ).toEqual([{ step: 3, losses: { loss: 0.2 }, lr: null }]);
  });

  it('ignores lines that carry no loss', () => {
    expect(traceLossPoints(JSON.stringify({ type: 'step', step: 7, maxSteps: 100 }))).toEqual([]);
    expect(
      traceLossPoints('Generating Images: 100%|##########| 3/3 [00:10<00:00,  3.33s/it]')
    ).toEqual([]);
    expect(traceLossPoints('Saved checkpoint at 100% quality | 3 files')).toEqual([]);
    expect(traceLossPoints('job: 1/10 [00:01<00:09, 1.0it/s, lr: 1.0e-04 loss: nan]')).toEqual([]);
  });
});

describe('interpretTraceLine phases', () => {
  // The worker's start-up sequence as it emits it; each step must move the live status on.
  it.each([
    'loading_base_model',
    'loading_accuracy_recovery_adapter',
    'creating_session',
    'training',
  ])('reports the %s phase', (phase) => {
    const line = JSON.stringify({ t: 1, type: 'phase', epoch: 1, phase });
    expect(interpretTraceLine(line)).toEqual({ kind: 'phase', phase, epoch: 1 });
  });
});

describe('tracePath', () => {
  it('keys a trace by its path, not the presigned query', () => {
    expect(tracePath('https://o.civitai.com/v2/t/abc?sig=1&exp=2')).toBe(
      tracePath('https://o.civitai.com/v2/t/abc?sig=9&exp=3')
    );
  });
});

describe('followTrace', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('streams every line, including an unterminated last one, and reports completion', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('a\nb\n\nc'))
    );
    const lines: string[] = [];
    const attempt = await followTrace(
      () => 'https://x/t',
      (l) => lines.push(l),
      new AbortController().signal,
      () => true
    );
    expect(attempt).toBe('complete');
    expect(lines).toEqual(['a', 'b', 'c']);
  });

  it('stops on a 404 when told not to keep trying', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const attempt = await followTrace(
      () => 'https://x/t',
      () => {},
      new AbortController().signal,
      () => false
    );
    expect(attempt).toBe('missing');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a missing trace with the freshest URL until it arrives', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response('line'));
    vi.stubGlobal('fetch', fetchMock);
    let signature = 0;
    const lines: string[] = [];
    const done = followTrace(
      () => `https://x/t?sig=${++signature}`,
      (l) => lines.push(l),
      new AbortController().signal,
      () => true
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(await done).toBe('complete');
    expect(lines).toEqual(['line']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toContain(encodeURIComponent('sig=2'));
  });

  it('rejects with an abort during the retry backoff', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    const controller = new AbortController();
    const done = followTrace(
      () => 'https://x/t',
      () => {},
      controller.signal,
      () => true
    );
    const assertion = expect(done).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await assertion;
  });
});

describe('traceLogText', () => {
  it('keeps every line, loss readings included, under its epoch header', () => {
    const loss = '{"type":"loss","step":3,"loss":0.12}';
    expect(
      traceLogText([
        { epoch: 1, lines: ['{"type":"log","message":"loading"}', loss] },
        { epoch: 2, lines: ['plain text'] },
      ])
    ).toBe(`=== Epoch 1 ===\nloading\nstep 3: loss: 0.12000\n\n=== Epoch 2 ===\nplain text\n`);
  });
});

describe('traceSilent', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');

  it('is silent only past half an hour, from a start time or a last line', () => {
    expect(traceSilent('2026-12-01T11:20:00Z', now)).toBe(true);
    expect(traceSilent('2026-12-01T11:45:00Z', now)).toBe(false);
    expect(traceSilent(now - 31 * 60_000, now)).toBe(true);
    expect(traceSilent(now - 5 * 60_000, now)).toBe(false);
  });

  it('is never silent without a time', () => {
    expect(traceSilent(null, now)).toBe(false);
    expect(traceSilent('not a date', now)).toBe(false);
  });
});

describe('traceLineTime', () => {
  const received = Date.parse('2026-12-01T12:00:00Z');

  // Reopening a run stalled at step 102 replays its trace now; the stall must still read as old.
  it("dates an events-mode line by the worker's own timestamp", () => {
    const t = Date.parse('2026-12-01T10:00:00Z');
    const line = JSON.stringify({ t, type: 'step', step: 102, maxSteps: 1000 });
    expect(traceSilent(traceLineTime(line, received), received)).toBe(true);
  });

  it('dates a logs-mode line, or an event without a time, by arrival', () => {
    expect(traceLineTime('step 102/1000', received)).toBe(received);
    expect(traceLineTime(JSON.stringify({ type: 'step', step: 102 }), received)).toBe(received);
  });
});
