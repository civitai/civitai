import { quoteMeiliValue } from '~/components/Search/meili-filter';
import { buildMinorExclusionFilter } from '~/components/Search/search-filters';
import type { SearchIndexKey } from '~/components/Search/search.types';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { Availability } from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';

type Viewer = { id?: number; username?: string | null; isModerator?: boolean | null } | null;

export function buildAutocompleteBaseFilters({
  targetIndex,
  addons,
  currentUser,
}: {
  targetIndex: SearchIndexKey;
  addons: { disablePoi?: boolean; disableMinor?: boolean };
  currentUser?: Viewer;
}) {
  const isModels = targetIndex === 'models';
  const isImages = targetIndex === 'images';
  const supportsPoi = ['models', 'images'].includes(targetIndex);

  return [
    isModels && supportsPoi && addons.disablePoi
      ? `poi != true${currentUser?.id ? ` OR user.id = ${currentUser?.id}` : ''}`
      : null,
    isImages && supportsPoi && addons.disablePoi
      ? `poi != true${
          currentUser?.username
            ? ` OR user.username = ${quoteMeiliValue(currentUser.username)}`
            : ''
        }`
      : null,
    buildMinorExclusionFilter({ targetIndex, addons, currentUser }),
    isModels && !currentUser?.isModerator
      ? `availability != ${Availability.Private}${
          currentUser?.id ? ` OR user.id = ${currentUser?.id}` : ''
        }`
      : null,
  ].filter(isDefined);
}

export const SEARCH_TARGETS = [
  { value: 'models', label: 'Models' },
  { value: 'images', label: 'Images' },
  { value: 'articles', label: 'Articles' },
  { value: 'users', label: 'Users' },
  { value: 'collections', label: 'Collections' },
  { value: 'bounties', label: 'Bounties' },
  { value: 'tools', label: 'Tools' },
  { value: 'comics', label: 'Comics' },
  { value: 'songs', label: 'Songs' },
  { value: 'model3d', label: '3D Models' },
] as const;

/** The targets the header search's category picker offers: every target, narrowed by feature flag. */
export function offeredSearchTargets(
  features: Partial<
    Pick<
      FeatureAccess,
      'bounties' | 'articles' | 'toolSearch' | 'comicSearch' | 'music' | 'semanticModel3DSearch'
    >
  >,
  imageSearchOn: boolean
) {
  return SEARCH_TARGETS.filter(
    ({ value }) =>
      (imageSearchOn ? true : value !== 'images') &&
      (features.bounties ? true : value !== 'bounties') &&
      (features.articles ? true : value !== 'articles') &&
      (features.toolSearch ? true : value !== 'tools') &&
      (features.comicSearch ? true : value !== 'comics') &&
      (features.music ? true : value !== 'songs') &&
      (features.semanticModel3DSearch ? true : value !== 'model3d')
  );
}
