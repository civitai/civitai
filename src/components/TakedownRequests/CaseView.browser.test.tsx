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

const renderCase = (served: object, onSend?: (body: { values: unknown }) => void) => {
  // The case is read and updated over fetch, the only fake.
  vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json(served);
    onSend?.(JSON.parse(String(init.body)));
    return Response.json(
      { message: 'x', fieldErrors: { note: 'This answer is too long.' } },
      { status: 400 }
    );
  });
  render(
    <MantineProvider theme={theme}>
      <CaseView publicRef={view.publicRef} />
    </MantineProvider>
  );
};

const NOT_SENT = 'This update was not sent.';
const FIX = 'Please fix the answers marked above and submit again.';

test.each([
  ['an open case', {}, `${NOT_SENT} Your case is still open. ${FIX}`],
  [
    'a decided case',
    { decided: { decision: 'granted', at: '2026-12-02T00:00:00.000Z' } },
    `${NOT_SENT} ${FIX}`,
  ],
  [
    'a closed case',
    { state: { id: 'closed', label: 'Closed', terminal: true } },
    `${NOT_SENT} ${FIX}`,
  ],
])('a refused update to %s says what was not sent', async (_, over, text) => {
  renderCase({ ...view, ...over });
  await page.getByRole('button', { name: 'Add information' }).click();
  await expect.element(page.getByText(text, { exact: true })).toBeVisible();
  await expect.element(page.getByText('This answer is too long.')).toBeVisible();
});

/** Types as the browser does for a paste, so an input's maxlength would cut it. */
async function paste(label: string, text: string) {
  const input = page.getByLabelText(label);
  await expect.element(input).toBeVisible();
  (input.element() as HTMLElement).focus();
  document.execCommand('insertText', false, text);
}

test('a long paste is sent whole, and stays on the page when it is refused', async () => {
  const sent: { values: unknown }[] = [];
  const fields = [
    { id: 'urls', label: 'Links', kind: 'urlList', help: 'Full links only.' },
    { id: 'note', label: 'Note', kind: 'textarea' },
    { id: 'signature', label: 'Signature', kind: 'signature' },
  ];
  renderCase({ ...view, actions: [{ ...view.actions[0], fields }] }, (body) => sent.push(body));

  const urls = Array.from({ length: 30 }, (_, i) => `https://civitai.com/${i}/`.padEnd(900, 'a'));
  const note = 'b'.repeat(20_050);
  const signature = 'c'.repeat(20_050);
  await paste('Links', urls.join('\n'));
  await paste('Note', note);
  await paste('Signature', signature);
  await expect
    .element(page.getByText('Full links only. Up to 200 links, one per line.', { exact: false }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Add information' }).click();

  await expect.element(page.getByText(NOT_SENT, { exact: false })).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0].values).toEqual({ urls, note, signature });
  expect((page.getByLabelText('Note').element() as HTMLTextAreaElement).value).toBe(note);
});
