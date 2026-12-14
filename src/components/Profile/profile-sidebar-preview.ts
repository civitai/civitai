import type { ProfilePageTheme } from '~/server/schema/user-profile.schema';
import { visiblePageTheme } from '~/server/schema/user-profile.schema';
import { CosmeticType } from '~/shared/utils/prisma/enums';

type OwnedCosmetic = {
  equippedAt?: Date | null;
  claimKey?: string | null;
  cosmetic: { id: number; type: string };
};
type Chosen = { id: number; claimKey?: string } | null | undefined;

/**
 * The picker option matching the form's pick. The picker lists defaults the user doesn't own yet,
 * so the preview reads from it rather than from what the user owns.
 */
export function findPickedOption<T extends { id: number; claimKey?: string | null }>(
  options: T[],
  chosen: Chosen
) {
  if (!chosen) return undefined;
  return options.find((o) => isPick(chosen, o.id, o.claimKey));
}

// A pick without a claim key matches any copy of the cosmetic.
const isPick = (chosen: NonNullable<Chosen>, id: number, claimKey?: string | null) =>
  id === chosen.id && (chosen.claimKey === undefined || claimKey === chosen.claimKey);

/** One owned cosmetic; `claimKey` tells apart two copies of the same cosmetic. */
export function findOwnedCosmetic<T extends OwnedCosmetic>(
  owned: T[],
  type: CosmeticType,
  chosen: Chosen
) {
  if (!chosen) return undefined;
  return owned.find((c) => c.cosmetic.type === type && isPick(chosen, c.cosmetic.id, c.claimKey));
}

const pickedInForm: string[] = [
  CosmeticType.ProfileDecoration,
  CosmeticType.Badge,
  CosmeticType.NamePlate,
];

/** The cosmetics the sidebar would wear with the form's picks: those replace what is equipped. */
export function previewSidebarCosmetics<T extends OwnedCosmetic>(
  owned: T[],
  picks: { profileDecoration: Chosen; badge: Chosen; nameplateId: number | null | undefined }
): T[] {
  const picked = [
    findOwnedCosmetic(owned, CosmeticType.ProfileDecoration, picks.profileDecoration),
    findOwnedCosmetic(owned, CosmeticType.Badge, picks.badge),
    findOwnedCosmetic(
      owned,
      CosmeticType.NamePlate,
      picks.nameplateId == null ? null : { id: picks.nameplateId }
    ),
  ];
  return [
    ...owned.filter((c) => !!c.equippedAt && !pickedInForm.includes(c.cosmetic.type)),
    ...picked.filter((c): c is T => !!c),
  ];
}

/** The sidebar colour the profile would draw: members only, then the domain's theme. */
export function previewSidebarColor({
  isMember,
  green,
  pageTheme,
  sfwPageTheme,
}: {
  isMember: boolean;
  green: boolean;
  pageTheme: ProfilePageTheme | null | undefined;
  sfwPageTheme: ProfilePageTheme | null | undefined;
}) {
  return visiblePageTheme({ isMember, green, pageTheme, sfwPageTheme })?.sidebar?.color ?? null;
}

/** A user wearing only what they have equipped, as their profile draws them. */
export function withEquippedCosmetics<T extends { cosmetics: { equippedAt?: Date | null }[] }>(
  user: T
): T {
  return { ...user, cosmetics: user.cosmetics.filter((c) => !!c.equippedAt) };
}
