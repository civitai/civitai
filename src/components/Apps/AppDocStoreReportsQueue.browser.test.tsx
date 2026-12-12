import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../test/component-setup';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';
import type * as NotificationsMod from '~/utils/notifications';
import type * as TrpcMod from '~/utils/trpc';

/**
 * The two `/apps/review` tabs that act on App Storage documents — Storage reports
 * (`AppDocStoreReportsQueue`) and App storage (`AppDocStoreBrowse`, one app, reached from
 * "Moderate this app") — which share the review dialog and its actions
 * (`AppDocStoreDocActions.tsx`), so they share this file's fixture. Both run against a REAL
 * query cache configured like the app's (`staleTime: Infinity`). The component's own query and mutation options reach
 * react-query untouched; only the network calls are replaced (`m.fetch*`, `m.send*`). That is
 * what lets these tests see a review dialog serving a cached older document.
 */

type Row = Record<string, unknown>;
type Doc = Record<string, unknown>;
const m = vi.hoisted(() => ({
  listCalls: [] as Record<string, unknown>[],
  listResult: { items: [] as Row[], truncated: false, failedApps: 0 },
  fetchGet: null as unknown as (input: Record<string, unknown>) => Promise<Doc>,
  getCalls: 0,
  sent: [] as [string, Record<string, unknown>][],
  fail: null as null | Error,
  errors: [] as string[],
  successes: [] as string[],
  historyCalls: [] as Record<string, unknown>[],
  history: [] as Record<string, unknown>[],
  // App storage (`listByApp`, the app's action log, `bulkHideByAuthor`).
  browseCalls: [] as Record<string, unknown>[],
  browsePages: [] as { items: Row[]; nextCursor: string | null }[],
  logCalls: [] as Record<string, unknown>[],
  log: [] as Row[],
  bulkResult: { hidden: 0, skipped: 0, more: false },
  collections: [] as string[],
  // The By app picker's listing search (`appListings.listAllListingsForModeration`).
  listingInputs: [] as Record<string, unknown>[],
  listings: [] as Row[],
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
  const BROWSE = ['docStore', 'listByApp'];
  const LIST = ['docStore', 'listReported'];
  const GET = ['docStore', 'get'];
  const LOG = ['docStore', 'modActions'];
  const mutation = (name: string, result: () => unknown = () => ({})) => ({
    useMutation: (options: Record<string, unknown>) =>
      useMutation({
        mutationFn: async (input: Record<string, unknown>) => {
          m.sent.push([name, input]);
          if (m.fail) throw m.fail;
          return result();
        },
        ...options,
      }),
  });
  // `makeTrpcProxy` resolves `router.procedure` paths only; these procedures sit four levels
  // deep (`apps.mod.docStore.<proc>`), so that subtree is a local object seeded with exactly
  // the procedures the component calls. Anything else under it is a fixture defect.
  const docStore: Record<string, unknown> = {
    listReported: {
      useQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useQuery({
          queryKey: [...LIST, input],
          queryFn: async () => {
            m.listCalls.push(input);
            return m.listResult;
          },
          ...options,
        }),
    },
    get: {
      useQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useQuery({
          queryKey: [...GET, input],
          queryFn: () => {
            m.getCalls += 1;
            return m.fetchGet(input);
          },
          ...options,
        }),
    },
    listByApp: {
      useInfiniteQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useInfiniteQuery({
          queryKey: [...BROWSE, input],
          initialPageParam: undefined as string | undefined,
          queryFn: async ({ pageParam }) => {
            m.browseCalls.push(pageParam === undefined ? input : { ...input, cursor: pageParam });
            const page = m.browsePages[pageParam === undefined ? 0 : Number(pageParam)];
            return {
              app: { appBlockId: input.appBlockId, slug: 'pose-studio' },
              ...(page ?? { items: [], nextCursor: null }),
            };
          },
          ...(options as { getNextPageParam: (p: unknown) => unknown }),
        }),
    },
    bulkHideByAuthor: mutation('bulkHideByAuthor', () => m.bulkResult),
    appCollections: {
      useQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useQuery({
          queryKey: ['docStore', 'appCollections', input],
          queryFn: async () => ({
            app: { appBlockId: input.appBlockId, slug: 'pose-studio' },
            collections: m.collections,
          }),
          ...options,
        }),
    },
    // The review dialog's moderation history of the document (`useQuery`), and the App storage
    // tab's whole-app log (`useInfiniteQuery`).
    modActions: {
      useInfiniteQuery: (input: Record<string, unknown>, options: Record<string, unknown>) =>
        useInfiniteQuery({
          queryKey: [...LOG, 'app', input],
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
          queryFn: async () => {
            m.historyCalls.push(input);
            return { items: m.history, nextCursor: null };
          },
          ...options,
        }),
    },
    setHidden: mutation('setHidden'),
    dismissReports: mutation('dismissReports'),
    delete: mutation('delete'),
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
      {
        'appListings.listAllListingsForModeration': {
          useQuery: (input: Record<string, unknown>) => {
            m.listingInputs.push(input);
            return { data: { items: m.listings, nextCursor: null }, isFetching: false };
          },
        },
      },
      {
        apps: { mod: { docStore: strict(docStore, 'apps.mod.docStore') } },
        useUtils: () => {
          const client = useQueryClient();
          return {
            apps: {
              mod: {
                docStore: {
                  listReported: { invalidate: () => client.invalidateQueries({ queryKey: LIST }) },
                  listByApp: { invalidate: () => client.invalidateQueries({ queryKey: BROWSE }) },
                  get: { invalidate: () => client.invalidateQueries({ queryKey: GET }) },
                  modActions: { invalidate: () => client.invalidateQueries({ queryKey: LOG }) },
                },
              },
            },
          };
        },
      }
    ),
  };
});

