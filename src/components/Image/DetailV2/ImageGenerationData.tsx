import { Card, Divider, Text } from '@mantine/core';
import { IconForms } from '@tabler/icons-react';
import { CollapsibleCard } from '~/components/Image/DetailV2/CollapsibleCard';
import { ImageMeta } from '~/components/Image/DetailV2/ImageMeta';
import { ImageResources } from '~/components/Image/DetailV2/ImageResources';
import { GenerationDataSignIn } from '~/components/Image/DetailV2/GenerationDataSignIn';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { GENERATION_DATA_CARD_KEY } from '~/components/Image/DetailV2/image-sidebar-storage';
import { useImageGenerationData } from '~/components/Image/DetailV2/useImageGenerationData';
import { CopyAllMetaButton } from '~/components/Image/DetailV2/CopyAllMetaButton';

export function ImageGenerationData({
  imageId,
  rounded = true,
  collapsible = false,
}: {
  imageId: number;
  rounded?: boolean;
  /** On the image detail sidebar, where this is the tallest thing on the page.
   * Off everywhere else, so no other surface gains a fold nobody asked for. */
  collapsible?: boolean;
}) {
  const { data, signInRequired } = useImageGenerationData(imageId);
  const sendSidebarEvent = useImageSidebarEvent();
  const handleToggle = (open: boolean) =>
    sendSidebarEvent('generationData', open ? 'open' : 'close');

  if (signInRequired) {
    const signIn = <GenerationDataSignIn />;
    return collapsible ? (
      <CollapsibleCard
        title="Generation data"
        icon={<IconForms />}
        storageKey={GENERATION_DATA_CARD_KEY}
        rounded={rounded}
        onToggle={handleToggle}
      >
        {signIn}
      </CollapsibleCard>
    ) : (
      <Card className={`flex flex-col gap-3 ${rounded ? 'rounded-xl' : 'rounded-none'}`}>
        <Text className="flex items-center gap-2 text-xl font-semibold">
          <IconForms />
          <span>Generation data</span>
        </Text>
        {signIn}
      </Card>
    );
  }

  const { meta, resources } = data ?? {};
  if (!meta && !resources?.length) return null;

  const copyAll = meta && <CopyAllMetaButton meta={meta} card="generationData" />;

  const body = (
    <>
      <ImageResources imageId={imageId} />
      {!!resources?.length && (meta?.prompt || meta?.negativePrompt) && <Divider />}
      <ImageMeta imageId={imageId} />
    </>
  );

  if (collapsible)
    return (
      <CollapsibleCard
        title="Generation data"
        icon={<IconForms />}
        actions={copyAll}
        storageKey={GENERATION_DATA_CARD_KEY}
        rounded={rounded}
        onToggle={handleToggle}
      >
        {body}
      </CollapsibleCard>
    );

  return (
    <Card className={`flex flex-col gap-3 ${rounded ? 'rounded-xl' : 'rounded-none'}`}>
      <div className="flex items-center gap-3">
        <Text className="flex items-center gap-2 text-xl font-semibold">
          <IconForms />
          <span>Generation data</span>
        </Text>
        {copyAll}
      </div>
      {body}
    </Card>
  );
}
