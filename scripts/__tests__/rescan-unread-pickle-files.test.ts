import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  expandVersions,
  idFilter,
  outcomeOf,
  parseFileList,
  parsePriority,
  pickleStopReasons,
  planRun,
  readLedgerText,
  runBatches,
  runRefusals,
  startSlots,
  submitPaced,
  submitRecorded,
  tally,
  type FileState,
  type LedgerEntry,
} from '../oneoffs/rescan-unread-pickle-files.lib';

describe('the rescan id filter', () => {
  it('refuses file ids and version ids together', () => {
    expect(() => idFilter('1,2', '3')).toThrow('not both');
  });

  it.each(['1,,2', '1,x', '0', '-4'])('refuses the id list %s', (value) => {
    expect(() => idFilter(undefined, value)).toThrow('positive ids');
  });

  it('reads each list once per id', () => {
    expect(idFilter(undefined, '3,3,4')).toEqual({ versionIds: [3, 4] });
    expect(idFilter('5')).toEqual({ fileIds: [5] });
    expect(idFilter()).toEqual({});
  });
});

describe('expanding versions to files', () => {
  it("takes every asked version's files and names the versions with none", () => {
    const files = [
      { id: 10, modelVersionId: 1 },
      { id: 11, modelVersionId: 1 },
      { id: 20, modelVersionId: 2 },
    ];

    expect(expandVersions([1, 2, 3], files)).toEqual({
      fileIds: [10, 11, 20],
      versionsWithoutFiles: [3],
    });
  });

  it('takes no file of a version it was not asked for', () => {
    expect(expandVersions([2], [{ id: 10, modelVersionId: 1 }]).fileIds).toEqual([]);
  });
});

const row = (id: number, name = `f${id}.pt`, modelVersionId = id * 10) => ({
  id,
  name,
  modelVersionId,
});
const plan = (over: Partial<Parameters<typeof planRun>[0]> = {}) =>
  planRun({ selected: [row(1), row(2), row(3)], ledger: new Map(), limit: Infinity, ...over });

describe('planning a run', () => {
  it('submits in --files order, and --limit takes the first of that order', () => {
    const { pending } = plan({ listed: [3, 1, 2], limit: 2 });
    expect(pending.map((r) => r.id)).toEqual([3, 1]);
  });

  it.each(['model.safetensors', 'preview.png', 'config.json', 'weights.zip', 'model.pt.txt'])(
    'refuses and counts %s, whose name no pickle loader opens',
    (name) => {
      const { pending, refusedByName } = plan({ selected: [row(1, name), row(2)] });
      expect(refusedByName).toEqual([1]);
      expect(pending.map((r) => r.id)).toEqual([2]);
    }
  );

  it('takes a .zip name only with includeZip', () => {
    const selected = [row(1, 'weights.ZIP'), row(2, 'preview.png')];
    const { pending, refusedByName } = plan({ selected, includeZip: true });
    expect(pending.map((r) => r.id)).toEqual([1]);
    expect(refusedByName).toEqual([2]);
  });

  it.each(['a.pt', 'a.CKPT', 'a.bin', 'a.pth'])('takes %s', (name) => {
    expect(plan({ selected: [row(1, name)] }).pending).toHaveLength(1);
  });

  it("never submits a held file or a held version's file", () => {
    const { pending, held } = plan({ hold: { fileIds: [1], versionIds: [20] } });
    expect(held).toEqual([1, 2]);
    expect(pending.map((r) => r.id)).toEqual([3]);
  });

  it('never resubmits a file the ledger names, and --limit counts only new files', () => {
    const { pending, alreadyInLedger } = plan({ ledger: new Map([[1, {}]]), limit: 1 });
    expect(alreadyInLedger).toBe(1);
    expect(pending.map((r) => r.id)).toEqual([2]);
  });

  it('names listed ids the selection did not take', () => {
    expect(plan({ listed: [1, 9] }).notSelected).toEqual([9]);
  });
});

