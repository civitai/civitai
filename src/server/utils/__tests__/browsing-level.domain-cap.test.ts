import { describe, expect, it } from 'vitest';
import { NsfwLevel } from '~/server/common/enums';
import { VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import {
  clampToDomainCap,
  domainBrowsingLevelCap,
  getRequestBrowsingLevel,
  requestDomainBrowsingLevelCap,
} from '~/server/utils/browsing-level';
import {
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

describe('domainBrowsingLevelCap', () => {
  it('holds signed-out viewers to PG, SFW-domain viewers to PG/PG-13, and caps no one else', () => {
    expect(domainBrowsingLevelCap({ isAuthorized: false, canViewNsfw: true })).toBe(
      publicBrowsingLevelsFlag
    );
    // The default audience on the SFW domain: signed out there is PG, not PG/PG-13.
    expect(domainBrowsingLevelCap({ isAuthorized: false, canViewNsfw: false })).toBe(
      publicBrowsingLevelsFlag
    );
    expect(domainBrowsingLevelCap({ isAuthorized: true, canViewNsfw: false })).toBe(
      sfwBrowsingLevelsFlag
    );
    expect(domainBrowsingLevelCap({ isAuthorized: true, canViewNsfw: true })).toBeUndefined();
  });
});

describe('requestDomainBrowsingLevelCap', () => {
  type CapCtx = Parameters<typeof requestDomainBrowsingLevelCap>[0];
  const signedInMature = (headers: Record<string, string>) =>
    ({
      user: { id: 1 },
      features: { canViewNsfw: true },
      req: { headers },
    } as unknown as CapCtx);

  it('caps a request with no Host at PG, even signed in where mature content is allowed', () => {
    expect(requestDomainBrowsingLevelCap(signedInMature({}))).toBe(publicBrowsingLevelsFlag);
    expect(
      requestDomainBrowsingLevelCap({ ...signedInMature({}), req: undefined } as unknown as CapCtx)
    ).toBe(publicBrowsingLevelsFlag);
  });

  it('caps a verified crawler with no Host at PG', () => {
    const crawler = {
      user: undefined,
      features: { canViewNsfw: true },
      req: { headers: { [VERIFIED_BOT_HEADER]: 'googlebot' } },
    } as unknown as CapCtx;
    expect(requestDomainBrowsingLevelCap(crawler)).toBe(publicBrowsingLevelsFlag);
  });

  it('caps nothing for the same viewer once the request names its host', () => {
    expect(requestDomainBrowsingLevelCap(signedInMature({ host: 'civitai.red' }))).toBeUndefined();
  });
});

describe('getRequestBrowsingLevel', () => {
  type LevelCtx = Parameters<typeof getRequestBrowsingLevel>[0];
  // PG|R|X: equal to no shared flag constant, so a saved level served is visible as itself.
  const saved = NsfwLevel.PG | NsfwLevel.R | NsfwLevel.X;
  const signedInMature = (req: LevelCtx['req']) =>
    ({
      user: { id: 1, showNsfw: true, browsingLevel: saved },
      features: { canViewNsfw: true },
      req,
    } as unknown as LevelCtx);

  it("gives a signed-in request with no Host PG, not the viewer's saved level", () => {
    expect(getRequestBrowsingLevel(signedInMature({ headers: {} }))).toBe(publicBrowsingLevelsFlag);
  });

  it('gives a call with no req PG', () => {
    expect(getRequestBrowsingLevel(signedInMature(undefined))).toBe(publicBrowsingLevelsFlag);
  });

  it('serves the saved level once the request names its host', () => {
    expect(getRequestBrowsingLevel(signedInMature({ headers: { host: 'civitai.red' } }))).toBe(
      saved
    );
  });
});

describe('clampToDomainCap', () => {
  it('keeps what the cap allows, and gives the cap for nothing in common or nothing asked', () => {
    expect(clampToDomainCap(NsfwLevel.PG | NsfwLevel.R, sfwBrowsingLevelsFlag)).toBe(NsfwLevel.PG);
    expect(clampToDomainCap(NsfwLevel.R, sfwBrowsingLevelsFlag)).toBe(sfwBrowsingLevelsFlag);
    expect(clampToDomainCap(undefined, publicBrowsingLevelsFlag)).toBe(publicBrowsingLevelsFlag);
  });
});
