import {
  Accordion,
  SimpleGrid,
  Stack,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { useLocalStorage } from '@mantine/hooks';
import { IconList, IconPaperclip } from '@tabler/icons-react';
import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';

import { AttachmentCard } from '~/components/Article/Detail/AttachmentCard';
import { TableOfContent } from '~/components/Article/Detail/TableOfContent';
import { SmartCreatorCard } from '~/components/CreatorCard/CreatorCard';
import { useHeadingsData } from '~/hooks/useHeadingsData';
import { useIsMobile } from '~/hooks/useIsMobile';
import type { ArticleGetById } from '~/server/services/article.service';
import utilClasses from '~/libs/helpers.module.scss';

export function Sidebar(props: Props) {
  // The contents are read once per mount, and a cached article can swap in without a remount.
  return <SidebarBody key={props.articleId} {...props} />;
}

function SidebarBody({ articleId, attachments, creator, hiddenNotice }: Props) {
  const { nestedHeadings } = useHeadingsData();
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');

  // A new key: the old one holds the 'toc' default it wrote for every reader, not their choice.
  const [storedAccordion, setActiveAccordion] = useLocalStorage<string>({
    key: 'article-active-accordion-v2',
    defaultValue: '',
  });
  // The contents are `hideMobile`, so on a phone they can't be the open item.
  const tocHidden = useIsMobile({ breakpoint: 'xs', type: 'media' });

  const hasAttachments = !!attachments.length;
  const hasHeadings = !!nestedHeadings.length;
  const shown = [hasHeadings && !tocHidden && 'toc', hasAttachments && 'attachments'].filter(
    (item): item is string => !!item
  );
  const activeAccordion = shown.includes(storedAccordion)
    ? storedAccordion
    : hasAttachments
    ? 'attachments'
    : shown[0] ?? null;

  // The sidebar is sticky, so it must fit the visible height or its bottom (the creator card) is
  // unreachable. The contents list is the only part that can give up room, so it gets what's left.
  const asideRef = useRef<HTMLElement>(null);
  const [restHeight, setRestHeight] = useState(0);
  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    const measure = () => {
      const list = aside.querySelector<HTMLElement>('[data-toc-list]');
      setRestHeight(aside.offsetHeight - (list?.offsetHeight ?? 0));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(aside);
    return () => observer.disconnect();
  }, []);

  return (
    <aside
      ref={asideRef}
      style={
        {
          position: 'sticky',
          top: 'calc(var(--header-height) + var(--mantine-spacing-md))',
          // The scroll area already starts below the header, so the sticky `top` counts it twice.
          '--toc-room': `calc(100dvh - 2 * var(--header-height) - var(--footer-height, 0px) - 2 * var(--mantine-spacing-md, 1rem) - ${restHeight}px)`,
        } as CSSProperties
      }
    >
      <Stack>
        {hiddenNotice}
        {(hasAttachments || hasHeadings) && (
          <Accordion
            variant="separated"
            value={activeAccordion}
            onChange={(value) => (value ? setActiveAccordion(value) : undefined)}
            styles={{
              content: { padding: 0 },
              item: {
                overflow: 'hidden',
                borderColor: colorScheme === 'dark' ? theme.colors.dark[4] : theme.colors.gray[3],
                boxShadow: theme.shadows.sm,
              },
              control: {
                padding: theme.spacing.sm,
              },
            }}
          >
            <Stack>
              {!!nestedHeadings.length && (
                <Accordion.Item value="toc" className={utilClasses.hideMobile}>
                  <Accordion.Control icon={<IconList size={20} />}>
                    Table of Contents
                  </Accordion.Control>
                  <Accordion.Panel>
                    <TableOfContent headings={nestedHeadings} />
                  </Accordion.Panel>
                </Accordion.Item>
              )}
              {hasAttachments && (
                <Accordion.Item className="mt-0" value="attachments">
                  <Accordion.Control icon={<IconPaperclip size={20} />}>
                    Attachments
                  </Accordion.Control>
                  <Accordion.Panel>
                    <SimpleGrid cols={1} spacing={2}>
                      {attachments.map((attachment) => (
                        <AttachmentCard key={attachment.id} {...attachment} />
                      ))}
                    </SimpleGrid>
                  </Accordion.Panel>
                </Accordion.Item>
              )}
            </Stack>
          </Accordion>
        )}
        <SmartCreatorCard user={creator} tipBuzzEntityId={articleId} tipBuzzEntityType="Article" />
      </Stack>
    </aside>
  );
}

type Props = {
  articleId: number;
  attachments: ArticleGetById['attachments'];
  creator: ArticleGetById['user'];
  hiddenNotice?: ReactNode;
};
