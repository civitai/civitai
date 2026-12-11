import type { SpotlightSurface } from '~/components/Moderation/Spotlight/spotlight.api';
import { callModApi, swapOrder } from '~/components/Moderation/Spotlight/spotlight.api';
import type {
  CreateSpotlightCardInput,
  SpotlightCardBadge,
  SpotlightCardButton,
  UpdateSpotlightCardInput,
} from '~/server/schema/landing-spotlight-card.schema';
import type { MediaType } from '~/shared/utils/prisma/enums';

/** One card of `/api/mod/landing-spotlight-card/list`, as JSON. */
export type SpotlightCardRow = {
  id: number;
  position: number;
  enabled: boolean;
  title: string;
  hook: string | null;
  href: string | null;
  buttons: SpotlightCardButton[];
  badges: SpotlightCardBadge[];
  cover: { id: number; url: string; type: MediaType } | null;
  /** Kept as the string the API sent, so `enable` gets back exactly the version the moderator saw. */
  updatedAt: string;
  skipReason: string | null;
  heroPosition: number | null;
  live: boolean;
};

export type SpotlightCardContent = Omit<CreateSpotlightCardInput, 'surface'>;

const CONFLICT = 'This card changed since you loaded it; reload and review it again.';

const card = <T>(verb: string, init: RequestInit, conflictMessage?: string) =>
  callModApi<T>('landing-spotlight-card', verb, init, conflictMessage);
const post = <T = unknown>(verb: string, body: unknown, conflictMessage?: string) =>
  card<T>(
    verb,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    conflictMessage
  );

export async function listSpotlightCards(surface: SpotlightSurface) {
  const { items } = await card<{ items: SpotlightCardRow[] }>(
    `list?${new URLSearchParams({ surface })}`,
    { method: 'GET' }
  );
  return items;
}

export const createSpotlightCard = (surface: SpotlightSurface, content: SpotlightCardContent) =>
  post('create', { surface, ...content });

export const updateSpotlightCard = (changes: UpdateSpotlightCardInput) => post('update', changes);

export const enableSpotlightCard = (row: SpotlightCardRow) =>
  post('enable', { id: row.id, updatedAt: row.updatedAt }, CONFLICT);

export const disableSpotlightCard = (id: number) => post('disable', { id });

export const deleteSpotlightCard = (id: number) => post('delete', { id });

/** Sends the surface's whole order with `id` swapped one place; nothing past either end. */
export async function moveSpotlightCard(
  surface: SpotlightSurface,
  rows: SpotlightCardRow[],
  id: number,
  direction: 'up' | 'down'
) {
  const orderedIds = swapOrder(rows, id, direction);
  if (orderedIds) return post('reorder', { surface, orderedIds });
}
