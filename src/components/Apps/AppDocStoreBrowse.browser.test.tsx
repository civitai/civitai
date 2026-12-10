import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import type * as NotificationsMod from '~/utils/notifications';
import type * as TrpcMod from '~/utils/trpc';

/**
 * `/apps/review` → "App storage" (one app's shared documents) against a REAL query cache, as in
 * `AppDocStoreReportsQueue.browser.test.tsx`: only the network calls are replaced. Covers the
 * list, the author filter, the bulk-hide confirm, paging and the action log.
 */

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  listCalls: [] as Record<string, unknown>[],
  pages: [] as { items: Row[]; nextCursor: string | null }[],
  logCalls: [] as Record<string, unknown>[],
  log: [] as Row[],
  sent: [] as [string, Record<string, unknown>][],
  bulkResult: { hidden: 0, skipped: 0, more: false },
  successes: [] as string[],
  errors: [] as string[],
}));

vi.mock('~/utils/notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationsMod>()),
  showErrorNotification: ({ error }: { error: Error }) => m.errors.push(error.message),
  showSuccessNotification: ({ message }: { message: string }) => m.successes.push(message),
}));

vi.mock('~/utils/trpc', async (importOriginal) => {
  const { useQuery, useInfiniteQuery, useMutation, useQueryClient } = await import(
    '@tanstack/react-query'
  );
  const LIST = ['docStore', 'listByApp'];
  const LOG = ['docStore', 'modActions'];
  const GET = ['docStore', 'get'];
  const mutation = (name: string, result: () => unknown) => ({
    useMutation: (options: Record<string, unknown>) =>
      useMutation({
        mutationFn: async (input: Record<string, unknown>) => {
          m.sent.push([name, input]);
          return result();
        },
        ...options,
      }),
  });
  const docStore: Record<string, unknown> = {
    listByApp: {
      useInfiniteQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useInfiniteQuery({
          queryKey: [...LIST, input],
          initialPageParam: undefined as string | undefined,
          queryFn: async ({ pageParam }) => {
            const call = pageParam === undefined ? input : { ...input, cursor: pageParam };
            m.listCalls.push(call);
            const index = pageParam === undefined ? 0 : Number(pageParam);
            return {
              app: { appBlockId: input.appBlockId, slug: 'pose-studio' },
              ...(m.pages[index] ?? { items: [], nextCursor: null }),
            };
          },
          ...(options as { getNextPageParam: (p: unknown) => unknown }),
        }),
    },
    modActions: {
      useInfiniteQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useInfiniteQuery({
          queryKey: [...LOG, 'infinite', input],
          initialPageParam: undefined as string | undefined,
          queryFn: async () => {
            m.logCalls.push(input);
            return { items: m.log, nextCursor: null };
          },
          ...(options as { getNextPageParam: (p: unknown) => unknown }),
        }),
      useQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useQuery({
          queryKey: [...LOG, input],
          queryFn: async () => ({ items: [], nextCursor: null }),
          ...options,
        }),
    },
    get: {
      useQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useQuery({
          queryKey: [...GET, input],
          queryFn: async () => ({
            ...input,
            appSlug: 'pose-studio',
            data: { text: 'spam spam' },
            revision: 63,
            version: 2,
            reports: 0,
            reportsDismissedAt: null,
            author: { kind: 'user', userId: 5551, username: 'spammer' },
            hidden: null,
          }),
          ...options,
        }),
    },
    setHidden: mutation('setHidden', () => ({})),
    dismissReports: mutation('dismissReports', () => ({})),
    delete: mutation('delete', () => ({})),
    bulkHideByAuthor: mutation('bulkHideByAuthor', () => m.bulkResult),
  };
  const strict = (t: Record<string, unknown>, where: string) =>
    new Proxy(t, {
      get: (target, key: string) => {
        if (key in target) return target[key];
        throw new Error(`unmocked ${where}.${key}`);
      },
    });
  return {
    ...(await importOriginal<typeof TrpcMod>()),
    trpc: makeTrpcProxy(
      {},
      {
        apps: { mod: { docStore: strict(docStore, 'apps.mod.docStore') } },
        useUtils: () => {
          const client = useQueryClient();
          const inv = (queryKey: string[]) => ({
            invalidate: () => client.invalidateQueries({ queryKey }),
          });
          return {
            apps: {
              mod: { docStore: { listByApp: inv(LIST), modActions: inv(LOG), get: inv(GET) } },
            },
          };
        },
      }
    ),
  };
});

