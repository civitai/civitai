import { Input } from '@mantine/core';
import { TagChip, TagPicker } from '~/components/Post/EditV2/EditPostTags';
import { withController } from '~/libs/form/hoc/withController';

type Tag = { id?: number; name: string };

/** The post editor's tag chips over a form value, saved with the article rather than one by one. */
function ArticleTagsInput({
  value,
  onChange,
  filter,
  error,
}: {
  value?: Tag[];
  onChange?: (value: Tag[]) => void;
  /** Refuses names that are not free-form tags, such as categories. */
  filter?: (name: string) => boolean;
  error?: string;
}) {
  const tags = Array.isArray(value) ? value : [];
  return (
    <Input.Wrapper error={error}>
      <div role="group" aria-label="Tags" className="flex flex-wrap items-center gap-2">
        {tags.map((tag) => (
          <TagChip
            key={tag.name}
            name={tag.name}
            onRemove={() => onChange?.(tags.filter((x) => x !== tag))}
          />
        ))}
        <TagPicker
          tags={tags}
          accepts={filter}
          onAdd={(tag) => {
            const name = tag.name.trim().toLowerCase();
            if (!name || tags.some((x) => x.name.toLowerCase() === name)) return;
            if (filter && !filter(name)) return;
            onChange?.([...tags, { id: tag.id, name }]);
          }}
        />
      </div>
    </Input.Wrapper>
  );
}

export const InputArticleTags = withController(ArticleTagsInput);
