import { getEdgeUrl } from '~/client-utils/edge-url';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useComputedColorScheme } from '@mantine/core';
import {
  profileBarBackground,
  profileCardBackground,
  profileCardInk,
  profilePageCardBackground,
  profileInkVars,
  profileSidebarBackground,
  mantineInkVars,
  themePanel,
} from '~/components/Profile/profile-card-color';
import type { ProfileInk } from '~/components/Profile/profile-card-color';
import { profileBannerEdgeOptions } from '~/components/Profile/profile.utils';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useScrollAreaRef } from '~/components/ScrollArea/ScrollAreaContext';
import { Flags } from '~/shared/utils/flags';
import { trpc } from '~/utils/trpc';
import { useEffect, useState } from 'react';

/**
 * A member's page background and card colour (profile redesign), as page-scoped CSS: cards read
 * `--profile-card-bg`, and the content column carries the background. The background shows only
 * within the viewer's browsing level; there is no blur to reveal it behind.
 */
export function ProfilePageCustomization({ userId }: { userId: number }) {
  // Without flags (outside the provider) it fails closed: no customisation.
  const redesign = !!useOptionalFeatureFlags()?.profileRedesign;
  const browsingLevel = useBrowsingLevelDebounced();
  const scheme = useComputedColorScheme('dark');
  const { data } = trpc.userProfile.customization.useQuery(
    { userId, browsingLevel },
    { enabled: redesign }
  );
  if (!redesign || !data) return null;

  const background =
    data.background && Flags.intersects(browsingLevel, data.background.nsfwLevel)
      ? data.background
      : null;
  // Light-mode visitors get the light colours when the member set them, else the dark ones.
  const theme = (scheme === 'light' && data.pageTheme?.light) || data.pageTheme?.dark;
  const cardColor = theme?.color ?? null;
  const cardOpacity = theme?.opacity ?? null;
  // On the theme's own panel colour (no colour picked) the text needs no change.
  const card = profilePageCardBackground(cardColor, cardOpacity, !!background, scheme);
  const bar = profileBarBackground(cardColor);
  const cardInk = profileCardInk(cardColor, cardOpacity, scheme);
  // The bar is the same colour, nearly opaque, so it can need the other ink.
  const barInk = profileCardInk(cardColor, 93, scheme);
  const sidebarColor = data.pageTheme?.sidebar?.color ?? null;
  // The sidebar's gradient starts at its colour and darkens, so read its ink at the top.
  const sidebarInk = profileCardInk(sidebarColor, 100, scheme);
  const reactionsOpacity = data.pageTheme?.reactions?.opacity;
  const reactions =
    reactionsOpacity != null ? profileCardBackground(themePanel[scheme], reactionsOpacity) : null;
  if (!background && !card && !sidebarColor && !reactions) return null;
  // Tab content that sits straight on the page (the shop) becomes a card only over a background.
  const cards = background ? '[data-profile-card],[data-profile-panel]' : '[data-profile-card]';
  const lightButtons = cards
    .split(',')
    .map((selector) => `${selector} .mantine-Button-root[data-variant="light"]`)
    .join(',');

  const rules = [
    card && `:root{--profile-card-bg:${card}}${cards}{background-color:${card}!important}`,
    cardInk && `:root{${inkVars(cardInk)}}${cards}{${mantineInk}}`,
    sidebarColor &&
      sidebarInk &&
      `[data-profile-sidebar]{background:${profileSidebarBackground(
        sidebarColor
      )}!important;${inkVars(sidebarInk)}${mantineInk}}`,
    // Gray subtle icons (the profile links) colour from gray-light-color, not the text variables.
    // Re-pointed on the icon only: gray light buttons ("Show all" badges) are darkened below and
    // need their light text.
    sidebarColor &&
      sidebarInk &&
      '[data-profile-sidebar] .mantine-ActionIcon-root[data-variant="subtle"]{--mantine-color-gray-light-color:var(--profile-ink-text)}',
    // Light-variant buttons (Tip) are a tint of their own colour, which washes out on a light surface.
    cardInk === 'dark' && `${lightButtons}{background-color:rgba(26,27,30,.85)}`,
    sidebarInk === 'dark' &&
      '[data-profile-sidebar] .mantine-Button-root[data-variant="light"]{background-color:rgba(26,27,30,.85)}',
    bar &&
      barInk &&
      `[data-subnav],[data-profile-bar]{background-color:${bar}!important;backdrop-filter:blur(8px);${inkVars(
        barInk
      )}${mantineInk}}`,
    // The image cards' own background is their reaction box: the picture covers the rest.
    reactions &&
      `[data-profile-content] [data-images-card]{background-color:${reactions}!important}`,
    // In a framed card the frame's own background, not the page, is what sits behind the box, and a
    // textured frame there makes the counts unreadable. Those keep the theme's panel opaque.
    reactions &&
      `[data-profile-content] [data-padded-frame] > [data-images-card]{background-color:${profileCardBackground(
        themePanel[scheme],
        100
      )}!important}`,
    // Wider gutters so the background frames the content. Panels take no backdrop-filter: on a
    // composited panel, Chrome re-rasterises its cards half a pixel off, so they visibly shake.
    background && '[data-profile-content]{padding-left:24px;padding-right:24px}',
    background &&
      '[data-profile-panel]{padding:16px;border-radius:var(--mantine-radius-md)}[data-profile-panel]:empty{display:none}',
  ].filter(Boolean);

  return (
    <>
      <style>{rules.join('')}</style>
      {background && <ProfilePageBackground image={background} />}
    </>
  );
}

