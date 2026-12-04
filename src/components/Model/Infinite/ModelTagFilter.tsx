import { TagMultiPicker } from '~/components/SemanticSearch/TagMultiPicker';
import { MAX_MODEL_FEED_TAGS, modelFeedTagNames } from '~/shared/utils/model-feed-tags';
import { TagTarget } from '~/shared/utils/prisma/enums';

/**
 * The models feed's `?tag=` as a picker. A model must carry every picked tag. The feed filters by
 * tag name, so names that came from the URL stand in under placeholder ids.
 */
export function ModelTagFilter({
  value,
  onChange,
}: {
  value: string | string[] | undefined;
  onChange: (tag: string | string[] | undefined) => void;
}) {
  return (
    <TagMultiPicker
      aria-label="Tag"
      placeholder="Search tags"
      value={modelFeedTagNames({ tag: value }).map((name, i) => ({ id: -(i + 1), name }))}
      // One tag stays a plain `?tag=name`, as links and the category chips write it.
      onChange={(tags) => onChange(tags.length > 1 ? tags.map((t) => t.name) : tags[0]?.name)}
      comboboxProps={{ withinPortal: false }}
      target={TagTarget.Model}
      maxValues={MAX_MODEL_FEED_TAGS}
    />
  );
}