const { AppDocStoreReportsQueue, DOC_STORE_ACTION_COPY, DOC_STORE_TRUNCATED_COPY } = await import(
  './AppDocStoreReportsQueue'
);
const { AppDocStoreBrowse, APP_STORAGE_BULK_HIDE_COPY } = await import('./AppDocStoreBrowse');

const TARGET = { appBlockId: 'apb_ROW1', collection: 'posts', key: 'k-17' };

function row(over: Row = {}): Row {
  return {
    ...TARGET,
    appSlug: 'pose-studio',
    reports: 4,
    createdAt: new Date('2026-10-01T10:00:00Z'),
    updatedAt: new Date('2026-10-02T10:00:00Z'),
    author: { kind: 'user', userId: 31, username: 'author-a' },
    hidden: null,
    sizeBytes: 120,
    version: 3,
    revision: 41,
    ...over,
  };
}

function doc(revision: number, text: string, over: Doc = {}): Doc {
  return {
    ...TARGET,
    appSlug: 'pose-studio',
    data: { text },
    revision,
    version: 3,
    reports: 4,
    reportsDismissedAt: null,
    author: { kind: 'user', userId: 31, username: 'author-a' },
    hidden: null,
    ...over,
  };
}

/** The app's global query default, `staleTime: Infinity` (`src/utils/trpc.ts`). */
function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false }, mutations: { retry: false } },
  });
  return renderWithProviders(
    <QueryClientProvider client={client}>
      <AppDocStoreReportsQueue />
    </QueryClientProvider>
  );
}

async function act(button: string, reason: string) {
  await userEvent.click(page.getByRole('button', { name: button }));
  await userEvent.fill(page.getByTestId('doc-store-report-reason'), reason);
  await userEvent.click(page.getByTestId('doc-store-report-confirm'));
}

beforeEach(() => {
  m.listCalls = [];
  m.listResult = { items: [], truncated: false, failedApps: 0 };
  m.fetchGet = async () => doc(41, 'current text');
  m.getCalls = 0;
  m.sent = [];
  m.fail = null;
  m.errors = [];
  m.successes = [];
  m.historyCalls = [];
  m.history = [];
  m.browseCalls = [];
  m.browsePages = [];
  m.logCalls = [];
  m.log = [];
  m.bulkResult = { hidden: 0, skipped: 0, more: false };
  m.collections = ['posts', 'board'];
  m.listingInputs = [];
  m.listings = [];
});

