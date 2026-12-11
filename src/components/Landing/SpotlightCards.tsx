import { Badge, Button } from '@mantine/core';
import type { ReactNode } from 'react';
import { externalLinkAnchorProps } from '~/components/ExternalLinkWarning/externalLinkAnchorProps';
import { SpotlightCover } from '~/components/Landing/SpotlightCover';
import { SpotlightLayout } from '~/components/Landing/SpotlightLayout';
import { NextLink } from '~/components/NextLink/NextLink';
import { useCurrentDomainHref } from '~/hooks/useCurrentDomainHref';
import { useInternalHosts } from '~/hooks/useInternalHosts';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type {
  SpotlightCardButton,
  SpotlightCardItem,
} from '~/server/schema/landing-spotlight-card.schema';
import { isExternalHref } from '~/utils/external-link';
import { trpc } from '~/utils/trpc';

type Surface = 'Models' | 'Music';

/**
 * The spotlight v2 cards while `landingSpotlightCards` is on and a card is live; otherwise
 * `fallback` (the v1 hero), so the hero is never blank because of v2.
 * `frame` wraps the cards (the /music page sizes its hero to the /models columns).
 */
export function SpotlightCardsOrFallback({
  surface,
  ...props
}: {
  surface: Surface;
  fallback: ReactNode;
  frame?: (cards: ReactNode) => ReactNode;
}) {
  const enabled = !!useFeatureFlags().landingSpotlightCards;
  const { data, isLoading } = trpc.landingSpotlight.getCards.useQuery({ surface }, { enabled });
  return <SpotlightCardsChoice enabled={enabled} loading={isLoading} cards={data} {...props} />;
}

/** Nothing while the cards load; v1 when the flag is off, the read failed or no card is live. */
export function SpotlightCardsChoice({
  enabled,
  loading,
  cards,
  fallback,
  frame = (node) => node,
}: {
  enabled: boolean;
  loading: boolean;
  cards: SpotlightCardItem[] | undefined;
  fallback: ReactNode;
  frame?: (cards: ReactNode) => ReactNode;
}) {
  if (enabled && loading) return null;
  if (!enabled || !cards?.length) return <>{fallback}</>;
  return <>{frame(<SpotlightCards items={cards} />)}</>;
}

export function SpotlightCards({ items }: { items: SpotlightCardItem[] }) {
  return (
    <SpotlightLayout
      items={items}
      hero={(card) => <HeroCard card={card} />}
      tile={(card, select) => <SmallCard card={card} select={select} />}
      thumb={(card) => <SpotlightCover cover={card.cover} alt="" width={96} />}
      preload={(card) => <SpotlightCover cover={card.cover} alt="" width={700} />}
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

function HeroCard({ card }: { card: SpotlightCardItem }) {
  return (
    <div className="relative aspect-square overflow-hidden rounded-2xl bg-gray-2 dark:bg-dark-5 [&:has(>a:hover)_:is(img,video)]:scale-105 [&_:is(img,video)]:transition-transform [&_:is(img,video)]:duration-300">
      <SpotlightCover cover={card.cover} alt={card.title} width={700} />
      {/* The card link sits under the text and buttons, so the links never nest. */}
      {card.href && (
        <CardLink href={card.href} aria-label={card.title} className="absolute inset-0" />
      )}
      {card.badges.length > 0 && (
        <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-wrap items-center gap-1.5 p-5 max-md:p-3.5">
          {card.badges.map((badge, index) => (
            <Badge
              key={index}
              color={badge.color}
              variant="filled"
              radius="xl"
              size="md"
              tt="none"
              className="md:h-[23px] md:text-xs"
            >
              {badge.label}
            </Badge>
          ))}
        </div>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col gap-2.5 bg-gradient-to-b from-transparent to-black/90 px-6 pb-6 pt-24 max-md:gap-2 max-md:px-4 max-md:pb-4 max-md:pt-14">
        <h3 className="line-clamp-2 text-4xl font-extrabold leading-[1.1] text-white max-md:text-[26px]">
          {card.title}
        </h3>
        {card.hook && (
          <p className="line-clamp-3 text-base max-md:line-clamp-2 leading-[1.45] text-white/85 max-md:text-sm max-md:leading-[1.4]">
            {card.hook}
          </p>
        )}
        {card.buttons.length > 0 && (
          <div className="pointer-events-auto flex flex-wrap gap-2.5 pt-1.5 max-md:gap-2 max-md:pt-1">
            {card.buttons.map((button, index) => (
              <Button
                key={index}
                component={CardLink}
                href={button.href}
                variant={buttonVariant(button, index)}
                color={button.color ?? 'blue'}
                className="max-md:shrink-0 max-md:grow"
              >
                {button.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const smallTile =
  'relative aspect-square overflow-hidden rounded-2xl bg-gray-2 p-0 text-left dark:bg-dark-5 [&_:is(img,video)]:transition-transform [&_:is(img,video)]:duration-300 hover:[&_:is(img,video)]:scale-105';

/** Links to the card's `href`; a card without one comes into the hero, where its buttons are. */
function SmallCard({ card, select }: { card: SpotlightCardItem; select: () => void }) {
  const [badge] = card.badges;
  const content = (
    <>
      <SpotlightCover cover={card.cover} alt={card.title} width={450} />
      {badge && (
        <div className="absolute left-0 top-0 p-3">
          <Badge color={badge.color} variant="filled" radius="xl" tt="none">
            {badge.label}
          </Badge>
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1 bg-gradient-to-b from-transparent to-black/85 px-3.5 pb-3.5 pt-10">
        <span className="line-clamp-2 text-[17px] font-bold leading-[1.2] text-white">
          {card.title}
        </span>
        {card.hook && (
          <span className="line-clamp-2 text-[13px] leading-[1.35] text-white/75">{card.hook}</span>
        )}
      </div>
    </>
  );

  if (!card.href)
    return (
      <button type="button" onClick={select} className={smallTile}>
        {content}
      </button>
    );
  return (
    <CardLink href={card.href} className={smallTile}>
      {content}
    </CardLink>
  );
}
