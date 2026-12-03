import { TagMultiPicker } from '~/components/SemanticSearch/TagMultiPicker';
import { TagTarget } from '~/shared/utils/prisma/enums';

/**
 * The models feed's `?tag=` as a picker. The feed filters by one tag name, so the picker holds one
 * tag, and a name that came from the URL stands in under a placeholder id.
 */
export function ModelTagFilter({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (tag: string | undefined) => void;
}) {
  return (
    <TagMultiPicker
      aria-label="Tag"
      placeholder="Search tags"
      value={value ? [{ id: -1, name: value }] : []}
      onChange={(tags) => onChange(tags[0]?.name)}
      comboboxProps={{ withinPortal: false }}
      target={TagTarget.Model}
      single
    />
  );
}
