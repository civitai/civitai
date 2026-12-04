import { decode, isBlurhashValid } from 'blurhash';
import { profileCardOpacityDefault } from '~/server/schema/user-profile.schema';

/**
 * A card colour suggested from an image's stored blurhash: its 1x1 decode is the image's average
 * colour, so no pixels are fetched (a canvas read would need CORS from the image host).
 */
export function suggestedCardColor(hash: string | null | undefined): string | null {
  if (!hash || !isBlurhashValid(hash).result) return null;
  const [r, g, b] = decode(hash, 1, 1);
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

/** The card background for a colour and opacity, or undefined to keep the theme's own. */
export function profileCardBackground(color: string | null, opacity: number | null) {
  if (!color) return undefined;
  const alpha = Math.round(((opacity ?? profileCardOpacityDefault) / 100) * 255);
  return `${color}${alpha.toString(16).padStart(2, '0')}`;
}

/** The theme's own panel colour, used at the chosen opacity when no colour is picked. */
export const themePanel = { dark: '#25262b', light: '#ffffff' } as const;

/**
 * The redesign sidebar's default is themePanel, faded only slightly in light mode so the theme's
 * grey text stays readable at the bottom. ProfileSidebarSurface.module.scss has both in CSS.
 */
export const defaultSidebarFade = { dark: 0.45, light: 0.06 } as const;

/** The redesign sidebar over a colour: it fades darker downwards. */
export function profileSidebarBackground(color: string, fade = 0.45) {
  return `linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,${fade})),${color}`;
}

/** The redesign sidebar's surface for a member colour, or the theme's default without one. */
export function profileSidebarSurface(color: string | null, scheme: keyof typeof themePanel) {
  return color
    ? profileSidebarBackground(color)
    : profileSidebarBackground(themePanel[scheme], defaultSidebarFade[scheme]);
}

/** The profile tab bar's tint: the card colour, nearly opaque so the tabs stay readable. */
export function profileBarBackground(color: string | null) {
  return color ? `${color}ed` : undefined;
}

const hexChannels = (hex: string) =>
  [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));

const luminance = ([r, g, b]: number[]) => {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
};

/**
 * Whether text on a tinted card should be dark or light: the card colour as it renders, blended
 * over the theme surface at its opacity, against whichever of black or white contrasts more.
 */
export function profileCardInk(
  color: string | null,
  opacity: number | null,
  scheme: keyof typeof themePanel
): 'dark' | 'light' | undefined {
  if (!color) return undefined;
  const alpha = (opacity ?? profileCardOpacityDefault) / 100;
  const surface = hexChannels(themePanel[scheme]);
  const rendered = hexChannels(color).map(
    (channel, i) => channel * alpha + surface[i] * (1 - alpha)
  );
  const l = luminance(rendered);
  // Contrast with black is (l + .05) / .05, with white 1.05 / (l + .05); equal at l ≈ .179.
  return (l + 0.05) / 0.05 > 1.05 / (l + 0.05) ? 'dark' : 'light';
}

/** The sidebar's ink: its gradient starts at its colour and darkens, so read the ink at the top. */
export function profileSidebarInk(color: string | null, scheme: keyof typeof themePanel) {
  return profileCardInk(color, 100, scheme);
}

/** A colour scaled towards black, for suggesting a sidebar colour from a bright image. */
export function darkenHex(hex: string, amount: number) {
  return `#${[1, 3, 5]
    .map((start) =>
      Math.round(parseInt(hex.slice(start, start + 2), 16) * (1 - amount))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

/**
 * The profile's card background. Without a colour, an opacity (or a page background, which needs
 * panels to sit on) uses the theme's own panel colour; with neither, the theme is left alone.
 */
export function profilePageCardBackground(
  color: string | null,
  opacity: number | null,
  hasBackground: boolean,
  scheme: keyof typeof themePanel
) {
  return profileCardBackground(
    color ?? (opacity != null || hasBackground ? themePanel[scheme] : null),
    opacity
  );
}

// Text that stays legible on the member's card colour: Mantine's text variables, re-pointed inside
// the tinted areas. Panels read the same variables from ProfileSection.module.css.

const inks = {
  dark: { text: '#212529', dimmed: '#495057', bright: '#000000', anchor: '#1864ab' },
  light: { text: '#c1c2c5', dimmed: '#909296', bright: '#ffffff', anchor: '#74c0fc' },
};
export type ProfileInk = keyof typeof inks;
export const profileInkVars = (ink: ProfileInk) => ({
  '--profile-ink-text': inks[ink].text,
  '--profile-ink-dimmed': inks[ink].dimmed,
  '--profile-ink-bright': inks[ink].bright,
  '--profile-ink-anchor': inks[ink].anchor,
});
export const mantineInkVars = {
  color: 'var(--profile-ink-text)',
  '--mantine-color-text': 'var(--profile-ink-text)',
  '--mantine-color-dimmed': 'var(--profile-ink-dimmed)',
  '--mantine-color-bright': 'var(--profile-ink-bright)',
  '--mantine-color-anchor': 'var(--profile-ink-anchor)',
};
