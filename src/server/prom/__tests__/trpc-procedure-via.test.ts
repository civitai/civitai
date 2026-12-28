import { trpcProcedureDuration } from '@civitai/telemetry/client';
import { describe, expect, it } from 'vitest';
import {
  FEED_GO_HANDED_BACK_HEADER,
  TRPC_PROCEDURE_VIA_PATH,
  TRPC_PROCEDURE_VIA_PLACEHOLDER,
  TRPC_PROCEDURE_VIA_VALUES,
  trpcProcedureVia,
} from '~/server/prom/trpc-procedure-via';

// The `via` label on `civitai_app_trpc_procedure_duration_seconds`: how a call to image.getInfinite
// reached this app. A pure classifier, so every request shape is pinned without a request.

const INFINITE = 'image.getInfinite';
const UNBATCHED_URL = '/api/trpc/image.getInfinite?input=%7B%22json%22%3A%7B%22limit%22%3A50%7D%7D';
const BATCH_URL =
  '/api/trpc/image.getInfinite,user.getCreator?batch=1&input=%7B%220%22%3A%7B%7D%2C%221%22%3A%7B%7D%7D';
// The word `batch` inside the input, not as a query key: still unbatched.
const BATCH_WORD_IN_INPUT_URL = '/api/trpc/image.getInfinite?input=%7B%22batch%22%3A1%7D';

const http = { cache: { edgeTTL: 0 } };

describe('trpcProcedureVia', () => {
  it('pins the exact label set, the path and the placeholder', () => {
    expect(TRPC_PROCEDURE_VIA_VALUES).toEqual([
      'forwarded-handback',
      'batch',
      'unbatched-get',
      'post',
      'ssr',
      'other',
    ]);
    expect(TRPC_PROCEDURE_VIA_PATH).toBe('image.getInfinite');
    expect(TRPC_PROCEDURE_VIA_PLACEHOLDER).toBe('-');
    expect(FEED_GO_HANDED_BACK_HEADER).toBe('x-feed-go-handed-back');
  });

  it('labels the histogram by path and via, and nothing else', () => {
    expect((trpcProcedureDuration as unknown as { labelNames: string[] }).labelNames).toEqual([
      'path',
      'via',
    ]);
  });

  it.each([
    ['a batched GET', { method: 'GET', url: BATCH_URL, headers: {} }, 'batch'],
    ['a batched POST', { method: 'POST', url: BATCH_URL, headers: {} }, 'batch'],
    ['an unbatched GET', { method: 'GET', url: UNBATCHED_URL, headers: {} }, 'unbatched-get'],
    [
      'an unbatched GET whose input contains the word batch',
      { method: 'GET', url: BATCH_WORD_IN_INPUT_URL, headers: {} },
      'unbatched-get',
    ],
    [
      'an unbatched POST',
      { method: 'POST', url: '/api/trpc/image.getInfinite', headers: {} },
      'post',
    ],
    [
      'a request feed-go handed back',
      { method: 'GET', url: UNBATCHED_URL, headers: { [FEED_GO_HANDED_BACK_HEADER]: '1' } },
      'forwarded-handback',
    ],
    [
      'a batch feed-go handed back as it came',
      { method: 'GET', url: BATCH_URL, headers: { [FEED_GO_HANDED_BACK_HEADER]: '1' } },
      'forwarded-handback',
    ],
    ['an unbatched PUT', { method: 'PUT', url: UNBATCHED_URL, headers: {} }, 'other'],
    ['a request with no method', { url: UNBATCHED_URL, headers: {} }, 'other'],
  ] as const)('classifies %s on image.getInfinite', (_name, req, via) => {
    expect(trpcProcedureVia(INFINITE, { ...http, req })).toBe(via);
  });

  it('classifies an in-process server-side call (cache: null) as ssr, whatever its request', () => {
    expect(trpcProcedureVia(INFINITE, { cache: null, req: undefined })).toBe('ssr');
    expect(
      trpcProcedureVia(INFINITE, {
        cache: null,
        req: { method: 'GET', url: BATCH_URL, headers: { [FEED_GO_HANDED_BACK_HEADER]: '1' } },
      })
    ).toBe('ssr');
  });

  it('classifies an HTTP call with no readable request as other', () => {
    expect(trpcProcedureVia(INFINITE, { ...http, req: undefined })).toBe('other');
    expect(trpcProcedureVia(INFINITE, { ...http, req: null })).toBe('other');
  });

  it('gives every other path the constant placeholder, whatever its request', () => {
    const shapes = [
      { cache: null, req: undefined },
      { ...http, req: { method: 'GET', url: BATCH_URL, headers: {} } },
      { ...http, req: { method: 'GET', url: UNBATCHED_URL, headers: {} } },
      { ...http, req: { method: 'POST', url: '/api/trpc/image.getInfinite', headers: {} } },
      {
        ...http,
        req: { method: 'GET', url: UNBATCHED_URL, headers: { [FEED_GO_HANDED_BACK_HEADER]: '1' } },
      },
    ];
    for (const path of ['image.get', 'image.getImagesAsPostsInfinite', 'model.getAll', 'q']) {
      for (const input of shapes) expect(trpcProcedureVia(path, input)).toBe('-');
    }
  });
});
