import { Container, Divider, Group, Stack, Text, Title } from '@mantine/core';
import { IconEye } from '@tabler/icons-react';
import { useMemo } from 'react';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { ArticleCover } from '~/components/Article/ArticleCover';
import { ArticleBanner } from '~/components/Article/Detail/ArticleBanner';
import { ArticleDetailComments } from '~/components/Article/Detail/ArticleDetailComments';
import { Gated } from '~/components/Gated/Gated';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { RenderRichText } from '~/components/RichTextEditor/RenderRichText';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import type { SharedArticle } from '~/server/services/article-share.service';
import { formatDate } from '~/utils/date-helpers';
import { removeSpoilers } from '~/utils/html-sanitize-helpers';
import { removeTags } from '~/utils/string-helpers';
import { isDefined } from '~/utils/type-guards';

/** The read-only view of a draft opened through its share link. */
export function SharedArticleView({ article }: { article: SharedArticle }) {
  const coverImages = useMemo(
    () => [article.coverImage, article.bannerImage].filter(isDefined),
    [article.coverImage, article.bannerImage]
  );
  const { items } = useApplyHiddenPreferences({ type: 'images', data: coverImages });
  const banner = items.find((item) => item.id === article.bannerImage?.id);
  // A banner takes the cover's place, as on the article page.
  const image = banner ? undefined : items.find((item) => item.id === article.coverImage?.id);

  return (
    <Gated
      contentNsfwLevel={article.nsfwLevel}
      suppressAds
      meta={{
        title: `${article.title} | Draft preview | Civitai`,
        description: removeTags(removeSpoilers(article.content ?? '')).slice(0, 150),
        deIndex: true,
      }}
    >
      {banner && <ArticleBanner image={banner} articleId={article.id} title={article.title} bare />}
      <Container size="md">
        <Stack gap="md" my="xl">
          <AlertWithIcon icon={<IconEye />} color="blue" iconColor="blue" size="lg">
            Draft preview — shared by the author. This article isn&apos;t published.
          </AlertWithIcon>
          <Title order={1}>{article.title}</Title>
          <Group gap={8}>
            <UserAvatar user={article.user} withUsername linkToProfile />
            <Divider orientation="vertical" />
            <Text c="dimmed" size="sm">
              Draft, last edited {formatDate(article.updatedAt)}
            </Text>
          </Group>
          {image && <ArticleCover image={image} articleId={article.id} title={article.title} />}
          {article.contentJson && (
            <article>
              <RenderRichText
                content={article.contentJson}
                fallbackHtml={article.content}
                imageGuard={{ images: article.contentImages, nsfwLevel: article.nsfwLevel }}
                loopVideos
                className="[overflow:clip]"
              />
            </article>
          )}
          <Divider />
          <Text size="sm" c="dimmed">
            Comments you leave are visible to the author and other link holders, and stay on the
            article if it is published.
          </Text>
          <ArticleDetailComments articleId={article.id} userId={article.user.id} />
        </Stack>
      </Container>
    </Gated>
  );
}
