import { Badge, Button } from '@mantine/core';
import type { ReactNode } from 'react';
import { externalLinkAnchorProps } from '~/components/ExternalLinkWarning/externalLinkAnchorProps';
import { SpotlightCover } from '~/components/Landing/SpotlightCover';
import { SpotlightLayout } from '~/components/Landing/SpotlightLayout';
import { NextLink } from '~/components/NextLink/NextLink';
import { useCurrentDomainHref } from '~/hooks/useCurrentDomainHref';
import { useInternalHosts } from '~/hooks/useInternalHosts';
import type {
  SpotlightCardButton,
  SpotlightCardItem,
} from '~/server/schema/landing-spotlight-card.schema';
import { isExternalHref } from '~/utils/external-link';
import { trpc } from '~/utils/trpc';

type Surface = 'Models' | 'Music';

/** A landing page's Featured hero: its live cards, or nothing while they load, when none is live or when the read failed. */
export function SpotlightCardsSection({
  surface,
  priority,
}: {
  surface: Surface;
  /** The first card's cover loads at once and ahead of other images (a server-seeded page). */
  priority?: boolean;
}) {
  const { data } = trpc.landingSpotlight.getCards.useQuery({ surface });
  return <SpotlightCardsView cards={data} priority={priority} />;
}

export function SpotlightCardsView({
  cards,
  play,
  priority,
}: {
  cards: SpotlightCardItem[] | undefined;
  play?: PlayRender;
  priority?: boolean;
}) {
  if (!cards?.length) return null;
  return <SpotlightCards items={cards} play={play} priority={priority} />;
}

/** What sits over the active card's cover, e.g. a Music card's play button; nothing when it returns null. */
type PlayRender = (card: SpotlightCardItem) => ReactNode;

export function SpotlightCards({
  items,
  play,
  priority,
}: {
  items: SpotlightCardItem[];
  play?: PlayRender;
  /** Give the first card's cover on stage `priority`; never the preloaded next cover. */
  priority?: boolean;
}) {
  return (
    <SpotlightLayout
      items={items}
      cover={(card, size) => (
        <StageCover
          card={card}
          preload={size === 'preload'}
          play={play}
          priority={priority && size === 'stage' && card === items[0]}
        />
      )}
      words={(card) => <StageWords card={card} />}
      actions={(card) => <StageActions card={card} />}
      tile={(card) => <StageTile card={card} />}
      thumb={(card) => <SpotlightCover cover={card.cover} alt="" width={96} />}
    />
  );
}

/** A card or button link: a site path on the viewer's domain, or an off-site URL behind the warning. */
function CardLink({
  href,
  ...props
}: {
  href: string;
  className?: string;
  'aria-label'?: string;
  children?: ReactNode;
}) {
  const internalHosts = useInternalHosts();
  const toCurrentDomain = useCurrentDomainHref();
  if (isExternalHref(href, internalHosts))
    return <a {...externalLinkAnchorProps(href)} {...props} />;
  return <NextLink href={toCurrentDomain(href)} {...props} />;
}

const DEFAULT_VARIANTS = ['filled', 'light'] as const;
const buttonVariant = (button: SpotlightCardButton, index: number) =>
  button.variant ?? DEFAULT_VARIANTS[index] ?? 'light';

/** The active card's cover; it links to the card's `href` when it has one. */
function StageCover({
  card,
  preload,
  play,
  priority,
}: {
  card: SpotlightCardItem;
  preload?: boolean;
  play?: PlayRender;
  priority?: boolean;
}) {
  const cover = (
    <SpotlightCover cover={card.cover} alt={card.title} width={450} priority={priority} />
  );
  if (preload) return cover;
  const control = play?.(card);
  return (
    <>
      {card.href ? (
        <CardLink
          href={card.href}
          aria-label={card.title}
          className="absolute inset-0 [&_:is(img,video)]:transition-transform [&_:is(img,video)]:duration-300 hover:[&_:is(img,video)]:scale-105"
        >
          {cover}
        </CardLink>
      ) : (
        cover
      )}
      {control && (
        <div className="absolute bottom-4 left-4 z-10 max-md:bottom-3 max-md:left-3">{control}</div>
      )}
    </>
  );
}

function StageWords({ card }: { card: SpotlightCardItem }) {
  return (
    <>
      {card.badges.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {card.badges.map((badge, index) => (
            <Badge
              key={index}
              color={badge.color}
              variant="filled"
              radius="xl"
              tt="none"
              className="h-[21px] px-[9px] text-xs font-bold max-md:h-[19px] max-md:px-2 max-md:text-[11px] min-[2200px]:h-6 min-[2200px]:text-[13px]"
            >
              {badge.label}
            </Badge>
          ))}
        </div>
      )}
      {/* 1.15, not tighter: the two-line clamp clips descenders (g, y) at a tighter line height. */}
      <h3 className="line-clamp-2 text-[44px] font-extrabold leading-[1.15] text-white max-md:text-[28px] min-[2200px]:text-[52px]">
        {card.href ? (
          <CardLink href={card.href} className="text-inherit no-underline hover:no-underline">
            {card.title}
          </CardLink>
        ) : (
          card.title
        )}
      </h3>
      {card.hook && (
        <p className="line-clamp-3 text-[17px] leading-[1.45] text-dark-0 max-md:text-sm max-md:leading-[1.4] min-[2200px]:text-lg">
          {card.hook}
        </p>
      )}
    </>
  );
}

function StageActions({ card }: { card: SpotlightCardItem }) {
  if (!card.buttons.length) return null;
  return (
    <div className="flex flex-wrap gap-2.5 max-md:gap-2">
      {card.buttons.map((button, index) => (
        <Button
          key={index}
          component={CardLink}
          href={button.href}
          variant={buttonVariant(button, index)}
          color={button.color ?? 'blue'}
          className="max-md:grow min-[2200px]:h-[42px]"
        >
          {button.label}
        </Button>
      ))}
    </div>
  );
}

/** An upcoming card: its cover cropped to the tile, its first badge and its title. */
function StageTile({ card }: { card: SpotlightCardItem }) {
  const [badge] = card.badges;
  return (
    <>
      <SpotlightCover cover={card.cover} alt="" width={320} />
      {badge && (
        <span className="absolute left-0 top-0 p-2">
          <Badge
            color={badge.color}
            variant="filled"
            radius="xl"
            tt="none"
            className="h-4 px-1.5 text-[10px] font-bold"
          >
            {badge.label}
          </Badge>
        </span>
      )}
      <span className="absolute inset-x-0 bottom-0 bg-gradient-to-b from-transparent to-black/85 px-3 pb-3 pt-10">
        <span className="line-clamp-2 text-[15px] font-bold leading-tight text-white min-[2200px]:text-[17px]">
          {card.title}
        </span>
      </span>
    </>
  );
}
