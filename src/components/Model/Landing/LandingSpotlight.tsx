import {
  IconArrowRight,
  IconBox,
  IconBrush,
  IconFileText,
  IconSparkles,
} from '@tabler/icons-react';
import clsx from 'clsx';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { getSkipValue } from '~/components/EdgeMedia/EdgeMedia.util';
import { MediaHash } from '~/components/ImageHash/ImageHash';
import { SpotlightLayout } from '~/components/Landing/SpotlightLayout';
import { NextLink } from '~/components/NextLink/NextLink';
import { generationGraphPanel } from '~/store/generation-graph.store';
import { getDisplayName } from '~/utils/string-helpers';
import type { LandingSpotlightItem } from '~/server/schema/landing-spotlight.schema';

export { SPOTLIGHT_ADVANCE_MS } from '~/components/Landing/SpotlightLayout';

/**
 * The /models Featured hero (layout: `SpotlightLayout`).
 *
 * `canGenerate`: the viewer has the generator (`imageGeneration`); hides "Open in generator" when not.
 */
export function LandingSpotlight({
  items,
  canGenerate,
}: {
  items: LandingSpotlightItem[];
  canGenerate: boolean;
}) {
  return (
    <SpotlightLayout
      items={items}
      hero={(item) => <HeroTile item={item} canGenerate={canGenerate} />}
      tile={(item) => <SmallTile item={item} />}
      thumb={(item) => <Cover cover={item.cover} alt="" width={96} />}
      preload={(item) => <Cover cover={item.cover} alt="" width={700} />}
    />
  );
}

function HeroTile({ item, canGenerate }: { item: LandingSpotlightItem; canGenerate: boolean }) {
  const { modelVersionId } = item;

  return (
    <div className="relative aspect-square overflow-hidden rounded-2xl bg-gray-2 dark:bg-dark-5">
      <Cover cover={item.cover} alt={item.title} width={700} />
      <div className="absolute inset-x-0 top-0 flex items-center gap-1.5 p-5 max-md:p-3.5">
        {item.isLaunch && (
          <span className="flex items-center gap-1 rounded-full bg-blue-6 px-2.5 py-1 text-xs font-bold text-white max-md:text-[11px]">
            <IconSparkles size={12} />
            New launch
          </span>
        )}
        <TypeChip type={item.model.type} />
      </div>
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-2.5 bg-gradient-to-b from-transparent to-black/90 px-6 pb-6 pt-24 max-md:gap-2 max-md:px-4 max-md:pb-4 max-md:pt-14">
        <h3 className="line-clamp-2 text-4xl font-extrabold leading-[1.1] text-white max-md:text-[26px]">
          {item.title}
        </h3>
        {item.hook && (
          <p className="line-clamp-3 text-base leading-[1.45] text-white/85 max-md:text-sm max-md:leading-[1.4]">
            {item.hook}
          </p>
        )}
        {item.article && (
          <NextLink
            href={`/articles/${item.article.id}`}
            className="flex min-h-6 w-fit items-center gap-1 text-sm font-semibold text-blue-3 hover:underline max-md:text-[13px]"
          >
            <IconFileText size={14} />
            Read the launch
            <IconArrowRight size={14} />
          </NextLink>
        )}
        <div className="flex gap-2.5 pt-1.5 max-md:gap-2 max-md:pt-1">
          {canGenerate && modelVersionId !== null && (
            <button
              type="button"
              onClick={() =>
                generationGraphPanel.open({ type: 'modelVersion', id: modelVersionId })
              }
              className={clsx(heroButton, 'bg-blue-6 hover:bg-blue-7')}
            >
              <IconBrush size={16} />
              Open in generator
            </button>
          )}
          <NextLink
            href={`/models/${item.model.id}`}
            className={clsx(heroButton, 'bg-white/15 hover:bg-white/25')}
          >
            <IconBox size={16} />
            View model
          </NextLink>
        </div>
      </div>
    </div>
  );
}

const heroButton =
  'flex items-center justify-center gap-2 rounded px-4 py-2.5 text-sm font-semibold text-white max-md:flex-1 max-md:gap-1.5 max-md:px-0 max-md:text-[13px]';

function SmallTile({ item }: { item: LandingSpotlightItem }) {
  return (
    <NextLink
      href={`/models/${item.model.id}`}
      className="relative aspect-square overflow-hidden rounded-2xl bg-gray-2 dark:bg-dark-5 [&_img]:transition-transform [&_img]:duration-300 hover:[&_img]:scale-105"
    >
      <Cover cover={item.cover} alt={item.title} width={450} />
      <div className="absolute left-0 top-0 p-3">
        <TypeChip type={item.model.type} small />
      </div>
      <div className="absolute inset-x-0 bottom-0 flex flex-col gap-1 bg-gradient-to-b from-transparent to-black/85 px-3.5 pb-3.5 pt-10">
        <span className="line-clamp-2 text-[17px] font-bold leading-[1.2] text-white">
          {item.title}
        </span>
        {item.hook && (
          <span className="line-clamp-2 text-[13px] leading-[1.35] text-white/75">{item.hook}</span>
        )}
      </div>
    </NextLink>
  );
}

function TypeChip({
  type,
  small,
}: {
  type: LandingSpotlightItem['model']['type'];
  small?: boolean;
}) {
  return (
    <span
      className={clsx(
        'rounded-full bg-black/65 px-2.5 py-1 font-bold text-white',
        small ? 'text-[11px]' : 'text-xs max-md:text-[11px]'
      )}
    >
      {getDisplayName(type)}
    </span>
  );
}

function Cover({
  cover,
  alt,
  width,
}: {
  cover: LandingSpotlightItem['cover'];
  alt: string;
  width: number;
}) {
  return (
    <>
      <MediaHash {...cover} className="absolute inset-0" />
      <EdgeMedia2
        src={cover.url}
        type={cover.type}
        metadata={cover.metadata}
        skip={getSkipValue(cover)}
        name={cover.id.toString()}
        alt={alt}
        imageId={cover.id}
        width={width}
        sourceWidth={cover.width}
        placeholder="empty"
        className="absolute inset-0 size-full object-cover"
        // EdgeVideo adds `relative` to its wrapper, which beats a plain `absolute`.
        wrapperProps={{ className: '!absolute inset-0' }}
      />
    </>
  );
}