/**
 * Pinned to the top of the scroll area and one screen tall, so it never grows with the profile or
 * scrolls away: the content scrolls over it, under a light scrim. The image pans with the page
 * (alignBackground), so the bottom of the profile shows its bottom.
 */
export function ProfilePageBackground({ image }: { image: { url: string; metadata?: unknown } }) {
  const [backgroundEl, setBackgroundEl] = useState<HTMLDivElement | null>(null);
  const scrollRef = useScrollAreaRef();
  useEffect(() => {
    const scroller = scrollRef?.current;
    if (!backgroundEl || !scroller) return;
    // At most once a frame; resizes cover content loading in or the window changing size.
    let frame = 0;
    const schedule = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        alignBackground(backgroundEl, scroller);
      });
    };
    schedule();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const resizes = new ResizeObserver(schedule);
    resizes.observe(scroller);
    for (const child of scroller.children) resizes.observe(child);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      resizes.disconnect();
    };
  }, [backgroundEl, scrollRef]);

  return (
    <>
      {/* The layer starts below the tab bar, so its screen of height reaches past a short page
          and would scroll the footer up off the bottom. Clipping keeps it inside the content,
          plus the footer's 12px top margin; `clip` is no scroll container, so it still sticks. */}
      <style>{'[data-profile-content]{overflow-y:clip;overflow-clip-margin:12px}'}</style>
      <div
        ref={setBackgroundEl}
        aria-hidden
        className="pointer-events-none sticky top-0 z-[-1] -mx-6 -mb-[100dvh] h-[100dvh]"
        style={{
          backgroundImage: `linear-gradient(rgba(14,15,18,.3),rgba(14,15,18,.3)),url(${JSON.stringify(
            getEdgeUrl(image.url, profileBannerEdgeOptions(image, 1920))
          )})`,
          backgroundSize: 'cover',
          // The vertical position is alignBackground's, so React never resets it on re-render.
          backgroundPositionX: 'center',
        }}
      />
    </>
  );
}

/** How far down the page background image sits: as far through the image as the reader is through the page. */
export function backgroundPositionY(scrollTop: number, scrollHeight: number, clientHeight: number) {
  const scrollable = scrollHeight - clientHeight;
  if (scrollable <= 0) return '0%';
  // Clamped for the elastic overscroll past either end on touch devices.
  return `${Math.min(Math.max(scrollTop / scrollable, 0), 1) * 100}%`;
}

function alignBackground(el: HTMLElement, scroller: HTMLElement) {
  el.style.backgroundPositionY = backgroundPositionY(
    scroller.scrollTop,
    scroller.scrollHeight,
    scroller.clientHeight
  );
}

const css = (properties: Record<string, string>) =>
  Object.entries(properties)
    .map(([property, value]) => `${property}:${value};`)
    .join('');
const inkVars = (ink: ProfileInk) => css(profileInkVars(ink));
const mantineInk = css(mantineInkVars);
