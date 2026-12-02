import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import { IconArrowRight, IconPencilMinus } from '@tabler/icons-react';
import React, { useMemo } from 'react';
import { ArticleSort } from '~/server/common/enums';
import { useQueryArticles } from '~/components/Article/article.utils';
import { ArticleCard } from '~/components/Cards/ArticleCard';
import { Button, Text } from '@mantine/core';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { ShowcaseGrid, useShowcaseViewAll } from '~/components/Profile/Sections/ShowcaseGrid';
import { useInViewDynamic } from '~/components/IntersectionObserver/IntersectionObserverProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import classes from '~/components/Profile/ProfileSection.module.css';

const MAX_ARTICLES_DISPLAY = 32;
export const PopularArticlesSection = ({ user }: ProfileSectionProps) => {
  const [ref, inView] = useInViewDynamic({ id: 'profile-article-section' });
  // Two rows like the other shelves, so a half-width pair lines up in the redesign's panels.
  const rows = useFeatureFlags().profileRedesign ? 2 : 1;
  const { articles: _articles, isLoading } = useQueryArticles(
    {
      limit: MAX_ARTICLES_DISPLAY + 1,
      username: user.username,
      sort: ArticleSort.MostBookmarks,
    },
    { keepPreviousData: true, enabled: inView }
  );

  const articles = useMemo(() => _articles.slice(0, MAX_ARTICLES_DISPLAY), [_articles]);

  const isNullState = !isLoading && !articles.length;
  const viewAll = useShowcaseViewAll({ rows, itemCount: articles.length });

  if (isNullState && inView) {
    return null;
  }

  return (
    <div
      ref={ref}
      className={isNullState ? undefined : classes.profileSection}
      style={
        {
          '--count': articles.length,
          '--row-count': rows,
        } as React.CSSProperties
      }
    >
      {inView &&
        (isLoading ? (
          <ProfileSectionPreview rowCount={rows} />
        ) : (
          <ProfileSection
            title="Most popular articles"
            icon={<IconPencilMinus />}
            action={
              <Link
                legacyBehavior
                href={`/user/${user.username}/articles?sort=${ArticleSort.Newest}`}
                passHref
              >
                <Button
                  h={34}
                  component="a"
                  variant="subtle"
                  rightSection={<IconArrowRight size={16} />}
                >
                  <Text inherit> View all Articles</Text>
                </Button>
              </Link>
            }
          >
            <ShowcaseGrid itemCount={articles.length} {...viewAll.gridProps}>
              {articles.map((article) => (
                <ArticleCard data={article} aspectRatio="square" key={article.id} />
              ))}
            </ShowcaseGrid>
            {viewAll.toggle}
          </ProfileSection>
        ))}
    </div>
  );
};
