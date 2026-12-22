import { describe, expect, it } from 'vitest';
import {
  countResults,
  ineligibleReason,
  parseAnyType,
  mayStart,
  parseExpected,
  parseHold,
  stopReason,
  unpublishedIn,
  withoutHeldFiles,
} from '../oneoffs/maintenance-rescan.lib';

const SHA = 'a'.repeat(64);

describe('the hold file', () => {
  it('needs both lists, so a misspelt key cannot read as holding nothing', () => {
    expect(() => parseHold('{"versionIds": [1]}')).toThrow('fileIds');
    expect(() => parseHold('{"versionids": [1], "fileIds": []}')).toThrow('versionIds');
  });

  it('drops a held file by id before anything reads it', () => {
    const hold = parseHold('{"versionIds": [], "fileIds": [2]}');
    expect(withoutHeldFiles([{ fileId: 1 }, { fileId: 2 }], hold)).toEqual({
      kept: [{ fileId: 1 }],
      held: 1,
    });
  });

  // The query excludes held versions with `<> ALL(ids)`, which is never true once ids holds a NULL.
  it('refuses a NULL or non-positive id, which would otherwise drop every file of the run', () => {
    expect(() => parseHold('{"versionIds": [null], "fileIds": []}')).toThrow('versionIds');
    expect(() => parseHold('{"versionIds": [0], "fileIds": []}')).toThrow('versionIds');
    expect(() => parseHold('{"versionIds": [], "fileIds": [-1]}')).toThrow('fileIds');
  });
});

describe('the expected hashes', () => {
  it('skips a file the hash step could not read, and a re-read wins', () => {
    const text = [
      JSON.stringify({ fileId: 1, error: 'download answered 500' }),
      JSON.stringify({ fileId: 2, sha256: SHA }),
      JSON.stringify({ fileId: 1, sha256: SHA.toUpperCase() }),
      JSON.stringify({ fileId: 2, error: 'timeout' }),
    ].join('\n');

    expect(parseExpected(text)).toEqual({ expected: [{ fileId: 1, sha256: SHA }], unread: 2 });
  });

  it('refuses a line that is not a SHA256', () => {
    expect(() => parseExpected(JSON.stringify({ fileId: 1, sha256: 'abc' }))).toThrow('sha256');
  });
});

describe('which files are rescanned', () => {
  const lora = {
    id: 1,
    type: 'Model',
    exists: true,
    modelType: 'LORA',
    versionStatus: 'Published',
    modelStatus: 'Published',
  };

  it.each([
    [{ type: 'Training Data' }, 'not a Model file'],
    [{ modelType: 'Checkpoint' }, 'not a LoRA-family model'],
    [{ exists: false }, 'marked missing'],
  ])('leaves out %o', (change, reason) => {
    expect(ineligibleReason({ ...lora, ...change })).toBe(reason);
  });

  it('takes a LoRA, LoCon or DoRA model file', () => {
    for (const modelType of ['LORA', 'LoCon', 'DoRA'])
      expect(ineligibleReason({ ...lora, modelType })).toBeUndefined();
  });

  describe('with an any-type list', () => {
    const anyType = parseAnyType('[1]');

    it.each([
      ['a checkpoint model file', { modelType: 'Checkpoint' }],
      ['an archive', { type: 'Archive' }],
      ['a config', { type: 'Config' }],
    ])('takes %s only when its id is listed', (_, change) => {
      expect(ineligibleReason({ ...lora, ...change })).toBeDefined();
      expect(ineligibleReason({ ...lora, ...change, id: 2 }, anyType)).toBeDefined();
      expect(ineligibleReason({ ...lora, ...change }, anyType)).toBeUndefined();
    });

    it('still leaves out a listed file that is training data or marked missing', () => {
      expect(ineligibleReason({ ...lora, type: 'Training Data' }, anyType)).toBe('training data');
      expect(ineligibleReason({ ...lora, exists: false }, anyType)).toBe('marked missing');
    });

    it('still drops a listed file that is held', () => {
      const rows = [{ fileId: 1 }, { fileId: 3 }];
      expect(withoutHeldFiles(rows, { versionIds: [], fileIds: [1] }).kept).toEqual([
        { fileId: 3 },
      ]);
    });

    it('still stops the run when a listed file is on an unpublished version', () => {
      const file = { ...lora, type: 'Archive', modelVersionId: 5, modelId: 6 };
      expect(ineligibleReason(file, anyType)).toBeUndefined();
      expect(unpublishedIn([{ ...file, versionStatus: 'Draft' }])).toEqual(['version 5 is Draft']);
    });

    it('refuses a list that is not an array of ids', () => {
      for (const text of ['{"fileIds":[1]}', '[null]', '["1"]', '[0]', '"all"'])
        expect(() => parseAnyType(text)).toThrow('any-type file');
    });
  });
});

