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
