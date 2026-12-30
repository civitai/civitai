import { beforeAll, describe, expect, it, vi } from 'vitest';
import { modActionResponse } from '@civitai/moderation';
import { setEnv } from '~/__tests__/mocks/env.mock';
import type * as TakedownRequests from '~/server/services/takedown-requests.service';

// The moderator app is the network boundary: fetch is the only fake. Stubbed before the module loads,
// because the client keeps the fetch it was built with.
const fetchMock = vi.fn<typeof fetch>();
let getRequestForms: typeof TakedownRequests.getRequestForms;
let runCaseTick: typeof TakedownRequests.runCaseTick;
let submitRequest: typeof TakedownRequests.submitRequest;

beforeAll(async () => {
  vi.stubGlobal('fetch', fetchMock);
  setEnv({
    MOD_CASES_TOKEN: 'cases-token',
    MODERATOR_APP_URL: 'https://mod.example',
    MODERATOR_APP_INTERNAL_URL: '',
  });
  ({ getRequestForms, runCaseTick, submitRequest } = await import(
    '~/server/services/takedown-requests.service'
  ));
});

const form = (key: string, mailbox: unknown) => ({
  key,
  title: key,
  mailbox,
  fields: [{ id: 'email', label: 'Email', kind: 'email', required: true }],
});

describe('getRequestForms', () => {
  it('keeps the other forms up when one definition has a bad mailbox', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify(
            modActionResponse({
              definitions: [
                form('dmca-notice', 'dmca@civitai.com'),
                form('likeness-claim', 'not an email'),
              ],
            })
          )
        )
    );
    const forms = await getRequestForms();
    expect(forms.map((f) => f.key)).toEqual(['dmca-notice']);
    expect(forms[0].mailbox).toBe('dmca@civitai.com');
  });
});

describe('submitRequest', () => {
  it.each([
    ['queued', false],
    ['duplicate', false],
    ['error', true],
    ['capped', false],
    ['no-address', true],
    ['no-notice', true],
    [undefined, false],
  ])('receipt %s: receiptUnsent %s', async (receipt, receiptUnsent) => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify(modActionResponse({ publicRef: 'TD-26-AAAAAA', receipt })))
    );
    await expect(
      submitRequest({
        processKey: 'likeness-claim',
        submissionId: 'a3f1c1de-7f4c-4b53-9d0c-2f2f0f3a9b11',
        turnstileToken: 'token',
        ip: '203.0.113.1',
        values: {},
      })
    ).resolves.toEqual({ ok: true, publicRef: 'TD-26-AAAAAA', receiptUnsent });
  });
});

describe('runCaseTick', () => {
  it('reads the counts from inside the moderator app answer', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify(modActionResponse({ evaluated: 3, alerted: 1, overdue: 0, unsent: 2 }))
        )
    );
    await expect(runCaseTick()).resolves.toEqual({
      evaluated: 3,
      alerted: 1,
      overdue: 0,
      unsent: 2,
    });
  });
});

describe('submitRequest', () => {
  const link = (length: number) => 'https://civitai.com/'.padEnd(length, 'a');
  const submit = (values: Record<string, unknown>) => {
    fetchMock.mockClear();
    fetchMock.mockImplementation(
      async () => new Response(JSON.stringify(modActionResponse({ publicRef: 'TD-26-ABC123' })))
    );
    return submitRequest({
      processKey: 'dmca-notice',
      submissionId: crypto.randomUUID(),
      turnstileToken: 'token',
      ip: '203.0.113.9',
      values,
    });
  };

  it('files answers at every limit whole', async () => {
    const values = { urls: Array(200).fill(link(2_000)), statement: 'a'.repeat(20_000) };
    await expect(submit(values)).resolves.toMatchObject({ ok: true, publicRef: 'TD-26-ABC123' });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).values).toEqual(values);
  });

  it.each([
    ['text', 'a'.repeat(20_001), 'This answer is too long. The limit is 20,000 characters.'],
    [
      'number of links',
      Array(201).fill(link(30)),
      'Too many links. The limit is 200 per request. Please send the rest in another request.',
    ],
    [
      'length of one link',
      [...Array(11).fill(link(30)), link(2_001)],
      'Link number 12 is too long. The limit is 2,000 characters per link.',
    ],
  ])('refuses an answer past the limit on %s, and files nothing', async (_, answer, message) => {
    await expect(submit({ answer })).resolves.toMatchObject({
      ok: false,
      status: 400,
      fieldErrors: { answer: message },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses an answer of a shape no form sends, and files nothing', async () => {
    await expect(submit({ answer: { nested: 'x' } })).resolves.toEqual({
      ok: false,
      status: 400,
      message: 'Some answers could not be read.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