describe('the stop rule', () => {
  const published = {
    id: 5,
    modelVersionId: 1,
    modelId: 2,
    versionStatus: 'Published',
    modelStatus: 'Published',
  };

  it('stops when a version or model of the run is unpublished', () => {
    const unpublished = unpublishedIn([published, { ...published, versionStatus: 'Unpublished' }]);
    expect(
      stopReason({ unpublished, counts: {}, submitFailures: 0, maxFailures: 10, maxFlagged: 3 })
    ).toContain('version 1 is Unpublished');
  });

  it('stops once mismatches and failures pass the limit, and not before', () => {
    const counts = countResults(['mismatch', 'failed', 'url-changed', 'written', 'danger', null]);
    expect(
      stopReason({ unpublished: [], counts, submitFailures: 1, maxFailures: 4, maxFlagged: 3 })
    ).toBeUndefined();
    expect(
      stopReason({ unpublished: [], counts, submitFailures: 2, maxFailures: 4, maxFlagged: 3 })
    ).toContain('5 mismatches and failures');
  });

  it('stops once Danger, Error and Pending verdicts pass their own limit', () => {
    const counts = countResults(['danger', 'error', 'pending', 'written']);
    const rule = { unpublished: [], counts, submitFailures: 0, maxFailures: 10 };
    expect(stopReason({ ...rule, maxFlagged: 3 })).toBeUndefined();
    expect(stopReason({ ...rule, maxFlagged: 2 })).toContain('3 Danger, Error, Pending');
  });

  // Each minor or POI match flags a creator's model, so a bad hash list must not run on unchecked.
  it('counts minor and POI flags toward the same limit', () => {
    const counts = countResults(['written+minor', 'written+poi', 'written']);
    const rule = { unpublished: [], counts, submitFailures: 0, maxFailures: 10 };
    expect(stopReason({ ...rule, maxFlagged: 2 })).toBeUndefined();
    expect(stopReason({ ...rule, maxFlagged: 1 })).toContain(
      '2 Danger, Error, Pending, minor or POI'
    );
  });

  it('counts the minor and real-person flags a result carries', () => {
    expect(countResults(['written+minor+poi', 'danger+poi'])).toEqual({
      written: 1,
      danger: 1,
      'minor-flagged': 1,
      'poi-flagged': 2,
    });
  });

  it('lets an unpublished version through only for the files listed', () => {
    const unpublished = { ...published, id: 5, versionStatus: 'Unpublished' };
    expect(unpublishedIn([unpublished], new Set([5]))).toEqual([]);
    expect(unpublishedIn([unpublished], new Set([6]))).toEqual(['version 1 is Unpublished']);
  });

  it('counts scans in flight as bad before another may start', () => {
    const rule = { submitFailures: 0, maxFailures: 10, maxFlagged: 3 };
    const start = (results: (string | null)[]) =>
      mayStart({ ...rule, counts: countResults(results) });
    expect(start([null, null, null])).toBe(true);
    expect(start([null, null, null, null])).toBe(false);
    expect(start(['danger', 'error', null, 'written'])).toBe(true);
    expect(start(['danger', 'error', null, null])).toBe(false);
  });

  it('counts failures and scans in flight toward the failure limit too', () => {
    const counts = countResults(['failed', 'mismatch', null]);
    const rule = { counts, maxFailures: 4, maxFlagged: 3 };
    expect(mayStart({ ...rule, submitFailures: 1 })).toBe(true);
    expect(mayStart({ ...rule, submitFailures: 2 })).toBe(false);
  });

  // Every scan comes back bad, as late as it can: only when nothing else may start.
  it('never lets more than one flagged result past the limit', () => {
    for (const maxFlagged of [0, 3]) {
      const results: (string | null)[] = [];
      const rule = { submitFailures: 0, maxFailures: 10, maxFlagged };
      for (let turn = 0; turn < 50; turn++) {
        const counts = countResults(results);
        if (stopReason({ ...rule, counts, unpublished: [] })) break;
        if (mayStart({ ...rule, counts })) results.push(null);
        else results[results.indexOf(null)] = 'danger';
      }
      expect(results.filter((r) => r === 'danger')).toHaveLength(maxFlagged + 1);
      expect(results).toHaveLength(maxFlagged + 1);
    }
  });

  it('counts a file with no recorded result as in flight', () => {
    expect(countResults([null, 'written', null])).toEqual({ 'in-flight': 2, written: 1 });
  });
});
