import pLimit from 'p-limit';

/** A generator output the server can copy: both ids come from the generator's own blob. */
export type ServerCopyItem = { workflowId: string; blobId: string };

type AddResult<TImage> =
  | { status: 'added'; image?: TImage }
  | { status: 'pending' }
  | { status: 'fallback'; cause: string };
type StatusResult<TImage> = { status: 'none' | 'pending' } | { status: 'added'; image?: TImage };

/** tRPC codes that mean "this route cannot take it now": flag off, quota, no such route, deadline. */
const FALLBACK_CODES = new Set([
  'PRECONDITION_FAILED',
  'TOO_MANY_REQUESTS',
  'NOT_FOUND',
  'TIMEOUT',
]);

/** Must exceed the server's GENERATED_MEDIA_DEADLINE_MS: past it nothing the server does can still attach the item. */
export const SERVER_COPY_ITEM_DEADLINE_MS = 90_000;
const POLL_MS = 5_000;

export type ServerCopyOutcome<TItem, TImage> =
  // No image: it is on the post, but the editor does not serve it to this request.
  | { item: TItem; status: 'added'; image?: TImage }
  | { item: TItem; status: 'fallback' }
  | { item: TItem; status: 'error'; message: string };

function codeOf(error: unknown): string | undefined {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Copies generator outputs into a post on the server (`post.addGeneratedMedia`), three at a time.
 * Each item ends `added` (with its row), `fallback` (take the browser path for it), or `error`
 * (show the server's message). `pending` (another call holds the item) is polled through `status`
 * until it lands, frees up (add again), or the item's deadline passes (fallback).
 */
export async function copyGeneratedMediaOnServer<TItem extends ServerCopyItem, TImage>({
  items,
  postId,
  firstIndex,
  add,
  status,
  now = () => Date.now(),
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}: {
  items: TItem[];
  postId: number;
  /** Where the first item goes; the rest follow in order. */
  firstIndex?: number;
  add: (input: ServerCopyItem & { postId: number; index?: number }) => Promise<AddResult<TImage>>;
  status: (input: ServerCopyItem & { postId: number }) => Promise<StatusResult<TImage>>;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}): Promise<ServerCopyOutcome<TItem, TImage>[]> {
  const limit = pLimit(3);
  return Promise.all(
    items.map((item, i) =>
      limit(async (): Promise<ServerCopyOutcome<TItem, TImage>> => {
        const ids = { postId, workflowId: item.workflowId, blobId: item.blobId };
        const index = firstIndex == null ? undefined : firstIndex + i;
        const deadline = now() + SERVER_COPY_ITEM_DEADLINE_MS;
        try {
          for (;;) {
            const result = await add({ ...ids, index });
            if (result.status === 'added') return { item, status: 'added', image: result.image };
            if (result.status === 'fallback') return { item, status: 'fallback' };
            // pending: someone else holds it. Poll until it settles or the deadline passes. Still
            // pending past the deadline means the holder died mid-copy (a pod restart): its claim
            // outlives it, so take the browser path rather than fail every retry until it expires.
            let again = false;
            while (!again) {
              if (now() >= deadline) return { item, status: 'fallback' };
              await wait(POLL_MS);
              const polled = await status(ids);
              if (polled.status === 'added') return { item, status: 'added', image: polled.image };
              if (polled.status === 'none') again = true;
            }
          }
        } catch (error) {
          const code = codeOf(error);
          if (code && FALLBACK_CODES.has(code)) return { item, status: 'fallback' };
          const message = (error as { message?: unknown })?.message;
          return {
            item,
            status: 'error',
            message: typeof message === 'string' && message ? message : 'Could not add this file.',
          };
        }
      })
    )
  );
}
