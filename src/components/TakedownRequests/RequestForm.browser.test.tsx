import { MantineProvider } from '@mantine/core';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import type * as TurnstileModule from '~/components/TurnstileWidget/TurnstileWidget';
import { theme } from '~/providers/ThemeProvider';
import type { RequestForm as Form } from '~/server/services/takedown-requests.service';
import type * as TrpcModule from '~/utils/trpc';
import { makeTrpcProxy } from '../../../test/trpcProxyStub';

// The network (tRPC, Cloudflare) is the only fake.
const net = vi.hoisted(() => ({ sent: [] as { values: Record<string, unknown> }[] }));
const REFUSED = {
  ok: false,
  message: 'Some answers are too long.',
  fieldErrors: { statement: 'This answer is too long.' },
  status: 400,
};

vi.mock('~/utils/trpc', async (importOriginal) => ({
  ...(await importOriginal<typeof TrpcModule>()),
  trpc: makeTrpcProxy({
    'takedownRequest.submit': {
      useMutation: () => {
        const [data, setData] = useState<unknown>();
        return {
          data,
          isPending: false,
          error: null,
          mutate: (input: { values: Record<string, unknown> }) => {
            net.sent.push(input);
            setData(REFUSED);
          },
        };
      },
    },
  }),
}));
vi.mock('~/components/TurnstileWidget/TurnstileWidget', async (importOriginal) => ({
  ...(await importOriginal<typeof TurnstileModule>()),
  TurnstileWidget: ({ onSuccess }: { onSuccess: (token: string) => void }) => (
    <button type="button" onClick={() => onSuccess('token')}>
      Pass check
    </button>
  ),
}));

const { SignedOutSessionProvider } = await import(
  '~/components/CivitaiWrapped/CivitaiSessionProvider'
);
const { RequestForm } = await import('./RequestForm');

const form: Form = {
  key: 'dmca-notice',
  title: 'DMCA notice',
  mailbox: 'dmca@civitai.com',
  fields: [
    { id: 'urls', label: 'Links', kind: 'urlList', required: true, help: 'Full links only.' },
    { id: 'statement', label: 'Statement', kind: 'textarea', required: true },
    { id: 'signature', label: 'Signature', kind: 'signature', required: true },
  ],
};

beforeEach(() => void (net.sent.length = 0));

/** Types as the browser does for a paste, so an input's maxlength would cut it. */
function paste(label: string, text: string) {
  const input = page.getByLabelText(label).element() as HTMLInputElement;
  input.focus();
  document.execCommand('insertText', false, text);
}

test('a long paste reaches the server whole, and a refusal says nothing was sent', async () => {
  render(
    <MantineProvider theme={theme}>
      <SignedOutSessionProvider>
        <RequestForm form={form} />
      </SignedOutSessionProvider>
    </MantineProvider>
  );
  await expect
    .element(page.getByText('Full links only. Up to 200 links, one per line.', { exact: false }))
    .toBeVisible();

  const links = Array.from({ length: 30 }, (_, i) => `https://civitai.com/${i}/`.padEnd(900, 'a'));
  const statement = 'b'.repeat(20_050);
  const signature = 'c'.repeat(20_050);
  paste('Links', links.join('\n'));
  paste('Statement', statement);
  paste('Signature', signature);
  await page.getByRole('button', { name: 'Pass check' }).click();
  await page.getByRole('button', { name: 'Submit' }).click();

  await expect
    .element(
      page.getByText(
        'Your request was not sent. Please fix the answers marked above and submit again.'
      )
    )
    .toBeVisible();
  await expect.element(page.getByText('This answer is too long.')).toBeVisible();
  expect(net.sent).toHaveLength(1);
  expect(net.sent[0].values).toEqual({ urls: links, statement, signature });
  expect((page.getByLabelText('Statement').element() as HTMLTextAreaElement).value).toBe(statement);
});
