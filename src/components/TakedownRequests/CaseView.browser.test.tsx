import { MantineProvider } from '@mantine/core';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { theme } from '~/providers/ThemeProvider';
import { CaseView } from './CaseView';

afterEach(() => vi.unstubAllGlobals());

const view = {
  publicRef: 'TD-26-ABC123',
  title: 'DMCA notice',
  role: 'claimant',
  state: { id: 'received', label: 'Received', terminal: false },
  receivedAt: '2026-12-01T00:00:00.000Z',
  items: [],
  actions: [
    {
      id: 'add-info',
      label: 'Add information',
      fields: [{ id: 'note', label: 'Note', kind: 'text' }],
    },
  ],
};

test.each([
  ['an open case', null, 'This update was not sent. Your case is still open. Please fix'],
  [
    'a decided case',
    { decision: 'granted', at: '2026-12-02T00:00:00.000Z' },
    'This update was not sent. Please fix',
  ],
])('a refused update to %s says what was not sent', async (_, decided, text) => {
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) =>
    init?.method === 'POST'
      ? Response.json(
          { message: 'x', fieldErrors: { note: 'This answer is too long.' } },
          { status: 400 }
        )
      : Response.json({ ...view, decided })
  );
  render(
    <MantineProvider theme={theme}>
      <CaseView publicRef={view.publicRef} />
    </MantineProvider>
  );
  await page.getByRole('button', { name: 'Add information' }).click();
  await expect.element(page.getByText(text, { exact: false })).toBeVisible();
  await expect.element(page.getByText('This answer is too long.')).toBeVisible();
});