describe('the --files list', () => {
  it('keeps the order and drops repeats', () => {
    expect(parseFileList('[5, 2, 5, 9]')).toEqual([5, 2, 9]);
  });

  it.each(['[]', '{"ids": [1]}', '[1, 0]', '[1, "2"]', '[1.5]'])('refuses %s', (text) => {
    expect(() => parseFileList(text)).toThrow('positive ids');
  });
});

const state = (over: Partial<FileState> = {}): FileState => ({
  pickle: 'Success',
  virus: 'Success',
  raw: 'r0',
  unread: true,
  scanRequestedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});
const SENT = '2026-01-01T00:00:01.000Z';
const entry = (over: Partial<LedgerEntry> = {}): LedgerEntry => ({
  at: '2026-01-01T00:00:00.000Z',
  before: state(),
  acceptedAt: SENT,
  ...over,
});
const HOUR = 3_600_000;
const soon = Date.parse(SENT) + 60_000;

describe('reading a submitted file back', () => {
  it.each([
    ['danger', state({ pickle: 'Danger' })],
    ['danger', state({ virus: 'Danger' })],
    ['error', state({ pickle: 'Error' })],
    ['clean', state({ raw: 'r1', unread: false })],
    ['unread', state({ raw: 'r1' })],
    ['scan-failed', state({ scanRequestedAt: '2026-01-01T00:05:00.000Z' })],
    ['changed', state({ pickle: 'Pending' })],
    ['changed', undefined],
    ['in-flight', state()],
  ] as const)('reads %s', (expected, now) => {
    expect(outcomeOf(entry(), now, soon, HOUR)).toBe(expected);
  });

  it('counts a file with no result as missing once the timeout passes, not as clean', () => {
    expect(outcomeOf(entry(), state(), Date.parse(SENT) + HOUR + 1, HOUR)).toBe('missing');
  });

  it('does not count a virus Danger the file already had', () => {
    const before = state({ virus: 'Danger' });
    expect(outcomeOf(entry({ before }), before, soon, HOUR)).toBe('in-flight');
  });

  it('reads a failed submit as a failure while the row is unchanged', () => {
    const failed = entry({ acceptedAt: undefined, submitError: 'transient' });
    expect(outcomeOf(failed, state(), soon, HOUR)).toBe('submit-failed');
  });

  it('counts the verdict of a submit that threw after its workflow was made', () => {
    const failed = entry({ acceptedAt: undefined, submitError: 'transient' });
    expect(outcomeOf(failed, state({ pickle: 'Danger' }), soon, HOUR)).toBe('danger');
  });
});

describe('the ledger', () => {
  const lines = (...l: object[]) => l.map((x) => JSON.stringify(x)).join('\n');

  it('names a file from its before line, so a submit that never returned is not sent again', () => {
    const ledger = readLedgerText(lines({ fileId: 7, at: SENT, before: state() }));
    expect([...ledger.keys()]).toEqual([7]);
    expect(ledger.get(7)?.acceptedAt).toBeUndefined();
  });

  it('joins the outcome line to its before line', () => {
    const ledger = readLedgerText(
      lines({ fileId: 7, at: SENT, before: state() }, { fileId: 7, submitError: 'transient' })
    );
    expect(ledger.get(7)?.submitError).toBe('transient');
  });

  it('refuses an outcome with no before line', () => {
    expect(() => readLedgerText(lines({ fileId: 7, acceptedAt: SENT }))).toThrow('no before line');
  });
});

describe('the stop limits', () => {
  const counts = (o: Parameters<typeof tally>[0]) => tally(o);
  const limits = { maxDanger: 2, maxError: 2, maxFailures: 2 };

  it.each([
    ['danger', 'max-danger'],
    ['error', 'max-error'],
    ['missing', 'max-failures'],
    ['scan-failed', 'max-failures'],
    ['submit-failed', 'max-failures'],
    ['changed', 'max-failures'],
  ] as const)('a limit of 2 allows two %s and stops on the third', (outcome, option) => {
    expect(pickleStopReasons(counts([outcome, outcome]), limits)).toEqual([]);
    const reasons = pickleStopReasons(counts([outcome, outcome, outcome]), limits);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(`--${option}=2`);
  });

  it('keeps each limit to its own count', () => {
    expect(
      pickleStopReasons(
        counts(['danger', 'danger', 'error', 'error', 'missing', 'missing']),
        limits
      )
    ).toEqual([]);
  });

  it('never stops on in-flight or clean files, but counts them', () => {
    const c = counts(['in-flight', 'in-flight', 'in-flight', 'clean', 'clean', 'clean']);
    expect(pickleStopReasons(c, limits)).toEqual([]);
    expect(c).toMatchObject({ inFlight: 3, clean: 3 });
  });
});

