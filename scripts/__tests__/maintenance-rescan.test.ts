import { describe, expect, it } from 'vitest';
import {
  countResults,
  ineligibleReason,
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
});

describe('the stop rule', () => {
  const published = {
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

  it('counts a file with no recorded result as in flight', () => {
    expect(countResults([null, 'written', null])).toEqual({ 'in-flight': 2, written: 1 });
  });
});
