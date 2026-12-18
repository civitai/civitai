import { Divider } from '@mantine/core';
import { IconForms } from '@tabler/icons-react';
import { uniqBy } from 'lodash-es';
import { CopyAllMetaButton } from '~/components/Image/DetailV2/CopyAllMetaButton';
import { GenerationDataSignIn } from '~/components/Image/DetailV2/GenerationDataSignIn';
import {
  HOW_MADE_CARD_KEY,
  howMadeDefaultOpen,
} from '~/components/Image/DetailV2/image-sidebar-storage';
import { ImageMeta } from '~/components/Image/DetailV2/ImageMeta';
import { hasImageProcess, ImageProcessBody } from '~/components/Image/DetailV2/ImageProcess';
import { ImageRemixOfBody, useRemixSources } from '~/components/Image/DetailV2/ImageRemixOfDetails';
import { ImageResources } from '~/components/Image/DetailV2/ImageResources';
import { useImageSidebarEvent } from '~/components/Image/DetailV2/ImageSidebarEvents';
import { TabbedCollapsibleCard } from '~/components/Image/DetailV2/TabbedCollapsibleCard';
import { useImageGenerationData } from '~/components/Image/DetailV2/useImageGenerationData';
import { useImageProcessData } from '~/components/Image/DetailV2/useImageProcessData';

/**
 * "How it was made": Generation data, Process and Remixed from in one tabbed card. Each tab is
 * hidden by the rule its old card used, and every reader of generation data here goes through the
 * same hooks, so the page still sends one generation-data request.
 */
export function ImageHowMadeCard({ imageId }: { imageId: number }) {
  const sendSidebarEvent = useImageSidebarEvent();
  const { data, signInRequired } = useImageGenerationData(imageId);
  const { data: process } = useImageProcessData(imageId);
  const remixSources = useRemixSources(imageId);

  const meta = data?.meta;
  const resourceCount = uniqBy(data?.resources ?? [], 'versionId').length;

  return (
    <TabbedCollapsibleCard
      title="How it was made"
      icon={<IconForms />}
      storageKey={HOW_MADE_CARD_KEY}
      defaultOpen={howMadeDefaultOpen()}
      actions={meta && <CopyAllMetaButton meta={meta} card="howMade" />}
      defaultTab="generation-data"
      onToggle={(open) => sendSidebarEvent('howMade', open ? 'open' : 'close')}
      onTabChange={(tab) => sendSidebarEvent('howMade', 'tab', { tab })}
      tabs={[
        {
          // Resources share the first tab: a tab of their own put them a click away.
          value: 'generation-data',
          label: 'Generation data',
          hidden: !signInRequired && !meta && !resourceCount,
          content: signInRequired ? (
            <GenerationDataSignIn />
          ) : (
            <>
              <ImageResources imageId={imageId} />
              {!!resourceCount && (meta?.prompt || meta?.negativePrompt) && <Divider />}
              <ImageMeta imageId={imageId} />
            </>
          ),
        },
        {
          value: 'process',
          label: 'Process',
          hidden: !hasImageProcess(process),
          content: hasImageProcess(process) && <ImageProcessBody data={process} />,
        },
        {
          value: 'remixed-from',
          label: 'Remixed from',
          hidden: !remixSources.length,
          content: <ImageRemixOfBody images={remixSources} />,
        },
      ]}
    />
  );
}