describe('refusing a run', () => {
  const ready = {
    execute: true,
    files: 'l.json',
    hold: 'h.json',
    ledger: 'l.jsonl',
    ledgerExists: true,
  };

  it('starts with every path given and every hold id matched', () => {
    expect(runRefusals({ ...ready, unmatched: { versionIds: [], fileIds: [] } })).toEqual([]);
  });

  it.each(['files', 'hold', 'ledger'] as const)('refuses --execute without --%s', (option) => {
    expect(runRefusals({ ...ready, [option]: undefined })).toEqual([
      `--${option} is required with --execute`,
    ]);
  });

  it('refuses a --ledger path that names no file, so a typo cannot start an empty ledger', () => {
    expect(runRefusals({ ...ready, ledgerExists: false })[0]).toContain('--new-ledger');
    expect(runRefusals({ ...ready, ledgerExists: false, newLedger: true })).toEqual([]);
  });

  it('refuses --new-ledger over a ledger that exists', () => {
    expect(runRefusals({ ...ready, newLedger: true })[0]).toContain('already exists');
  });

  it('lets a dry run go without them', () => {
    expect(runRefusals({ execute: false })).toEqual([]);
  });

  it('refuses a hold id with no row, dry run or not', () => {
    const unmatched = { versionIds: [], fileIds: [9] };
    expect(runRefusals({ execute: false, unmatched })).toHaveLength(1);
    expect(runRefusals({ ...ready, unmatched })[0]).toContain('no row');
  });
});

describe('the priority', () => {
  it('is low unless asked', () => {
    expect(parsePriority()).toBe('low');
    expect(parsePriority('normal')).toBe('normal');
  });

  it('refuses anything else', () => {
    expect(() => parsePriority('urgent')).toThrow('low, normal or high');
  });
});

describe('submitting a file', () => {
  it('writes the before line before the submit starts', async () => {
    const events: string[] = [];
    await submitRecorded(
      7,
      state(),
      (line) => events.push(Object.keys(line).join(',')),
      async () => void events.push('submit'),
      String
    );
    expect(events).toEqual(['fileId,at,before', 'submit', 'fileId,acceptedAt']);
  });

  it('records a submit that threw', async () => {
    const lines: object[] = [];
    const sent = await submitRecorded(
      7,
      state(),
      (line) => lines.push(line),
      () => Promise.reject(new Error('boom')),
      (e) => (e as Error).message
    );
    expect(sent).toBe(false);
    expect(lines[1]).toEqual({ fileId: 7, submitError: 'boom' });
  });
});

