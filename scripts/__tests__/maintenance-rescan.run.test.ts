import { describe, expect, it } from 'vitest';
import {
  exitCode,
  inputProblems,
  parseUnpublished,
  ScanNotStarted,
  didNotStart,
  parseLedger,
  parseResubmit,
  planSends,
} from '../oneoffs/maintenance-rescan.lib';
import { sendRescans } from '../oneoffs/maintenance-rescan.run';

const MINUTE = 60_000;
const files = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i + 1 }));
const refused = Object.assign(new Error('refused'), { code: 'transient', status: 400 });

type Outcome = { result?: string; after?: number; throws?: Error };

/** The run against a scanner whose clock moves only in `sleep`. The ledger outlives a run, as the snapshot file does. */
function scanner(outcome: (id: number) => Outcome) {
  const results = new Map<number, { result: string; at: number }>();
  const lines: string[] = [];
  const submits: number[] = [];
  let clock = 0;
  let failReads = 0;
  let failPrepares = 0;
  let unpublished: string[] = [];

  const run = (
    count: number,
    options: { resubmit?: string; maxFailures?: number; execute?: boolean; reversed?: boolean } = {}
  ) => {
    const ledger = parseLedger(lines.join('\n'));
    const read = (id: number) => {
      const entry = results.get(id);
      return entry && entry.at <= clock ? entry.result : null;
    };
    // The database gives the files in any order.
    const all = options.reversed ? files(count).reverse() : files(count);
    const { pending, again, alreadySent } = planSends(
      all,
      all.map((f) => read(f.id)),
      ledger,
      options.resubmit ? parseResubmit(options.resubmit) : undefined
    );
    return sendRescans(
      {
        pending,
        alreadySent,
        execute: options.execute ?? true,
        maxFailures: options.maxFailures ?? 10,
        maxFlagged: 3,
        resultWaitMs: 30 * MINUTE,
        pollMs: MINUTE,
        readTries: 3,
      },
      {
        unpublished: async () => unpublished,
        readResults: async (ids) => {
          if (failReads > 0) {
            failReads--;
            throw new Error('redis is away');
          }
          return ids.map(read);
        },
        prepare: async ({ id }) => {
          if (failPrepares-- > 0) throw new Error('database is away');
          if (again.has(id)) results.delete(id);
          lines.push(
            JSON.stringify({ fileId: id, row: {}, ...(again.has(id) && { resubmit: true }) })
          );
        },
        submit: async ({ id }) => {
          submits.push(id);
          const { result, after = 0, throws } = outcome(id);
          if (result) results.set(id, { result, at: clock + after });
          if (throws) throw throws;
        },
        recordNotStarted: (fileId, notStarted) =>
          lines.push(JSON.stringify({ fileId, notStarted })),
        sleep: async (ms) => (clock += ms),
        now: () => clock,
        log: () => undefined,
      }
    );
  };
  return {
    run,
    submits,
    lines,
    failNextReads: (count: number) => (failReads = count),
    failNextPrepares: (count: number) => (failPrepares = count),
    unpublish: (why: string) => (unpublished = [why]),
  };
}

