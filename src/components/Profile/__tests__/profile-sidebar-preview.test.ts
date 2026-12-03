import { describe, expect, test } from 'vitest';
import {
  previewSidebarColor,
  previewSidebarCosmetics,
} from '~/components/Profile/profile-sidebar-preview';

const owned = (id: number, type: string, claimKey: string, equipped = false) => ({
  claimKey,
  equippedAt: equipped ? new Date() : null,
  cosmetic: { id, type },
});

describe('previewSidebarCosmetics', () => {
  const cosmetics = [
    owned(1, 'ProfileDecoration', 'a', true),
    owned(2, 'ProfileDecoration', 'a'),
    owned(2, 'ProfileDecoration', 'b'),
    owned(3, 'NamePlate', 'a', true),
    owned(4, 'SidebarBackground', 'a', true),
  ];

  test('the form picks replace what is equipped, and the rest stays', () => {
    const shown = previewSidebarCosmetics(cosmetics, {
      profileDecoration: { id: 2, claimKey: 'b' },
      badge: null,
      nameplateId: null,
    });
    expect(shown).toEqual([cosmetics[4], cosmetics[2]]);
  });

  test('keeps the equipped ones the form still picks', () => {
    const shown = previewSidebarCosmetics(cosmetics, {
      profileDecoration: { id: 1, claimKey: 'a' },
      badge: null,
      nameplateId: 3,
    });
    expect(shown).toEqual([cosmetics[4], cosmetics[0], cosmetics[3]]);
  });
});

describe('previewSidebarColor', () => {
  const pageTheme = { sidebar: { color: '#111111' }, reactions: { opacity: 80 } };
  const sfwPageTheme = { dark: { color: '#333333' } };

  test('a non-member gets no colour, as the profile draws none for them', () => {
    expect(previewSidebarColor({ isMember: false, green: false, pageTheme, sfwPageTheme })).toBe(
      null
    );
  });

  test("civitai.com's own colours replace them all, sidebar included", () => {
    expect(previewSidebarColor({ isMember: true, green: true, pageTheme, sfwPageTheme })).toBe(
      null
    );
    expect(previewSidebarColor({ isMember: true, green: false, pageTheme, sfwPageTheme })).toBe(
      '#111111'
    );
    expect(
      previewSidebarColor({ isMember: true, green: true, pageTheme, sfwPageTheme: null })
    ).toBe('#111111');
  });
});