const { AppDocStoreBrowse, APP_STORAGE_BULK_HIDE_COPY } = await import('./AppDocStoreBrowse');

const APP_ID = 'apb_BROWSE9';

function row(key: string, over: Row = {}): Row {
  return {
    collection: 'posts',
    key,
    reports: 0,
    createdAt: new Date('2026-10-01T10:00:00Z'),
    updatedAt: new Date('2026-10-02T10:00:00Z'),
    author: { kind: 'user', userId: 5551, username: 'spammer' },
    hidden: null,
    sizeBytes: 40,
    version: 2,
    revision: 63,
    ...over,
  };
}

function mount(appBlockId: string | null = APP_ID, onOpenApp = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false }, mutations: { retry: false } },
  });
  renderWithProviders(
    <QueryClientProvider client={client}>
      <AppDocStoreBrowse appBlockId={appBlockId} onOpenApp={onOpenApp} />
    </QueryClientProvider>
  );
  return { onOpenApp };
}

beforeEach(() => {
  m.listCalls = [];
  m.pages = [];
  m.logCalls = [];
  m.log = [];
  m.sent = [];
  m.bulkResult = { hidden: 0, skipped: 0, more: false };
  m.successes = [];
  m.errors = [];
});

describe('AppDocStoreBrowse', () => {
  test('lists the app’s documents with hidden_by/hidden_at, including hidden by default', async () => {
    m.pages = [
      {
        items: [
          row('k-new', { reports: 3 }),
          row('k-hid', {
            hidden: { at: new Date('2026-10-05T06:07:00Z'), byUserId: 7123, byUsername: 'mod-z' },
          }),
        ],
        nextCursor: null,
      },
    ];
    mount();
    const rows = page.getByTestId('app-storage-row');
    await expect.poll(() => rows.elements().length).toBe(2);
    await expect.element(rows.first()).toHaveTextContent('posts/k-new');
    await expect.element(rows.first()).toHaveTextContent('3 reports');
    await expect
      .element(page.getByTestId('app-storage-row-hidden'))
      .toHaveTextContent('Hidden by mod-z (#7123)');
    await expect.element(page.getByTestId('app-storage-row-hidden')).toHaveTextContent('2026');
    expect(m.listCalls).toStrictEqual([{ appBlockId: APP_ID, includeHidden: true, limit: 50 }]);
  });

  test('without an app it shows the picker, which opens the entered app', async () => {
    const { onOpenApp } = mount(null);
    await userEvent.fill(page.getByTestId('app-storage-app-input'), '  apb_TYPED4  ');
    await userEvent.click(page.getByRole('button', { name: 'Open' }));
    expect(onOpenApp).toHaveBeenCalledWith('apb_TYPED4');
    expect(m.listCalls).toStrictEqual([]);
  });

  test('“Only this author” filters by that author; bulk hide needs a reason and sends it', async () => {
    m.pages = [{ items: [row('k-a')], nextCursor: null }];
    m.bulkResult = { hidden: 7, skipped: 1, more: true };
    mount();
    await userEvent.click(page.getByTestId('app-storage-filter-author'));
    await expect
      .poll(() => m.listCalls.at(-1))
      .toStrictEqual({ appBlockId: APP_ID, includeHidden: true, authorUid: 5551, limit: 50 });
    await expect
      .element(page.getByTestId('app-storage-author-filter'))
      .toHaveTextContent('user #5551');

    await userEvent.click(page.getByTestId('app-storage-bulk-hide'));
    await expect.element(page.getByText(APP_STORAGE_BULK_HIDE_COPY.title)).toBeVisible();
    await expect.element(page.getByTestId('app-storage-bulk-hide-confirm')).toBeDisabled();
    expect(m.sent).toStrictEqual([]);
    await userEvent.fill(page.getByTestId('app-storage-bulk-hide-reason'), 'spam wave');
    await userEvent.click(page.getByTestId('app-storage-bulk-hide-confirm'));
    await expect
      .poll(() => m.sent)
      .toStrictEqual([
        [
          'bulkHideByAuthor',
          { appBlockId: APP_ID, authorUid: 5551, collection: undefined, reason: 'spam wave' },
        ],
      ]);
    await expect
      .poll(() => m.successes)
      .toEqual([
        'Hid 7 documents, skipped 1 that changed or were gone. More remain: run it again.',
      ]);
    // The list is re-read after the bulk hide.
    await expect.poll(() => m.listCalls.length).toBeGreaterThan(2);
  });

  test('the bulk hide is offered only while an author filter is set', async () => {
    m.pages = [{ items: [row('k-a')], nextCursor: null }];
    mount();
    await expect.element(page.getByTestId('app-storage-row')).toBeVisible();
    expect(page.getByTestId('app-storage-bulk-hide').elements()).toHaveLength(0);
  });

  test('Include hidden off re-queries without hidden docs', async () => {
    m.pages = [{ items: [row('k-a')], nextCursor: null }];
    mount();
    await expect.element(page.getByTestId('app-storage-row')).toBeVisible();
    await userEvent.click(page.getByTestId('app-storage-include-hidden'));
    await expect
      .poll(() => m.listCalls.at(-1))
      .toStrictEqual({ appBlockId: APP_ID, includeHidden: false, limit: 50 });
  });

  test('Load more fetches the next page with its cursor', async () => {
    m.pages = [
      { items: [row('k-1')], nextCursor: '1' },
      { items: [row('k-2')], nextCursor: null },
    ];
    mount();
    await userEvent.click(page.getByTestId('app-storage-load-more'));
    await expect.poll(() => page.getByTestId('app-storage-row').elements().length).toBe(2);
    expect(m.listCalls.at(-1)).toStrictEqual({
      appBlockId: APP_ID,
      includeHidden: true,
      limit: 50,
      cursor: '1',
    });
  });

  test('the moderation log names who deleted what', async () => {
    m.log = [
      {
        id: 'alme_9',
        action: 'delete',
        createdAt: new Date('2026-10-04T09:00:00Z'),
        actor: { userId: 7123, username: 'mod-z' },
        reason: 'illegal content',
        collection: 'board',
        key: 'gone-1',
        authorUserId: 5551,
        bulkByAuthor: null,
        outcome: 'applied',
      },
    ];
    mount();
    const entry = page.getByTestId('doc-store-action-log-row');
    await expect.element(entry).toHaveTextContent('Deleted');
    await expect.element(entry).toHaveTextContent('board/gone-1');
    await expect.element(entry).toHaveTextContent('mod-z (#7123)');
    await expect.element(entry).toHaveTextContent('illegal content');
    expect(m.logCalls).toStrictEqual([{ appBlockId: APP_ID, limit: 25 }]);
  });

  test('Review opens the shared dialog; Hide sends the displayed revision', async () => {
    m.pages = [{ items: [row('k-r')], nextCursor: null }];
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await expect.element(page.getByTestId('doc-store-review-revision')).toHaveTextContent('63');
    await userEvent.click(page.getByRole('button', { name: 'Hide' }));
    await userEvent.fill(page.getByTestId('doc-store-report-reason'), 'spam link');
    await userEvent.click(page.getByTestId('doc-store-report-confirm'));
    await expect
      .poll(() => m.sent)
      .toStrictEqual([
        [
          'setHidden',
          {
            appBlockId: APP_ID,
            collection: 'posts',
            key: 'k-r',
            revision: 63,
            reason: 'spam link',
            hidden: true,
          },
        ],
      ]);
  });
});
