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
    owned(5, 'Badge', 'a', true),
    owned(6, 'Badge', 'a'),
    owned(7, 'SidebarBackground', 'a'),
  ];

  test('the form picks replace what is equipped, and the rest stays', () => {
    const shown = previewSidebarCosmetics(cosmetics, {
      profileDecoration: { id: 2, claimKey: 'b' },
      badge: { id: 6, claimKey: 'a' },
      nameplateId: null,
    });
    expect(shown).toEqual([cosmetics[4], cosmetics[2], cosmetics[6]]);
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
  const sfwWithSidebar = { ...sfwPageTheme, sidebar: { color: '#222222' } };

  // Policy (members-only page colours, civitai.com's own colours): PR #9693 and #10127.
  test("a member's sidebar colour, or civitai.com's own one there", () => {
    expect(previewSidebarColor({ isMember: true, green: false, pageTheme, sfwPageTheme })).toBe(
      '#111111'
    );
    expect(
      previewSidebarColor({ isMember: true, green: true, pageTheme, sfwPageTheme: sfwWithSidebar })
    ).toBe('#222222');
  });

  test('none for a non-member, whatever they saved', () => {
    expect(
      previewSidebarColor({ isMember: false, green: false, pageTheme, sfwPageTheme })
    ).toBeNull();
    expect(
      previewSidebarColor({ isMember: false, green: true, pageTheme, sfwPageTheme: sfwWithSidebar })
    ).toBeNull();
  });
});
