import { Loader, TagsInput } from '@mantine/core';
import { eventTagSchema } from '~/server/schema/event-tag.schema';
import { MAX_EVENT_TAGS } from '~/shared/constants/event-tag.constants';
import { showErrorNotification } from '~/utils/notifications';

/**
 * A moderator's event tag list. Hands back only valid, normalised, de-duplicated tags, and refuses
 * the whole change (with a notification) if any tag is malformed. `suggestions` are the existing
 * tags the dropdown filters as you type; anything else typed is added as a new tag.
 */
export function EventTagsInput({
  value,
  onChange,
  loading,
  disabled,
  suggestions = [],
  label = 'Event tags',
}: {
  value: string[];
  onChange: (eventTags: string[]) => void;
  loading?: boolean;
  disabled?: boolean;
  suggestions?: string[];
  label?: string;
}) {
  const handleChange = (values: string[]) => {
    const parsed = values.map((v) => eventTagSchema.safeParse(v));
    const invalid = values.filter((_, i) => !parsed[i].success);
    if (invalid.length) {
      showErrorNotification({
        title: `Invalid ${label.toLowerCase()}`,
        error: new Error(`Use letters, numbers and dashes: ${invalid.join(', ')}`),
      });
      return;
    }
    onChange([...new Set(parsed.flatMap((result) => (result.success ? [result.data] : [])))]);
  };

  return (
    <TagsInput
      aria-label={label}
      placeholder="Type to find or add a tag..."
      value={value}
      onChange={handleChange}
      data={suggestions}
      limit={20}
      maxTags={MAX_EVENT_TAGS}
      splitChars={[',', ' ']}
      acceptValueOnBlur
      disabled={disabled || loading}
      rightSection={loading ? <Loader size="xs" /> : undefined}
    />
  );
}
