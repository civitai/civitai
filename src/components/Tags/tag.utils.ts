import type { TagTarget } from '~/shared/utils/prisma/enums';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { useFeatureFlags } from '~/providers/FeatureFlagsContext';
import { trpc } from '~/utils/trpc';

export function useCategoryTags({ entityType }: { entityType: TagTarget }) {
  // `tag.getCategories` answers every viewer the same, so it is edge-cached for signed-in users
  // too; the viewer's hidden tags are applied below, by `useApplyHiddenPreferences`. It never
  // includes `adminOnly` tags, so viewers with `adminTags` keep the per-viewer `tag.getAll`.
  const { adminTags } = useFeatureFlags();
  const shared = trpc.tag.getCategories.useQuery({ entityType }, { enabled: !adminTags });
  // Sort is deliberately omitted: `tag.getAll` derives it from `entityType` when
  // absent, and sending it explicitly would suppress that default rather than
  // agree with it — the server's ladder is behind `if (!sort)`.
  const admin = trpc.tag.getAll.useQuery(
    {
      entityType: [entityType],
      unlisted: false,
      categories: true,
      limit: 100,
      include: ['nsfwLevel'],
    },
    { enabled: !!adminTags }
  );
  const { data, isLoading } = adminTags ? admin : shared;

  const tags = !data ? undefined : data.items;
  const { items, loadingPreferences } = useApplyHiddenPreferences({ type: 'tags', data: tags });

  return { data: items, isLoading: isLoading || loadingPreferences };
}
