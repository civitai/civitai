import { describe, expect, it } from 'vitest';
import {
  expandVersions,
  idFilter,
  outcomeOf,
  parseFileList,
  pickleStopReasons,
  planRun,
  readLedgerText,
  runRefusals,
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
    ['clean', state({ raw: 'r1' })],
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

  it('reads a failed submit as a failure whatever the row says', () => {
    expect(
      outcomeOf(entry({ acceptedAt: undefined, submitError: 'transient' }), state(), soon, HOUR)
    ).toBe('submit-failed');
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
  const ready = { execute: true, files: 'l.json', hold: 'h.json', ledger: 'l.jsonl' };

  it('starts with every path given and every hold id matched', () => {
    expect(runRefusals({ ...ready, unmatched: { versionIds: [], fileIds: [] } })).toEqual([]);
  });

  it.each(['files', 'hold', 'ledger'] as const)('refuses --execute without --%s', (option) => {
    expect(runRefusals({ ...ready, [option]: undefined })).toEqual([
      `--${option} is required with --execute`,
    ]);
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