describe('the send loop', () => {
  it('sends every file and ends with their results', async () => {
    const { run, submits } = scanner(() => ({ result: 'written', after: 5 * MINUTE }));
    const { stopped, results } = await run(12);
    expect(submits).toHaveLength(12);
    expect(stopped).toBeUndefined();
    expect(results).toEqual({ written: 12 });
  });

  it.each([
    ['fast', { result: 'danger' }],
    ['slow', { result: 'danger', after: 20 * MINUTE }],
    ['timed out, but started', { result: 'danger', after: MINUTE, throws: new Error('timeout') }],
  ])('sends at most one file over the flagged limit when every scan is bad: %s', async (_, o) => {
    const { run, submits } = scanner(() => o);
    const { stopped, results } = await run(12);
    expect(submits).toHaveLength(4);
    expect(stopped).toContain('over --max-flagged=3');
    expect(results).toEqual({ danger: 4 });
  });

  it('sends nothing more after a restart while submits that failed may still be scanning', async () => {
    const { run, submits } = scanner(() => ({ throws: new Error('timeout') }));
    const first = await run(12);
    expect(first.stopped).toContain('4 scans still have no result');
    const second = await run(12);
    expect(submits).toEqual([1, 2, 3, 4]);
    expect(second.stopped).toContain('4 scans still have no result');
  });

  it('does not let a file whose scan never started hold a place', async () => {
    const { run, submits } = scanner((id) =>
      id <= 5 ? { throws: refused } : { result: 'written', after: MINUTE }
    );
    const { stopped, notStarted, results } = await run(12);
    expect(submits).toHaveLength(12);
    expect(stopped).toBeUndefined();
    expect(notStarted.map((f) => f.id)).toEqual([1, 2, 3, 4, 5]);
    expect(results).toEqual({ written: 7 });
  });

  it('stops once scans that did not start pass the failure limit, and a restart tries them again', async () => {
    const { run, submits } = scanner(() => ({ throws: refused }));
    expect((await run(12, { maxFailures: 2 })).stopped).toContain('over --max-failures=2');
    expect(submits).toEqual([1, 2, 3]);
    await run(12, { maxFailures: 2 });
    expect(submits).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('goes on after a read error, and gives up when the errors last', async () => {
    const away = scanner(() => ({ result: 'written' }));
    away.failNextReads(2);
    expect((await away.run(3)).results).toEqual({ written: 3 });
    away.failNextReads(3);
    await expect(away.run(3)).rejects.toThrow('redis is away');
  });

  it('waits for the scans still running before it reports a stop', async () => {
    const { run } = scanner((id) =>
      id <= 2
        ? { result: 'danger+minor', after: 5 * MINUTE }
        : { result: 'written', after: 10 * MINUTE }
    );
    const { stopped, results } = await run(12);
    expect(stopped).toContain('over --max-flagged=3');
    expect(results).toEqual({ danger: 2, 'minor-flagged': 2, written: 2 });
  });

  it('sends nothing when something in the run is unpublished', async () => {
    const { run, submits, unpublish } = scanner(() => ({ result: 'written' }));
    unpublish('version 1 is Draft');
    expect((await run(3)).stopped).toContain('version 1 is Draft');
    expect(submits).toEqual([]);
  });

  it('sends a listed file again once, on its new result alone', async () => {
    let result = 'danger';
    const { run, submits } = scanner(() => ({ result, after: MINUTE }));
    await run(4);
    result = 'written';
    const again = await run(4, { resubmit: '[1,2,3,4]' });
    expect(again.results).toEqual({ written: 4 });
    expect(again.stopped).toBeUndefined();
    await run(4, { resubmit: '[1,2,3,4]' });
    expect(submits).toHaveLength(8);
  });
});

describe('the end of a run', () => {
  it.each([1, 3])('reports %i scans that never answer', async (silent) => {
    const { run } = scanner((id) => (id <= silent ? {} : { result: 'written' }));
    const { stopped, results } = await run(4);
    expect(stopped).toContain(`${silent} scans still have no result after 30 minutes`);
    expect(results['in-flight']).toBe(silent);
  });

  it('reports a limit passed only by the last results', async () => {
    const { run } = scanner(() => ({ result: 'danger', after: MINUTE }));
    expect((await run(4)).stopped).toContain('over --max-flagged=3');
  });

  it('reports an unpublished file also when nothing is left to send', async () => {
    const { run, unpublish } = scanner(() => ({ result: 'written' }));
    await run(2);
    unpublish('version 1 is Draft');
    expect((await run(2)).stopped).toContain('version 1 is Draft');
  });

  it('goes on when the snapshot of a file fails once', async () => {
    const { run, failNextPrepares } = scanner(() => ({ result: 'written' }));
    failNextPrepares(1);
    expect((await run(2)).results).toEqual({ written: 2 });
  });

  it('sends nothing on a dry run', async () => {
    const { run, submits, lines } = scanner(() => ({ result: 'written' }));
    await run(3, { execute: false });
    expect([submits, lines]).toEqual([[], []]);
  });

  it('holds the flagged limit over all files when some are sent again', async () => {
    const { run, submits } = scanner(() => ({ result: 'danger', after: MINUTE }));
    await run(12);
    const second = await run(12, { resubmit: '[1,2,3,4]', reversed: true });
    expect(new Set(submits)).toEqual(new Set([1, 2, 3, 4]));
    expect(second.results).toEqual({ danger: 4 });
    expect((await run(12)).stopped).toContain('over --max-flagged=3');
    expect(new Set(submits).size).toBe(4);
  });

  it.each([
    ['every scan gave a verdict', { results: { written: 2, danger: 1 } }, 0],
    ['nothing was sent and nothing was left', { results: {} }, 0],
    ['it stopped', { stopped: 'limit', results: { written: 1 } }, 2],
    ['a scan did not start', { notStarted: [{}], results: { written: 1 } }, 2],
    ['a scan failed', { results: { written: 1, failed: 1 } }, 2],
    ['a result was dropped for its hash', { results: { mismatch: 1 } }, 2],
    ['a result was dropped for its url', { results: { 'url-changed': 1 } }, 2],
    ['a scan is still running', { results: { 'in-flight': 1 } }, 2],
  ])('when %s, exits %o as %i', (_, run, code) => {
    expect(exitCode({ notStarted: [], ...run })).toBe(code);
  });
});

describe('an input that cannot be sent whole', () => {
  const none = {
    unread: 0,
    notFound: 0,
    ineligible: {},
    officialMatches: [],
    earlier: {},
    resubmitUnknown: [],
  };

  it('has no problems when every file can be sent', () => {
    expect(inputProblems(none)).toEqual([]);
  });

  it.each([
    [{ unread: 1 }, '1 files the hash step could not read'],
    [{ notFound: 2 }, '2 files matching no row'],
    [{ ineligible: { 'not a Model file': 12 } }, '12 files left out: not a Model file'],
    [{ officialMatches: [7] }, 'official file: 7'],
    [{ earlier: { 5: 'failed' } }, '{"5":"failed"}'],
    [{ resubmitUnknown: [9] }, '--resubmit ids not in the run: 9'],
  ])('names %o', (found, text) => {
    expect(inputProblems({ ...none, ...found }).join()).toContain(text);
  });

  it('refuses a list of ids that is something else', () => {
    for (const text of ['{"fileIds":[1]}', '[null]', '["1"]', '[0]', '"all"']) {
      expect(() => parseResubmit(text)).toThrow('resubmit file');
      expect(() => parseUnpublished(text)).toThrow('unpublished file');
    }
  });
});

describe('what a restart takes from the snapshot file', () => {
  const line = (entry: object) => JSON.stringify({ fileId: 1, ...entry });

  it('counts a snapshot line as sent, also without a submittedAt line', () => {
    expect([...parseLedger(line({ row: {} })).sent]).toEqual([1]);
    expect([
      ...parseLedger([line({ row: {} }), line({ submittedAt: 'x' })].join('\n')).sent,
    ]).toEqual([1]);
  });

  it('takes a notStarted line back, until the file is sent again', () => {
    const lines = [line({ row: {} }), line({ notStarted: 'refused' })];
    expect([...parseLedger(lines.join('\n')).sent]).toEqual([]);
    expect([...parseLedger([...lines, line({ row: {} })].join('\n')).sent]).toEqual([1]);
  });

  it('may resend a listed file whose second submit did not start', () => {
    const lines = [line({ row: {}, resubmit: true }), line({ notStarted: 'refused' })];
    expect([...parseLedger(lines.join('\n')).resubmitted]).toEqual([]);
  });
});

describe('which files are sent', () => {
  it('names a result of another run instead of passing over the file', () => {
    const plan = planSends(files(3), ['failed', null, 'written'], parseLedger('{"fileId":3}'));
    expect(plan.earlier).toEqual({ 1: 'failed' });
    expect(plan.pending).toEqual([{ id: 2 }]);
  });

  it('sends it again when --resubmit lists it', () => {
    const plan = planSends(files(1), ['failed'], parseLedger(''), parseResubmit('[1]'));
    expect(plan.earlier).toEqual({});
    expect(plan.pending).toEqual([{ id: 1 }]);
  });
});

describe('whether a failed submit started a scan', () => {
  it.each([
    ['the file is absent', { code: 'not-found' }, true],
    ['a file held back before its submit', new ScanNotStarted('gone'), true],
    ['a refused request', { code: 'transient', status: 429 }, true],
    ['a server error', { code: 'transient', status: 502 }, false],
    ['a request timeout', { code: 'transient', status: 408 }, false],
    ['no answer', { code: 'transient' }, false],
    ['a database error after the submit', new Error('connection closed'), false],
  ])('%s', (_, error, surelyNot) => {
    expect(didNotStart(error)).toBe(surelyNot);
  });
});