describe('running the batches', () => {
  const limits = { maxDanger: 0, maxError: 9, maxFailures: 9 };
  // A fake scanner: each submitted file stays in flight for `lag` checks, then reads as `result`.
  function scanner(results: Record<number, 'clean' | 'danger'>, lag: number) {
    const age = new Map<number, number>();
    const submitted: number[] = [];
    let waits = 0;
    const check = async () => {
      for (const [id, a] of age) age.set(id, a + 1);
      const outcomes = [...age].map(([id, a]) => (a > lag ? results[id] : 'in-flight'));
      const counts = tally(outcomes);
      return { counts, stop: pickleStopReasons(counts, limits) };
    };
    const submitBatch = async (batch: number[]) => {
      for (const id of batch) {
        submitted.push(id);
        age.set(id, 0);
      }
    };
    const wait = async () => void waits++;
    return { check, submitBatch, wait, submitted, waits: () => waits };
  }

  it('never has more than --max-in-flight files waiting for a result', async () => {
    const results = {
      1: 'clean',
      2: 'clean',
      3: 'clean',
      4: 'clean',
      5: 'clean',
      6: 'clean',
    } as const;
    const s = scanner(results, 4);
    let peak = 0;
    const check = async () => {
      const last = await s.check();
      peak = Math.max(peak, last.counts.inFlight);
      return last;
    };
    await runBatches({
      pending: [1, 2, 3, 4, 5, 6],
      batchSize: 5,
      maxInFlight: 2,
      ...s,
      check,
    });
    expect(s.submitted).toEqual([1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(2);
  });

  it('stops submitting once a result goes over its limit', async () => {
    const s = scanner({ 1: 'danger', 2: 'clean', 3: 'clean' }, 0);
    const last = await runBatches({ pending: [1, 2, 3], batchSize: 1, maxInFlight: 1, ...s });
    expect(s.submitted).toEqual([1]);
    expect(last.stop[0]).toContain('--max-danger=0');
  });

  it('waits until nothing is in flight, so the final counts are complete', async () => {
    const s = scanner({ 1: 'clean' }, 3);
    const last = await runBatches({ pending: [1], batchSize: 5, maxInFlight: 5, ...s });
    expect(last.counts).toMatchObject({ inFlight: 0, clean: 1 });
    expect(s.waits()).toBeGreaterThan(0);
  });
});

describe('a restart on the same ledger', () => {
  const lines = (...l: object[]) => l.map((x) => JSON.stringify(x)).join('\n');
  // Three files sent before the crash; the third crashed mid-submit, so it has only its before line.
  const text = lines(
    { fileId: 1, at: SENT, before: state() },
    { fileId: 1, acceptedAt: SENT },
    { fileId: 2, at: SENT, before: state() },
    { fileId: 2, acceptedAt: SENT },
    { fileId: 3, at: SENT, before: state() }
  );

  it('never sends a file the ledger names again, even one that crashed mid-submit', () => {
    const { pending, alreadyInLedger } = plan({
      selected: [row(1), row(2), row(3), row(4)],
      ledger: readLedgerText(text),
    });
    expect(alreadyInLedger).toBe(3);
    expect(pending.map((r) => r.id)).toEqual([4]);
  });

  it('counts the results of files sent before the crash toward the limits, and sends nothing over them', async () => {
    const ledger = readLedgerText(text);
    const rows = new Map([
      [1, state({ pickle: 'Danger' })],
      [2, state({ pickle: 'Danger' })],
      [3, state()],
    ]);
    const limits = { maxDanger: 1, maxError: 9, maxFailures: 9 };
    const check = async () => {
      const counts = tally([...ledger].map(([id, e]) => outcomeOf(e, rows.get(id), soon, HOUR)));
      return { counts, stop: pickleStopReasons(counts, limits) };
    };
    const submitted: number[] = [];
    const last = await runBatches({
      pending: [4],
      batchSize: 5,
      maxInFlight: 6,
      check,
      submitBatch: async (b) => void submitted.push(...b),
      wait: async () => void rows.set(3, state({ raw: 'r1' })),
    });
    expect(submitted).toEqual([]);
    expect(last.counts.danger).toBe(2);
    expect(last.stop[0]).toContain('--max-danger=1');
  });
});

describe('the submit pace', () => {
  afterEach(() => vi.useRealTimers());

  it('starts files 60s/rate apart across batches, with no slot spent on an empty one', async () => {
    vi.useFakeTimers();
    const slot = startSlots(6);
    const starts: number[] = [];
    const run = (async () => {
      for (const batch of [
        [1, 2, 3, 4, 5],
        [6, 7, 8, 9, 10],
        [11, 12, 13, 14, 15],
      ])
        await submitPaced(batch, 5, slot, async () => void starts.push(Date.now()));
    })();
    await vi.runAllTimersAsync();
    await run;
    expect(starts).toHaveLength(15);
    // 15 files at 6 a minute: 14 gaps of 10s.
    expect(starts[14] - starts[0]).toBe(14 * 10_000);
  });
});