describe('AppDocStoreReportsQueue', () => {
  test('a row shows the app, the document, the report count and its author', async () => {
    m.listResult.items = [row()];
    mount();
    const r = page.getByTestId('doc-store-report-row');
    await expect.element(r).toHaveTextContent('pose-studio');
    await expect.element(r).toHaveTextContent('posts/k-17');
    await expect.element(r).toHaveTextContent('4 reports');
    await expect.element(r).toHaveTextContent('author-a (#31)');
    expect(page.getByTestId('doc-store-reports-truncated').elements()).toHaveLength(0);
    expect(page.getByTestId('doc-store-reports-failed-apps').elements()).toHaveLength(0);
  });

  test('defaults to visible docs; status and Refresh re-query', async () => {
    mount();
    await expect
      .element(page.getByText('No reported documents match these filters.'))
      .toBeVisible();
    expect(m.listCalls).toStrictEqual([{ status: 'open' }]);
    await userEvent.click(page.getByTestId('doc-store-reports-refresh'));
    await expect.poll(() => m.listCalls.length).toBe(2);
    await userEvent.click(page.getByTestId('doc-store-reports-status'));
    await userEvent.click(page.getByRole('option', { name: 'Hidden' }));
    await expect.poll(() => m.listCalls.at(-1)).toStrictEqual({ status: 'hidden' });
  });

  test('a truncated list and an unreadable app are each said plainly', async () => {
    m.listResult = { items: [row()], truncated: true, failedApps: 2 };
    mount();
    await expect
      .element(page.getByTestId('doc-store-reports-truncated'))
      .toHaveTextContent(DOC_STORE_TRUNCATED_COPY);
    await expect
      .element(page.getByTestId('doc-store-reports-truncated'))
      .toHaveTextContent('Dismiss the reports');
    await expect
      .element(page.getByTestId('doc-store-reports-failed-apps'))
      .toHaveTextContent('2 apps could not be read');
  });

  test('🔴 a review showing a cached older document acts on THAT revision, never the newer one', async () => {
    m.listResult.items = [row({ revision: 41 })];
    m.fetchGet = async () => doc(40, 'what the moderator read');
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await expect.element(page.getByTestId('doc-store-review-revision')).toHaveTextContent('40');
    await userEvent.keyboard('{Escape}');

    // The author edits; the next read never answers, so the dialog can only show its cache.
    m.fetchGet = () => new Promise<Doc>(() => undefined);
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    // Re-read on open even under the app's `staleTime: Infinity` …
    await expect.poll(() => m.getCalls).toBe(2);
    // … and while that read is outstanding, what is shown is the cached revision 40.
    await expect
      .element(page.getByTestId('doc-store-report-data'))
      .toHaveTextContent('what the moderator read');
    await expect.element(page.getByTestId('doc-store-review-revision')).toHaveTextContent('40');
    await act('Hide', 'spam link');
    // Bound to what was displayed (40), not the list row (41): the server refuses it if the
    // document moved on, so newer content is never hidden unseen.
    expect(m.sent).toStrictEqual([
      ['setHidden', { ...TARGET, revision: 40, reason: 'spam link', hidden: true }],
    ]);
  });

  test('hide needs a reason; success notifies', async () => {
    m.listResult.items = [row()];
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await userEvent.click(page.getByRole('button', { name: 'Hide' }));
    await expect.element(page.getByTestId('doc-store-report-confirm')).toBeDisabled();
    await userEvent.fill(page.getByTestId('doc-store-report-reason'), 'spam link');
    await userEvent.click(page.getByTestId('doc-store-report-confirm'));
    await expect.poll(() => m.successes).toEqual([DOC_STORE_ACTION_COPY.hide.done]);
    expect(m.sent).toStrictEqual([
      ['setHidden', { ...TARGET, revision: 41, reason: 'spam link', hidden: true }],
    ]);
  });

  test('a hidden document offers Unhide (not Dismiss), which sends hidden: false', async () => {
    m.listResult.items = [row({ hidden: { at: new Date(), byUserId: 9, byUsername: 'mod-m' } })];
    m.fetchGet = async () => doc(41, 'x', { hidden: { at: new Date(), byUserId: 9 } });
    mount();
    await expect
      .element(page.getByTestId('doc-store-report-hidden'))
      .toHaveTextContent('Hidden by mod-m');
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await expect.element(page.getByRole('button', { name: 'Unhide' })).toBeVisible();
    // Dismissing is for a document kept visible: not offered on a hidden one.
    expect(page.getByRole('button', { name: 'Dismiss reports' }).elements()).toHaveLength(0);
    await act('Unhide', 'reviewed, fine');
    await expect
      .poll(() => m.sent)
      .toStrictEqual([
        ['setHidden', { ...TARGET, revision: 41, reason: 'reviewed, fine', hidden: false }],
      ]);
  });

  test('Dismiss reports calls dismissReports with the displayed revision', async () => {
    m.listResult.items = [row()];
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await act('Dismiss reports', 'reviewed, within the rules');
    await expect
      .poll(() => m.sent)
      .toStrictEqual([
        ['dismissReports', { ...TARGET, revision: 41, reason: 'reviewed, within the rules' }],
      ]);
    await expect.poll(() => m.successes).toEqual([DOC_STORE_ACTION_COPY.dismiss.done]);
  });

  test('delete confirms with its own copy and calls delete', async () => {
    m.listResult.items = [row()];
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await userEvent.click(page.getByRole('button', { name: 'Delete' }));
    await expect.element(page.getByText(DOC_STORE_ACTION_COPY.delete.title)).toBeVisible();
    await userEvent.fill(page.getByTestId('doc-store-report-reason'), 'illegal content');
    await userEvent.click(page.getByTestId('doc-store-report-confirm'));
    await expect
      .poll(() => m.sent)
      .toStrictEqual([['delete', { ...TARGET, revision: 41, reason: 'illegal content' }]]);
  });

  test('the dialog shows who hid the document and its moderation history', async () => {
    m.listResult.items = [row()];
    m.fetchGet = async () =>
      doc(41, 'x', {
        hidden: { at: new Date('2026-10-03T08:00:00Z'), byUserId: 77, byUsername: 'mod-q' },
      });
    m.history = [
      {
        id: 'alme_2',
        action: 'hide',
        createdAt: new Date('2026-10-03T08:00:00Z'),
        actor: { userId: 77, username: 'mod-q' },
        reason: 'spam link',
        collection: 'posts',
        key: 'k-17',
        authorUserId: 31,
        bulkByAuthor: 31,
        outcome: 'applied',
      },
    ];
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await expect
      .element(page.getByTestId('doc-store-review-hidden'))
      .toHaveTextContent('Hidden by mod-q (#77)');
    const history = page.getByTestId('doc-store-doc-history');
    await expect.element(history).toHaveTextContent('mod-q (#77)');
    await expect.element(history).toHaveTextContent('spam link');
    await expect.element(history).toHaveTextContent('bulk hide of #31');
    expect(m.historyCalls).toStrictEqual([{ ...TARGET, limit: 10 }]);
  });

  test('a refused action is reported and the queue is re-read', async () => {
    m.listResult.items = [row()];
    m.fail = new Error('document changed since it was read; reload and retry');
    mount();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await act('Hide', 'spam link');
    await expect
      .poll(() => m.errors)
      .toEqual(['document changed since it was read; reload and retry']);
    await expect.poll(() => m.listCalls.length).toBe(2);
  });
});

