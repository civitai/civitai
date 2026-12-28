import { Button, FileButton, Group, Modal, Stack, Text, UnstyledButton } from '@mantine/core';
import { IconSparkles } from '@tabler/icons-react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { openArticleReframeModal } from '~/components/Article/ArticleReframeModal';
import { aspectRatioMap } from '~/components/CardTemplates/AspectRatioCard';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { MatureRestrictedBadge } from '~/components/Image/MatureRestrictedBadge/MatureRestrictedBadge';
import { InputSimpleImageUpload } from '~/libs/form/inputs/InputSimpleImageUpload';
import { constants } from '~/server/common/constants';
import type { ImageSchema } from '~/server/schema/image.schema';
import { IMAGE_MIME_TYPE } from '~/shared/constants/mime-types';
import { getReframeRefusal, type ArticleReframeTarget } from '~/shared/utils/article-reframe';
import { MediaType } from '~/shared/utils/prisma/enums';

type ImageValue = { id?: number; url: string; nsfwLevel?: number | null } | null | undefined;

const { bannerImageWidth, bannerImageHeight } = constants.article;

/** The cover and the banner, each of which can be made from the other. */
export function ArticleImageFields({
  cover,
  banner,
  withBanner,
  coverRestricted,
  bannerRestricted,
  onKeep,
}: {
  cover: ImageValue;
  banner: ImageValue;
  withBanner: boolean;
  coverRestricted?: boolean | null;
  bannerRestricted?: boolean | null;
  onKeep: (target: ArticleReframeTarget, image: ImageSchema) => void;
}) {
  const reframe = (target: ArticleReframeTarget, verb: 'Make one' | 'Remake') => {
    const source = target === 'banner' ? cover : banner;
    // Only a saved image can be reframed.
    if (!withBanner || !source?.id) return undefined;
    const { id, url } = source;
    const refusal = getReframeRefusal(target, source);
    if (refusal)
      return (
        <Text size="xs" c="dimmed">
          {refusal}
        </Text>
      );
    return (
      <Button
        size="compact-sm"
        variant="subtle"
        leftSection={<IconSparkles size={14} />}
        onClick={() =>
          openArticleReframeModal({
            source: { id, url },
            target,
            onKeep: (image) => onKeep(target, image),
          })
        }
      >
        {verb} from the {target === 'banner' ? 'cover' : 'banner'}
      </Button>
    );
  };

  return (
    <>
      <Text size="sm" fw={600}>
        {withBanner ? 'Images' : 'Image'}
      </Text>
      <div>
        <InputSimpleImageUpload
          name="coverImage"
          label="Cover"
          description={
            cover
              ? 'On feed cards.'
              : 'On feed cards. Portrait 7:9, e.g. 1400 x 1800, cropped from the top.'
          }
          cardCrop={aspectRatioMap.portrait}
          dropLabel="Drop an image or browse"
          emptyAction={reframe('cover', 'Make one')}
          renderPreview={({ preview, url, replace, remove }) => (
            <Stack gap={4} mt={5} align="flex-start">
              <Group gap="sm" wrap="nowrap" align="flex-start">
                <div className="w-28 shrink-0">
                  <FullSizeButton name="cover" url={url}>
                    {preview}
                  </FullSizeButton>
                </div>
                <Stack gap={4} align="flex-start" className="min-w-0">
                  <Text size="xs" c="dimmed">
                    Portrait 7:9, cropped from the top
                  </Text>
                  <ReplaceAndRemove name="cover" replace={replace} remove={remove} />
                </Stack>
              </Group>
              {reframe('cover', 'Remake')}
            </Stack>
          )}
          // An upload has no rating until it is saved and scanned.
          withNsfwLevel={!!cover?.id}
          ratingClickable
          withAsterisk={!withBanner}
        />
        <MatureRestrictedBadge restricted={coverRestricted} />
      </div>
      {withBanner && (
        <div>
          <InputSimpleImageUpload
            name="bannerImage"
            label="Banner"
            description="Across the top of the article page. Wide 4:1, e.g. 2400 x 600."
            aspectRatio={bannerImageHeight / bannerImageWidth}
            dropLabel="Drop an image or browse"
            emptyAction={reframe('banner', 'Make one')}
            renderPreview={({ preview, url, replace, remove }) => (
              <Stack gap={4} mt={5}>
                <FullSizeButton name="banner" url={url}>
                  {preview}
                </FullSizeButton>
                <Group gap={4}>
                  <ReplaceAndRemove name="banner" replace={replace} remove={remove} />
                  {reframe('banner', 'Remake')}
                </Group>
              </Stack>
            )}
            withNsfwLevel={!!banner?.id}
            ratingClickable
          />
          <MatureRestrictedBadge restricted={bannerRestricted} />
        </div>
      )}
      {withBanner && (
        <Text size="xs" c="dimmed">
          You need at least one of the two. Cards use the banner when there is no cover.
        </Text>
      )}
    </>
  );
}

function ReplaceAndRemove({
  name,
  replace,
  remove,
}: {
  name: string;
  replace: (file: File) => void;
  remove: () => void;
}) {
  return (
    <>
      <FileButton accept={IMAGE_MIME_TYPE.join(',')} onChange={(file) => file && replace(file)}>
        {(props) => (
          <Button {...props} size="compact-sm" variant="default" aria-label={`Replace ${name}`}>
            Replace
          </Button>
        )}
      </FileButton>
      <Button
        size="compact-sm"
        variant="subtle"
        color="red"
        aria-label={`Remove ${name}`}
        onClick={remove}
      >
        Remove
      </Button>
    </>
  );
}

function FullSizeButton({
  name,
  url,
  children,
}: {
  name: string;
  url: string;
  children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <div className="relative">
      {children}
      {/* Beside the preview, not around it: the rating badge in it is a button of its own. */}
      <UnstyledButton
        className="absolute inset-0 cursor-zoom-in"
        aria-label={`View ${name} full size`}
        onClick={() => setOpened(true)}
      />
      <Modal opened={opened} onClose={() => setOpened(false)} size="auto" title={`Article ${name}`}>
        <EdgeMedia
          src={url}
          type={MediaType.image}
          original
          alt={`Article ${name}`}
          className="mx-auto max-h-[80vh] max-w-full object-contain"
        />
      </Modal>
    </div>
  );
}
