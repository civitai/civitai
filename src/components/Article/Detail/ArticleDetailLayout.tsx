import { Stack } from '@mantine/core';
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { AdRailSlot } from '~/components/Ads/AdRail';
import { ContainerGrid2 } from '~/components/ContainerGrid/ContainerGrid';
import classes from './ArticleDetailLayout.module.scss';

type Props = {
  /** Set only when the article has a banner a reader may see; it switches to the banner layout. */
  banner?: ReactNode;
  overlay?: ReactNode;
  header: ReactNode;
  /** The card cover. Shown above the body in the original layout only. */
  cover?: ReactNode;
  body: ReactNode;
  sidebar: ReactNode;
  comments: ReactNode;
  /** Reserve a tall ad column at the right when the page area is wide. */
  adRail?: boolean;
};

/**
 * The article page frame. Without a banner it is the original two-column grid with the cover over
 * the body, unchanged for every article written before banners existed. With one, the banner spans
 * the page and the body sits in a reading column with the sidebar sticky beside it.
 */
export function ArticleDetailLayout({
  banner,
  overlay,
  header,
  cover,
  body,
  sidebar,
  comments,
  adRail = false,
}: Props) {
  const rail = adRail && <AdRailSlot className={classes.railSlot} />;
  const withRail = adRail && classes.withRail;

  if (!banner)
    return (
      <div className={clsx(classes.page, withRail)}>
        {overlay}
        {header}
        <div className={clsx(adRail && classes.railRow)}>
          <ContainerGrid2 gutter="xl">
            <ContainerGrid2.Col span={{ base: 12, sm: 8 }}>
              <Stack gap="xs">
                {cover}
                {body}
              </Stack>
            </ContainerGrid2.Col>
            <ContainerGrid2.Col span={{ base: 12, sm: 4 }}>{sidebar}</ContainerGrid2.Col>
          </ContainerGrid2>
          {rail}
        </div>
        {comments}
      </div>
    );

  return (
    <>
      {banner}
      <div className={clsx(classes.page, withRail)}>
        {overlay}
        <div className={clsx(classes.column, withRail)}>
          {header}
          <div className={clsx(classes.row, withRail)}>
            <Stack gap="xs" className={classes.body}>
              {body}
            </Stack>
            <aside className={classes.aside}>{sidebar}</aside>
            {rail}
          </div>
          {comments}
        </div>
      </div>
    </>
  );
}