const APP_ID = 'apb_BROWSE9';

function browseRow(key: string, over: Row = {}): Row {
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

function mountBrowse(appBlockId: string | null = APP_ID, onOpenApp = vi.fn()) {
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

/** The first query the By app view sends: the manifest's FIRST shared collection, All. */
const FIRST = { appBlockId: APP_ID, collection: 'posts', status: 'all' };

describe('AppDocStoreBrowse', () => {
  test('lists the first declared collection, hidden INCLUDED (All), with hidden_by/hidden_at', async () => {
    m.browsePages = [
      {
        items: [
          browseRow('k-new', { reports: 3 }),
          browseRow('k-hid', {
            hidden: { at: new Date('2026-10-05T06:07:00Z'), byUserId: 7123, byUsername: 'mod-z' },
          }),
        ],
        nextCursor: null,
      },
    ];
    mountBrowse();
    const rows = page.getByTestId('app-storage-row');
    await expect.poll(() => rows.elements().length).toBe(2);
    await expect.element(rows.first()).toHaveTextContent('posts/k-new');
    await expect.element(rows.first()).toHaveTextContent('3 reports');
    // hidden.at, not createdAt (Oct 1) or updatedAt (Oct 2); the suite runs in UTC.
    await expect
      .element(page.getByTestId('app-storage-row-hidden'))
      .toHaveTextContent('Hidden by mod-z (#7123) · Oct 5, 2026 06:07');
    expect(m.browseCalls).toStrictEqual([FIRST]);
  });

  test('without a declared collection nothing is listed until one is entered', async () => {
    m.collections = [];
    m.browsePages = [{ items: [browseRow('k-typed', { collection: 'notes' })], nextCursor: null }];
    mountBrowse();
    await expect.element(page.getByTestId('app-storage-pick-collection')).toBeVisible();
    expect(m.browseCalls).toStrictEqual([]);
    await userEvent.fill(page.getByRole('textbox', { name: 'Collection' }), 'notes');
    await expect
      .poll(() => m.browseCalls.at(-1))
      .toStrictEqual({ appBlockId: APP_ID, collection: 'notes', status: 'all' });
  });

  test('without an app it shows a searchable picker that opens the chosen app by its block id', async () => {
    m.listings = [
      { id: 'apl_POSE', name: 'Pose Studio', kind: 'onsite', appBlockId: 'apb_POSE1' },
      { id: 'apl_LINK', name: 'Offsite Link', kind: 'offsite', appBlockId: null },
      { id: 'apl_BOARD', name: 'Board Game', kind: 'onsite', appBlockId: 'apb_BOARD2' },
    ];
    const { onOpenApp } = mountBrowse(null);
    await expect.element(page.getByTestId('app-storage-picker')).toBeVisible();
    await page.getByRole('textbox', { name: 'App' }).click();
    await expect.element(page.getByRole('option', { name: 'Pose Studio' })).toBeVisible();
    // An off-site listing has no block to open.
    expect(page.getByRole('option', { name: 'Offsite Link' }).elements()).toHaveLength(0);
    await page.getByRole('option', { name: 'Board Game' }).click();
    await expect.poll(() => onOpenApp.mock.calls).toStrictEqual([['apb_BOARD2']]);
    expect(m.listingInputs[0]).toStrictEqual({ limit: 25, kind: 'onsite' });
    expect(m.browseCalls).toStrictEqual([]);
  });

  test('“Only this author” filters by that author; bulk hide needs a reason and sends app + collection', async () => {
    m.browsePages = [{ items: [browseRow('k-a')], nextCursor: null }];
    m.bulkResult = { hidden: 7, skipped: 1, more: true };
    mountBrowse();
    await userEvent.click(page.getByTestId('app-storage-filter-author'));
    await expect.poll(() => m.browseCalls.at(-1)).toStrictEqual({ ...FIRST, authorUid: 5551 });
    await expect
      .element(page.getByTestId('app-storage-author-filter'))
      .toHaveTextContent('user #5551 in posts');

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
          { appBlockId: APP_ID, authorUid: 5551, collection: 'posts', reason: 'spam wave' },
        ],
      ]);
    await expect
      .poll(() => m.successes)
      .toEqual([
        'Hid 7 documents, skipped 1 that changed or were gone. More remain: run it again.',
      ]);
    // The list is re-read after the bulk hide.
    await expect.poll(() => m.browseCalls.length).toBeGreaterThan(2);
  });

  test('the bulk hide is offered only while an author filter is set', async () => {
    m.browsePages = [{ items: [browseRow('k-a')], nextCursor: null }];
    mountBrowse();
    await expect.element(page.getByTestId('app-storage-row')).toBeVisible();
    expect(page.getByTestId('app-storage-bulk-hide').elements()).toHaveLength(0);
  });

  test('Hidden re-queries with status hidden', async () => {
    m.browsePages = [{ items: [browseRow('k-a')], nextCursor: null }];
    mountBrowse();
    await expect.element(page.getByTestId('app-storage-row')).toBeVisible();
    await userEvent.click(page.getByRole('radio', { name: 'Hidden' }));
    await expect.poll(() => m.browseCalls.at(-1)).toStrictEqual({ ...FIRST, status: 'hidden' });
  });

  test('Load more fetches the next page with its cursor', async () => {
    m.browsePages = [
      { items: [browseRow('k-1')], nextCursor: '1' },
      { items: [browseRow('k-2')], nextCursor: null },
    ];
    mountBrowse();
    await userEvent.click(page.getByTestId('app-storage-load-more'));
    await expect.poll(() => page.getByTestId('app-storage-row').elements().length).toBe(2);
    expect(m.browseCalls.at(-1)).toStrictEqual({ ...FIRST, cursor: '1' });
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
    mountBrowse();
    const entry = page.getByTestId('doc-store-action-log-row');
    await expect.element(entry).toHaveTextContent('Deleted');
    await expect.element(entry).toHaveTextContent('board/gone-1');
    await expect.element(entry).toHaveTextContent('mod-z (#7123)');
    await expect.element(entry).toHaveTextContent('illegal content');
    expect(m.logCalls).toStrictEqual([{ appBlockId: APP_ID, limit: 25 }]);
  });

  test('Review opens the shared dialog (JSON text, no media); Hide sends the displayed revision', async () => {
    m.browsePages = [{ items: [browseRow('k-r')], nextCursor: null }];
    m.fetchGet = async () => doc(63, 'spam spam');
    mountBrowse();
    await userEvent.click(page.getByRole('button', { name: 'Review' }));
    await expect.element(page.getByTestId('doc-store-review-revision')).toHaveTextContent('63');
    expect(document.querySelectorAll('[role="dialog"] img, [role="dialog"] video')).toHaveLength(0);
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
