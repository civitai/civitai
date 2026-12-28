import type {
  CreateSpotlightCardInput,
  SpotlightCardBadge,
  SpotlightCardButton,
  UpdateSpotlightCardInput,
  SpotlightColor,
} from '~/server/schema/landing-spotlight-card.schema';
import type { MediaType } from '~/shared/utils/prisma/enums';

export const SPOTLIGHT_SURFACES = ['Models', 'Music'] as const;
export type SpotlightSurface = (typeof SPOTLIGHT_SURFACES)[number];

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
  color: SpotlightColor;
  /** Music cards: the song the hero's play button plays. */
  songId: number | null;
  cover: { id: number; url: string; type: MediaType } | null;
  /** Kept as the string the API sent, so `enable` gets back exactly the version the moderator saw. */
  updatedAt: string;
  skipReason: string | null;
  heroPosition: number | null;
  live: boolean;
};

export type SpotlightCardContent = Omit<CreateSpotlightCardInput, 'surface'>;

export const SPOTLIGHT_CARD_CONFLICT_MESSAGE =
  'This card changed since you loaded it; reload and review it again.';

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => null)) as {
    message?: unknown;
    error?: unknown;
    issues?: { path?: (string | number)[]; message?: string }[];
  } | null;
  const message =
    typeof body?.message === 'string'
      ? body.message
      : typeof body?.error === 'string'
      ? body.error
      : res.statusText || `Request failed (${res.status})`;
  const issue = body?.issues?.[0];
  if (!issue?.message) return message;
  const path = issue.path?.length ? `${issue.path.join('.')}: ` : '';
  return `${message}: ${path}${issue.message}`;
}

/** A call to `/api/mod/landing-spotlight-card/<verb>`; a 409 answers `conflictMessage` when given. */
async function card<T>(verb: string, init: RequestInit, conflictMessage?: string): Promise<T> {
  const res = await fetch(`/api/mod/landing-spotlight-card/${verb}`, init);
  if (res.status === 409 && conflictMessage) throw new Error(conflictMessage);
  if (!res.ok) throw new Error(await errorMessage(res));
  return (await res.json()) as T;
}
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
  post('enable', { id: row.id, updatedAt: row.updatedAt }, SPOTLIGHT_CARD_CONFLICT_MESSAGE);

export const disableSpotlightCard = (id: number) => post('disable', { id });

export const deleteSpotlightCard = (id: number) => post('delete', { id });

/** The ids of `rows` with `id` swapped one place, or null past either end. */
function swapOrder(rows: { id: number }[], id: number, direction: 'up' | 'down') {
  const orderedIds = rows.map((row) => row.id);
  const from = orderedIds.indexOf(id);
  const to = direction === 'up' ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= orderedIds.length) return null;
  [orderedIds[from], orderedIds[to]] = [orderedIds[to], orderedIds[from]];
  return orderedIds;
}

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
