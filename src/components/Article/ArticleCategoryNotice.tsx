import { Text } from '@mantine/core';
import { titleCase } from '~/utils/string-helpers';

/** Tells an author their pick is not the category the article is listed under. */
export function ArticleCategoryNotice({
  systemCategory,
  pickedId,
}: {
  systemCategory?: { id: number; name: string } | null;
  pickedId?: number;
}) {
  if (!systemCategory || systemCategory.id === pickedId) return null;
  return (
    <Text size="xs" c="dimmed" mt={4}>
      This article is listed under <b>{titleCase(systemCategory.name)}</b>, the category readers
      see. Civitai assigns it based on the content, so it can differ from your pick.
    </Text>
  );
}
