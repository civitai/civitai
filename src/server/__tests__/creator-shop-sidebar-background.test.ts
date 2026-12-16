import { describe, expect, it } from 'vitest';
import {
  cosmeticImageRequirements,
  isCreatorCosmeticType,
} from '~/server/schema/creator-shop.schema';
import { assertCosmeticTypeEnabled } from '~/server/services/creator-shop-type-gate';
import { buildCosmeticData } from '~/server/services/creator-shop.data';
import { CosmeticType, MediaType } from '~/shared/utils/prisma/enums';

/** Creators can submit sidebar backgrounds, only with the profile redesign on. */
describe('creator-submitted sidebar backgrounds', () => {
  it('are a creator type, needing art at least 640×480 with no transparency', () => {
    expect(isCreatorCosmeticType(CosmeticType.SidebarBackground)).toBe(true);
    expect(cosmeticImageRequirements(CosmeticType.SidebarBackground)).toEqual({
      kind: 'atLeast',
      width: 640,
      height: 480,
      requireTransparency: false,
    });
  });

  it('store the image the sidebar renders, and whether it is animated', () => {
    expect(buildCosmeticData(CosmeticType.SidebarBackground, 'cf-image-id', true)).toEqual({
      url: 'cf-image-id',
      type: MediaType.image,
      animated: true,
    });
    expect(buildCosmeticData(CosmeticType.SidebarBackground, 'cf-image-id', false)).toEqual({
      url: 'cf-image-id',
      type: MediaType.image,
      animated: false,
    });
  });

  it('are refused without the profile redesign, and allowed with it', () => {
    const off = { stickers: true, profileRedesign: false };
    expect(() => assertCosmeticTypeEnabled(off, CosmeticType.SidebarBackground)).toThrow(
      /Sidebar backgrounds are not available/
    );
    expect(() => assertCosmeticTypeEnabled(off, CosmeticType.ProfileBackground)).not.toThrow();
    expect(() =>
      assertCosmeticTypeEnabled({ ...off, profileRedesign: true }, CosmeticType.SidebarBackground)
    ).not.toThrow();
  });
});
