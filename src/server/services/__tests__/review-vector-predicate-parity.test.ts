import { describe, expect, it } from 'vitest';
import * as eventEngine from '../../../../apps/event-engine/src/vector-sync/review-set/predicate';
import { minorRuledSql, notOwnerWrittenSql } from '@civitai/shared/minor-review-activity';

// The event-engine cannot import workspace packages, so its review vector set carries a copy of
// these rules. The two must produce the same SQL.
describe("the event-engine's review vector set ruling SQL", () => {
  it('is the shared moderator-ruling rule', () => {
    expect(eventEngine.rulingSql('ma')).toBe(minorRuledSql('ma'));
  });

  it('is the shared not-owner-written rule', () => {
    expect(eventEngine.notOwnerWrittenSql('ma')).toBe(notOwnerWrittenSql('ma'));
  });
});
