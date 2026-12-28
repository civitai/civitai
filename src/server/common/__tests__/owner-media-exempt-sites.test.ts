import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import { BlockedReason } from '~/server/common/enums';
import { ingestionAfterScanErrorSql, scanKeepsRowSql } from '~/server/common/image-visibility';
import { desiredImageAccess, type ImageAccessFacts } from '~/server/services/cdn-access.service';
import { hidesReactors } from '~/server/services/image-reactors.service';
import { OWNER_MEDIA_EXEMPT_BLOCKS } from '~/shared/utils/image-blocked';

/**
 * The four sites that decide whether a blocked image's media stays served to its owner (the CDN,
 * the reactor list, the scan's keep-row rule and the scan-error ingestion) read
 * `OWNER_MEDIA_EXEMPT_BLOCKS`, so a reason added to the set reaches them at once. The purge, rescan
 * and re-verification jobs still name AiNotVerified: they decide that reason's own lifecycle. If
 * you are about to hard-code a reason at one of the four, this suite is the decision that they
 * stay together.
 */
const ADDED = 'ExemptReasonAddedLater';
const exempt = OWNER_MEDIA_EXEMPT_BLOCKS as string[];

beforeAll(() => {
  exempt.push(ADDED);
});
afterAll(() => {
  exempt.splice(exempt.indexOf(ADDED), 1);
});

const facts = (blockedFor: string): ImageAccessFacts =>
  ({
    ownerId: 1,
    ingestion: 'Blocked',
    blockedFor,
    blockedAt: null,
    lastTakedownActivityAt: null,
    held: false,
    keptRow: false,
    post: null,
  } as ImageAccessFacts);

describe('owner-exempt block reasons come from OWNER_MEDIA_EXEMPT_BLOCKS at every site', () => {
  it('the reason the main app writes for the metadata hold is in the shared list', () => {
    expect(exempt).toContain(BlockedReason.AiNotVerified);
  });

  it('🔴 the CDN keeps serving an image blocked for a newly exempt reason', () => {
    expect(desiredImageAccess(facts(ADDED))).not.toBe('deny');
    expect(desiredImageAccess(facts('Moderated'))).toBe('deny');
  });

  it('🔴 the reactor list stays with an image blocked for a newly exempt reason', () => {
    expect(hidesReactors({ ingestion: 'Blocked', blockedFor: ADDED })).toBe(false);
    expect(hidesReactors({ ingestion: 'Blocked', blockedFor: 'Moderated' })).toBe(true);
  });

  it('🔴 the scan keep-row rule and scan-error ingestion exclude every exempt reason', () => {
    for (const sql of [scanKeepsRowSql(), ingestionAfterScanErrorSql({ permanent: false })]) {
      expect(sql.values).toEqual(expect.arrayContaining([...exempt]));
    }
  });
});
