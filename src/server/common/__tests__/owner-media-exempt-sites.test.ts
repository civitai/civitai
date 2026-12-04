import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import '~/__tests__/mocks/db.mock';
import { ingestionAfterScanErrorSql, scanKeepsRowSql } from '~/server/common/image-visibility';
import { desiredImageAccess, type ImageAccessFacts } from '~/server/services/cdn-access.service';
import { hidesReactors } from '~/server/services/image-reactors.service';
import { OWNER_MEDIA_EXEMPT_BLOCKS } from '~/shared/utils/image-blocked';

/**
 * Every site that leaves a blocked image with its owner reads `OWNER_MEDIA_EXEMPT_BLOCKS`; none
 * names a reason itself. A reason added to the set must reach the CDN, the reactor list, the scan's
 * keep-row rule and the scan-error ingestion at once. If you are about to hard-code a reason at one
 * of these sites, this suite is the decision that they stay together.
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
  it('🔴 the CDN keeps serving an image blocked for a newly exempt reason', () => {
    expect(desiredImageAccess(facts(ADDED))).not.toBe('deny');
    expect(desiredImageAccess(facts('Moderated'))).toBe('deny');
  });

  it('🔴 the reactor list stays with an image blocked for a newly exempt reason', () => {
    expect(hidesReactors({ ingestion: 'Blocked', blockedFor: ADDED })).toBe(false);
    expect(hidesReactors({ ingestion: 'Blocked', blockedFor: 'Moderated' })).toBe(true);
  });

  it('🔴 the scan keep-row rule and scan-error ingestion exclude every exempt reason', () => {
    for (const sql of [scanKeepsRowSql(), ingestionAfterScanErrorSql()]) {
      expect(sql.values).toEqual(expect.arrayContaining([...exempt]));
    }
  });
});
