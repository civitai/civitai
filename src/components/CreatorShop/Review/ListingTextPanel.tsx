import { Anchor, Button, Group, Stack, Text, TextInput, Textarea } from '@mantine/core';
import { useState } from 'react';

/**
 * Name and description of a creator's cosmetic. They live on the `Cosmetic` (what a badge shows on a
 * profile) and on its shop item; `creatorShop.updateItem` writes both and records the edit in the
 * item's history.
 */
export function ListingTextPanel({
  cosmeticName,
  cosmeticDescription,
  listingTitle,
  editable,
  lockedReason,
  saving,
  onSave,
}: {
  cosmeticName: string;
  cosmeticDescription: string | null;
  listingTitle: string;
  editable: boolean;
  lockedReason: string;
  saving: boolean;
  onSave: (changes: { name?: string; description?: string | null }) => void;
}) {
  const [name, setName] = useState(cosmeticName);
  const [description, setDescription] = useState(cosmeticDescription ?? '');
  const nextName = name.trim();
  const nextDescription = description.trim() || null;
  // A products-page edit retitles only the listing, so the two can disagree; saving the name
  // brings them back in line.
  const titleDiffers = listingTitle !== cosmeticName;
  const nameChanged = nextName !== cosmeticName || nextName !== listingTitle;
  const descriptionChanged = nextDescription !== (cosmeticDescription || null);
  const changed = nameChanged || descriptionChanged;
  const edited = name !== cosmeticName || description !== (cosmeticDescription ?? '');

  return (
    <Stack gap={8}>
      <Group gap={8} align="baseline">
        <Text fw={700} className="flex-1">
          Name and description
        </Text>
        {edited && editable && (
          <Anchor
            component="button"
            type="button"
            size="xs"
            underline="always"
            onClick={() => {
              setName(cosmeticName);
              setDescription(cosmeticDescription ?? '');
            }}
          >
            Undo changes
          </Anchor>
        )}
      </Group>
      <TextInput
        size="xs"
        label="Name"
        value={name}
        maxLength={255}
        disabled={!editable}
        error={editable && !nextName ? 'A name is required' : undefined}
        onChange={(e) => setName(e.currentTarget.value)}
      />
      <Textarea
        size="xs"
        label="Description"
        value={description}
        maxLength={1000}
        autosize
        minRows={2}
        disabled={!editable}
        onChange={(e) => setDescription(e.currentTarget.value)}
      />
      {titleDiffers && (
        <Text size="xs" c="dimmed">
          The shop listing is titled “{listingTitle}”. Saving the name sets both.
        </Text>
      )}
      {editable ? (
        <>
          <Button
            size="compact-sm"
            disabled={!changed || !nextName}
            loading={saving}
            onClick={() =>
              onSave({
                ...(nameChanged ? { name: nextName } : {}),
                ...(descriptionChanged ? { description: nextDescription } : {}),
              })
            }
          >
            Save name and description
          </Button>
          <Text size="xs" c="dimmed">
            Changes the name on profiles and in the shop, and is kept in the item&apos;s history. A
            published item stays live.
          </Text>
        </>
      ) : (
        <Text size="xs" c="dimmed">
          {lockedReason}
        </Text>
      )}
    </Stack>
  );
}
