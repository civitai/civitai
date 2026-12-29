import {
  Badge,
  Divider,
  Group,
  Modal,
  SegmentedControl,
  Stack,
  Text,
  Title,
  useComputedColorScheme,
} from '@mantine/core';
import { generateJSON } from '@tiptap/html';
import type { MouseEvent } from 'react';
import { useMemo, useState } from 'react';
import { ArticleCover } from '~/components/Article/ArticleCover';
import { ArticleBanner } from '~/components/Article/Detail/ArticleBanner';
import { ArticleDetailLayout } from '~/components/Article/Detail/ArticleDetailLayout';
import { Sidebar } from '~/components/Article/Detail/Sidebar';
import { OfficialArticleBadge } from '~/components/Article/OfficialArticleBadge';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import articleBodyClasses from '~/components/RichTextEditor/ArticleBody.module.scss';
import { RenderRichText } from '~/components/RichTextEditor/RenderRichText';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useIsMobile } from '~/hooks/useIsMobile';
import { FixedFeatureFlagsProvider, useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { NsfwLevel } from '~/server/common/enums';
import type { ImageSchema } from '~/server/schema/image.schema';
import type { ArticleGetAllRecord, ArticleGetById } from '~/server/services/article.service';
import { tiptapExtensions } from '~/shared/tiptap/extensions';
import { isRestrictedImage } from '~/shared/utils/restricted-image';
import { ArticleStatus, MediaType } from '~/shared/utils/prisma/enums';
import { formatDate } from '~/utils/date-helpers';
import {
  ARTICLE_BODY_SANITIZE_OPTIONS,
  boundTextStyleMarks,
  sanitizeHtml,
} from '~/utils/html-sanitize-helpers';

type Image = NonNullable<ArticleGetById['coverImage']>;
type Attachment = ArticleGetById['attachments'][number];
type DraftImage = Pick<ImageSchema, 'id' | 'url' | 'name'>;

/** The edit form's values, with the saved article when there is one. */
export type ArticlePreviewDraft = {
  article?: ArticleGetById;
  author?: { id: number; username?: string | null; image?: string | null } | null;
  title: string;
  content: string;
  coverImage?: DraftImage | null;
  bannerImage?: DraftImage | null;
  category?: string;
  tags: string[];
  attachments: Partial<Attachment>[];
  isOfficial: boolean;
};

/**
 * The image in the form as readers get it: the saved one while it is still selected, unless it is
 * restricted, which only its owner and moderators see. Else the new upload, not rated yet.
 */
function shownImage(image: DraftImage | null | undefined, saved: Image | null | undefined) {
  if (!image?.url) return undefined;
  if (saved && image.url === saved.url) return isRestrictedImage(saved) ? undefined : saved;
  return {
    id: image.id ?? 0,
    url: image.url,
    name: image.name ?? null,
    type: MediaType.image,
    nsfwLevel: NsfwLevel.PG,
    metadata: null,
    hash: null,
  } as unknown as Image;
}

function isReveal(target: Element) {
  const control = target.closest('button, [role="button"], video, audio');
  return (
    !!control &&
    (control.matches(
      'video, audio, .mantine-Accordion-control, [data-type="spoiler"], [data-type="spoiler"] > button, [aria-label="Show content"], [aria-label="Hide content"]'
    ) ||
      control.textContent?.trim() === 'Show')
  );
}

type View = 'desktop' | 'phone' | 'card';

export function ArticlePreviewModal({ draft }: { draft: ArticlePreviewDraft }) {
  const dialog = useDialogContext();
  const features = useFeatureFlags();
  const small = useIsMobile({ type: 'media' });
  const [view, setView] = useState<View>(small ? 'phone' : 'desktop');

  // Links would leave the page and lose what is not saved, and buttons such as Follow or a reaction
  // would really act. Only what reveals or unfolds content works; contents links scroll.
  const holdClicks = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    const link = target.closest('a');
    if (!link && isReveal(target)) return;
    event.preventDefault();
    event.stopPropagation();
    const hash = link?.getAttribute('href')?.match(/^#(.+)/)?.[1];
    if (hash)
      event.currentTarget
        .querySelector(`#${CSS.escape(hash)}`)
        ?.scrollIntoView({ behavior: 'smooth' });
  };

  return (
    <Modal
      {...dialog}
      fullScreen
      closeButtonProps={{ 'aria-label': 'Close preview' }}
      title={
        <Group gap="md">
          <span>Preview</span>
          <SegmentedControl
            aria-label="Preview as"
            value={view}
            onChange={(value) => setView(value as View)}
            data={[
              ...(small ? [] : [{ value: 'desktop', label: 'Desktop' }]),
              { value: 'phone', label: 'Phone' },
              { value: 'card', label: 'Feed card' },
            ]}
          />
        </Group>
      }
    >
      {/* Looking at your own preview is not a view of anything in it. */}
      <FixedFeatureFlagsProvider
        flags={{ ...features, feedImpressions: false, liveMetrics: false }}
      >
        <Stack gap="md">
          <div onClickCapture={holdClicks}>
            {view === 'card' ? (
              <PreviewCard draft={draft} />
            ) : (
              <ContainerProvider
                key={view}
                containerName="article-preview"
                data-phone-preview={view === 'phone' || undefined}
                className={
                  view === 'phone'
                    ? // Readers on a phone get no contents list; the site hides it by screen width.
                      'mx-auto w-full max-w-[390px] rounded-md border border-solid border-gray-3 py-3 dark:border-dark-4 [&_.mantine-Accordion-item:has([data-toc-list])]:hidden'
                    : undefined
                }
              >
                <PreviewPage draft={draft} />
              </ContainerProvider>
            )}
          </div>
        </Stack>
      </FixedFeatureFlagsProvider>
    </Modal>
  );
}

function PreviewPage({ draft }: { draft: ArticlePreviewDraft }) {
  const { article, author, title, category, tags, attachments, isOfficial } = draft;
  const features = useFeatureFlags();
  const colorScheme = useComputedColorScheme('dark');
  // What a save and then the reader would make of it.
  const content = useMemo(
    () =>
      boundTextStyleMarks(
        generateJSON(sanitizeHtml(draft.content, ARTICLE_BODY_SANITIZE_OPTIONS), tiptapExtensions)
      ),
    [draft.content]
  );
  const articleId = article?.id ?? 0;
  const user = author as ArticleGetById['user'] | null | undefined;
  const banner = shownImage(draft.bannerImage, article?.bannerImage);
  const cover = shownImage(draft.coverImage, article?.coverImage);
  const shownTitle = title || 'Untitled article';

  return (
    <ArticleDetailLayout
      banner={
        banner && (
          <ArticleBanner
            image={banner as NonNullable<ArticleGetById['bannerImage']>}
            articleId={articleId}
            title={shownTitle}
            bare
          />
        )
      }
      header={
        <Stack gap={8} mb="xl">
          <Title order={1} fw="bold" className="break-words">
            {shownTitle}
          </Title>
          <Group gap={8}>
            {user && <UserAvatar user={user} withUsername />}
            <Divider orientation="vertical" />
            <Text c="dimmed" size="sm">
              {article?.publishedAt ? formatDate(article.publishedAt) : 'Draft'}
            </Text>
            {isOfficial && <OfficialArticleBadge />}
            {category && (
              <Badge size="sm" variant="gradient" gradient={{ from: 'cyan', to: 'blue' }}>
                {category}
              </Badge>
            )}
            {tags.map((tag) => (
              <Badge key={tag} color="gray" variant={colorScheme === 'dark' ? 'filled' : undefined}>
                {tag}
              </Badge>
            ))}
          </Group>
        </Stack>
      }
      cover={cover && <ArticleCover image={cover} articleId={articleId} title={shownTitle} />}
      body={
        <ContainerProvider containerName="article-body">
          <article>
            <RenderRichText
              content={content}
              fallbackHtml={draft.content}
              // An image added since the last save has no rating yet, so it shows uncovered.
              imageGuard={{ images: article?.contentImages ?? [], nsfwLevel: NsfwLevel.PG }}
              loopVideos
              className={
                features.articleTypography ? articleBodyClasses.articleBody : '[overflow:clip]'
              }
            />
          </article>
        </ContainerProvider>
      }
      sidebar={
        user && (
          <Sidebar
            articleId={articleId}
            creator={user}
            attachments={attachments.map(
              (file, index) =>
                ({ ...file, id: file.id ?? -index, url: file.url ?? file.name ?? '' } as Attachment)
            )}
          />
        )
      }
      comments={null}
    />
  );
}

function PreviewCard({ draft }: { draft: ArticlePreviewDraft }) {
  const { article, author, title, category, isOfficial } = draft;
  // Cards use the banner when there is no cover.
  const image =
    shownImage(draft.coverImage, article?.coverImage) ??
    shownImage(draft.bannerImage, article?.bannerImage);
  const data = {
    id: article?.id ?? 0,
    title: title || 'Untitled article',
    coverImage: image,
    publishedAt: article?.publishedAt ?? new Date(),
    user: author,
    tags: category ? [{ id: 0, name: category, isCategory: true }] : [],
    status: ArticleStatus.Published,
    nsfwLevel: article?.nsfwLevel ?? 0,
    isOfficial,
    stats: article?.stats,
  } as unknown as ArticleGetAllRecord;

  return (
    // React 18 has no `inert` prop, so it is set as an attribute.
    <div className="mx-auto w-full max-w-80" {...({ inert: '' } as object)}>
      <ArticleCard data={data} priority />
    </div>
  );
}
