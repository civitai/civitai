import { Button, Group, Stack, Text } from '@mantine/core';
import { EventTagsInput } from '~/components/EventTags/EventTagsInput';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * Moderators only. A tag makes an item findable by the moderator shop searches, and puts a published
 * item in every shop section with that tag (and so on any homepage block showing one) without
 * placing it by hand.
 */
export function ShopItemEventTagsPanel({
  shopItemId,
  onFindTag,
}: {
  shopItemId: number;
  /** Offers each tag as a search for everything else carrying it. */
  onFindTag?: (tag: string) => void;
}) {
  const utils = trpc.useUtils();
  const { data: eventTags = [], isLoading } = trpc.cosmeticShop.getShopItemEventTags.useQuery({
    shopItemId,
  });
  const { data: suggestions = [] } = trpc.cosmeticShop.getEventTagSuggestions.useQuery();
  const setEventTags = trpc.cosmeticShop.setShopItemEventTags.useMutation({
    onSuccess: (saved) => {
      utils.cosmeticShop.getShopItemEventTags.setData({ shopItemId }, saved);
      void utils.cosmeticShop.getEventTagSuggestions.invalidate();
    },
    onError: (error) =>
      showErrorNotification({
        title: 'Could not save tags',
        error: new Error(error.message),
      }),
  });

  return (
    <Stack gap={8}>
      <Text size="sm" fw={600}>
        Tags
      </Text>
      <div>
        <EventTagsInput
          value={eventTags}
          onChange={(next) => setEventTags.mutate({ shopItemId, eventTags: next })}
          loading={setEventTags.isPending}
          disabled={isLoading}
          suggestions={suggestions}
          label="Tags"
        />
      </div>
      {!!onFindTag && eventTags.length > 0 && (
        <Group gap={6}>
          <Text size="xs" c="dimmed">
            Show everything tagged
          </Text>
          {eventTags.map((tag) => (
            <Button
              key={tag}
              size="compact-xs"
              variant="light"
              radius="xl"
              onClick={() => onFindTag(tag)}
            >
              {tag}
            </Button>
          ))}
        </Group>
      )}
      <Text size="xs" c="dimmed">
        Pick an existing tag or type a new one. The moderator shop searches find an item by its
        tags, and once published it shows in every shop section with the same tag, and on the
        homepage blocks that show those sections.
      </Text>
    </Stack>
  );
}
