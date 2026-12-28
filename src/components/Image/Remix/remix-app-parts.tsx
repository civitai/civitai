import { ThemeIcon } from '@mantine/core';
import {
  IconCamera,
  IconCube,
  IconLayoutGrid,
  IconGridDots,
  IconHorseToy,
  IconPalette,
  IconPencil,
  IconSparkles,
} from '@tabler/icons-react';
import { openRemixAppModal } from '~/components/Dialog/triggers/remix-app';
import type { RemixMenuApp } from '~/components/Image/Remix/RemixApps';
import { USER_REMIX_SLUG } from '~/shared/remix-apps/row.schema';
import { trpc } from '~/utils/trpc';

// Apart from RemixApps, so the See more picker that RemixApps opens can use them without importing it
// back (docs/dev/import-cycles.md).

/** A failed or rate-limited quote; the menu re-quotes when it opens again. */
const PRICE_UNAVAILABLE = 'Price unavailable. Reopen the menu to try again.';

const icons: Record<string, typeof IconSparkles> = {
  sparkles: IconSparkles,
  camera: IconCamera,
  toy: IconHorseToy,
  grid: IconGridDots,
  pencil: IconPencil,
  clay: IconCube,
  pick: IconLayoutGrid,
  palette: IconPalette,
};

/**
 * A row opens only with its price on screen. A user app is the exception: the section's quote leaves
 * user apps out, and the modal quotes one alone and shows that price before anything runs.
 */
export type RemixAppOffer = { open: boolean; cost?: number; refusal?: string; showPrice: boolean };

const PRICED_IN_MODAL: RemixAppOffer = { open: true, showPrice: false };

/** The section's quote, shared by the menu and the See more picker (same query, one fetch). */
export function useRemixAppPrices(imageId: number, enabled: boolean) {
  const quote = trpc.remixApp.quote.useQuery(
    { imageId },
    { enabled, staleTime: 3 * 60 * 1000, retry: false }
  );
  const prices = new Map(quote.data?.prices.map((p) => [p.slug, p]));
  return {
    loading: quote.isLoading,
    offerOf: (slug: string): RemixAppOffer => {
      if (USER_REMIX_SLUG.test(slug)) return PRICED_IN_MODAL;
      const price = quote.isError ? { refusal: PRICE_UNAVAILABLE } : prices.get(slug);
      const cost = price && 'cost' in price ? price.cost : undefined;
      const refusal = price && 'refusal' in price ? price.refusal : undefined;
      return { open: cost != null, cost, refusal, showPrice: !refusal };
    },
  };
}

export function RemixAppIcon({ icon }: { icon: string }) {
  const Icon = icons[icon] ?? IconSparkles;
  return (
    <ThemeIcon size={36} radius="md" variant="light" color="grape">
      <Icon size={20} stroke={1.7} />
    </ThemeIcon>
  );
}

export function openRemixApp(app: Pick<RemixMenuApp, 'slug' | 'name'>, imageId: number) {
  openRemixAppModal({ app: { slug: app.slug, name: app.name, runtime: true }, imageId });
}
