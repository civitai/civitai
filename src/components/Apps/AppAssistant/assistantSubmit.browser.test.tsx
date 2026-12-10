import JSZip from 'jszip';
import { describe, expect, test, vi } from 'vitest';
import type { ChatToolResult } from '@civitai/components-chat/civitai-chat';
import { createAssistantGate } from '~/components/Apps/AppAssistant/assistantGate';
import type { PreparedSubmit, SubmitReceipt } from '~/components/Apps/AppAssistant/assistantSubmit';
import {
  SAMPLE_NOT_AGREED,
  SUBMIT_NEEDS_READY,
  manifestResubmitSource,
  submitNotChosen,
  type ResubmitSource,
} from '@civitai/app-assistant';
import { REPLACE_DURING_APPROVE_CODE } from '~/shared/utils/publish-request-replaced';
import {
  BEING_APPROVED,
  LISTING_FOLLOW_UP_BUTTON,
  SUBMIT_REPLACING_BUTTON_TEXT,
  replacesLine,
  stillInReviewVersion,
  SubmitError,
  listingNoticeOf,
  sendForReview,
  submitBundleFromExport,
  submittedListingFrom,
} from '~/components/Apps/AppAssistant/assistantSubmit';

const SANDBOX = 'sbx-0123456789ab';
const APP = 'prompt-randomizer';
const MANIFEST = { blockId: APP, name: 'Prompt Randomizer', version: '0.1.0' };
const conv = { conversationId: 'c', reply: 1 };
const ctx = { signal: new AbortController().signal, conversationId: 'c', files: [] };

/** The app's export, as the sandbox service zips it: everything under `<app>/`. */
async function exportOf(files: Record<string, string>, app = APP): Promise<Blob> {
  const zip = new JSZip();
  zip.folder(app);
  for (const [path, content] of Object.entries(files)) zip.file(`${app}/${path}`, content);
  return zip.generateAsync({ type: 'blob' });
}

const APP_FILES = {
  'block.manifest.json': JSON.stringify(MANIFEST),
  'package.json': '{"name":"prompt-randomizer"}',
  'src/main.ts': 'export {};',
};

/** A finished call as the page hears of it. */
const result = (name: string, output: unknown, extra: Partial<ChatToolResult> = {}) => ({
  name,
  input: name === 'sandbox__run_command' ? extra.input : {},
  output,
  isError: false,
  ...extra,
});

/** Every check report_ready asks for, passed, then report_ready itself, as the page's gate hears of them. */
async function passChecks(gate: ReturnType<typeof createAssistantGate>) {
  await passChecksOnly(gate);
  const input = { data: 'civitai' };
  await gate.beforeToolCall('report_ready', input, conv);
  const ready = await gate.tools.report_ready.execute(input, ctx);
  gate.onToolResult(result('report_ready', ready, { input }));
}

/** The checks alone: report_ready not yet called. */
async function passChecksOnly(gate: ReturnType<typeof createAssistantGate>) {
  const items = [{ label: 'Randomize a prompt', done: true }];
  gate.beforeToolCall('set_checklist', { items }, conv);
  const shown = await gate.tools.set_checklist.execute({ items }, ctx);
  gate.onToolResult(result('set_checklist', shown, { input: { items } }));
  for (const [name, input, output] of [
    ['sandbox__preview_check', {}, 'render: ok'],
    ['sandbox__run_command', { command: `cd ${APP} && npm test` }, 'exit_code: 0'],
    ['sandbox__run_command', { command: `cd ${APP} && npx tsc --noEmit` }, 'exit_code: 0'],
  ] as const) {
    gate.beforeToolCall(name, input, conv);
    gate.onToolResult(result(name, output, { input }));
  }
}

type Send = (prepared: PreparedSubmit) => Promise<SubmitReceipt>;

function setup({
  send = vi.fn<Send>(async () => ({ publishRequestId: 'pubreq_1', slug: APP, version: '0.1.0' })),
  files = APP_FILES,
  openApp,
  sent,
  followUp,
  resubmit,
}: {
  resubmit?: ResubmitSource;
  send?: Send;
  files?: Record<string, string>;
  /** The open app's key, for the chosen-app gate; unset, the gate is off. */
  openApp?: () => string | null;
  sent?: (receipt: SubmitReceipt, app: string) => void;
  followUp?: () => Promise<boolean>;
} = {}) {
  const prepare = vi.fn(async (sandbox: string) => {
    expect(sandbox).toBe(SANDBOX);
    return submitBundleFromExport(await exportOf(files), APP);
  });
  const gate = createAssistantGate({
    currentApp: () => SANDBOX,
    submit: { prepare, send, ...(sent ? { sent } : {}), ...(followUp ? { followUp } : {}) },
    ...(openApp ? { openApp } : {}),
    ...(resubmit ? { resubmit } : {}),
  });
  return { gate, prepare, send };
}

/** Calls submit_for_review through the gate, as a reply would, and tells the page of the result. */
async function offer(gate: ReturnType<typeof createAssistantGate>) {
  const decision = await gate.beforeToolCall('submit_for_review', {}, conv);
  if (decision && 'refuse' in decision) {
    gate.onToolResult({
      ...result('submit_for_review', null),
      isError: true,
      refused: decision.refuse,
    });
    return { refused: decision.refuse, output: undefined };
  }
  const output = await gate.tools.submit_for_review.execute({}, ctx);
  gate.onToolResult(result('submit_for_review', output));
  return { refused: null, output };
}

const render = (gate: ReturnType<typeof createAssistantGate>, output: unknown) =>
  gate.tools.submit_for_review.render?.({
    name: 'submit_for_review',
    input: {},
    state: 'done',
    output,
  }) as HTMLElement | undefined;

const submitButton = (card: HTMLElement | undefined) =>
  [...(card?.querySelectorAll('button') ?? [])].find(
    (b) => b.textContent === 'Submit for review'
  ) ?? null;

describe('Submit for review', () => {
  test('the gate offers submit_for_review, which submits nothing by itself', async () => {
    const { gate, send, prepare } = setup();
    expect(Object.keys(gate.tools)).toContain('submit_for_review');
    await passChecks(gate);
    const { output } = await offer(gate);
    expect(output).toMatchObject({ awaitsUser: true, submit: expect.any(String) });
    expect(send).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  });

  test('is refused, with no button, until the app passed the checks', async () => {
    const { gate, send } = setup();
    const { refused } = await offer(gate);
    expect(refused).toBe(SUBMIT_NEEDS_READY);
    // A refused call shows the chat's own card, never a button.
    expect(
      gate.tools.submit_for_review.render?.({
        name: 'submit_for_review',
        input: {},
        state: 'error',
        error: refused!,
      })
    ).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  test('waits on report_ready: every check passed is not enough, and a refused report_ready (sample data never agreed) leaves it refused', async () => {
    const { gate } = setup();
    await passChecksOnly(gate);
    expect((await offer(gate)).refused).toBe(SUBMIT_NEEDS_READY);
    const sample = { data: 'sample' };
    const decision = await gate.beforeToolCall('report_ready', sample, conv);
    expect(decision).toMatchObject({ refuse: expect.stringContaining(SAMPLE_NOT_AGREED) });
    expect((await offer(gate)).refused).toBe(SUBMIT_NEEDS_READY);
  });

  test('a file change after the checks refuses it again', async () => {
    const { gate } = setup();
    await passChecks(gate);
    gate.beforeToolCall('sandbox__write_file', { path: 'a' }, conv);
    gate.onToolResult(result('sandbox__write_file', 'ok'));
    expect((await offer(gate)).refused).toMatch(/sandbox__preview_check: it has not run/);
  });

  test('shows the app’s name and version, and the press sends that bundle to the review route', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ publishRequestId: 'pubreq_1', slug: APP, version: '0.1.0' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate, prepare } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      files: {
        ...APP_FILES,
        'scratch/probe.ts': 'probe',
        'prompt-randomizer-0.1.0.zip': 'an earlier package',
      },
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(card.querySelector('[data-testid="app-assistant-submit-what"]')?.textContent).toBe(
        'Prompt Randomizer 0.1.0 (prompt-randomizer)'
      );
      // The same card on every render: the chat renders it again on every change.
      expect(render(gate, output)).toBe(card);
      expect(fetchImpl).not.toHaveBeenCalled();

      submitButton(card)!.click();
      await expect
        .poll(() => card.querySelector('[role="status"]')?.textContent)
        .toBe(
          'Submitted Prompt Randomizer 0.1.0 for review. It is built first; once the build passes, a moderator reviews it before it goes live in the App Store.'
        );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0];
      expect(url).toBe('/api/blocks/submit-version');
      expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
      const { bundleBase64 } = JSON.parse(String(init?.body)) as { bundleBase64: string };
      const sent = await JSZip.loadAsync(bundleBase64, { base64: true });
      // The app's files at the root, as `civitai app submit` packages them.
      expect(
        Object.keys(sent.files)
          .filter((p) => !sent.files[p].dir)
          .sort()
      ).toEqual(['block.manifest.json', 'package.json', 'src/main.ts']);
      expect(JSON.parse(await sent.file('block.manifest.json')!.async('string'))).toEqual(MANIFEST);
      expect(submitButton(card)).toBeNull();
    } finally {
      card.remove();
    }
  });

  // Release notes: the card's optional "What's new" box goes out as `changelog`, and survives a
  // refused press (the card re-renders). Left empty, the body carries no `changelog` at all.
  test('the typed "What\'s new" is sent with the bundle, and kept across a refused press', async () => {
    const replies = [
      new Response(JSON.stringify({ message: 'slow down' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify({ publishRequestId: 'pubreq_2', slug: APP, version: '0.1.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ];
    const fetchImpl = vi.fn<typeof fetch>(async () => replies.shift()!);
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      const box = () =>
        card.querySelector<HTMLTextAreaElement>('[data-testid="app-assistant-submit-changelog"]')!;
      box().value = '  Randomizes negative prompts too.  ';
      box().dispatchEvent(new Event('input'));
      submitButton(card)!.click();
      await expect.poll(() => fetchImpl.mock.calls.length).toBe(1);
      await expect.poll(() => submitButton(card)).not.toBeNull();
      expect(box().value).toBe('  Randomizes negative prompts too.  ');
      submitButton(card)!.click();
      await expect.poll(() => fetchImpl.mock.calls.length).toBe(2);
      for (const [, init] of fetchImpl.mock.calls) {
        expect(JSON.parse(String(init?.body)).changelog).toBe('Randomizes negative prompts too.');
      }
    } finally {
      card.remove();
    }
  });

  test('an empty "What\'s new" sends no changelog', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({ publishRequestId: 'pubreq_3', slug: APP, version: '0.1.0' }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    await sendForReview(
      { bundle: new Blob(['x']), manifest: MANIFEST, changelog: '   ' },
      fetchImpl
    );
    expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).not.toHaveProperty('changelog');
  });

  /**
   * 🔴 WARN AT SUBMIT. The submit still goes through (the developer can add art while it
   * waits), but when the route says a moderator cannot approve it until the listing has an
   * icon and a cover, the sent card says so in plain words — and lists what else is
   * recommended, without repeating the icon/cover items the next step already names.
   */
  test('🔴 a submit whose listing has no icon or cover goes through, and the card says what approval waits on', async () => {
    const nextStep =
      "Add an icon and a cover on your listing's Media tab before a moderator can approve it.";
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_1',
            slug: APP,
            version: '0.1.0',
            status: 'pending',
            listing: {
              approvalBlocked: true,
              missing: ['icon', 'cover'],
              nextStep,
              problems: [
                {
                  code: 'missing-icon',
                  label: 'Missing icon (required before publishing)',
                  severity: 'blocking',
                },
                {
                  code: 'missing-cover',
                  label: 'Missing cover image (required before publishing)',
                  severity: 'blocking',
                },
                {
                  code: 'no-screenshots',
                  label: 'No screenshots (recommended, optional)',
                  severity: 'advisory',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect
        .poll(() => card.querySelector('[role="status"]')?.textContent)
        .toBe(
          'Submitted Prompt Randomizer 0.1.0 for review. It is built first; once the build passes, a moderator reviews it before it goes live in the App Store.'
        );
      const next = card.querySelector('[data-testid="app-assistant-submit-listing-next-step"]');
      expect(next?.textContent).toBe(nextStep);
      expect(next?.getAttribute('role')).toBe('alert');
      const recommended = card.querySelector(
        '[data-testid="app-assistant-submit-listing-recommended"]'
      );
      expect(recommended?.textContent).toContain('No screenshots (recommended, optional)');
      // The icon/cover items are what the next step already says; not repeated.
      expect(card.textContent).not.toContain('Missing icon (required before publishing)');
      expect(submitButton(card)).toBeNull();
    } finally {
      card.remove();
    }
  });

  /**
   * 🔴 An update to a listing that went live WITHOUT art: approval is not blocked (the version
   * approve does not publish it), so there is no next step — and the missing icon must still
   * be said, as a required item. Dropping the floor problems unconditionally said nothing.
   */
  test('🔴 not blocked but missing art (a grandfathered live listing): the missing icon is still listed', async () => {
    const icon = {
      code: 'missing-icon',
      label: 'Missing icon (required before publishing)',
      severity: 'blocking',
    };
    const notBlocked = listingNoticeOf({
      approvalBlocked: false,
      missing: ['icon'],
      nextStep: null,
      problems: [icon],
    });
    expect(notBlocked).toEqual({
      approvalBlocked: false,
      nextStep: null,
      required: ['Missing icon (required before publishing)'],
      recommended: [],
      problems: [{ code: 'missing-icon', blocking: true }],
    });
    // Control: when the next step IS shown, the same problem is not repeated under it.
    expect(
      listingNoticeOf({
        approvalBlocked: true,
        missing: ['icon'],
        nextStep: "Add an icon on your listing's Media tab before a moderator can approve it.",
        problems: [icon],
      })?.required
    ).toEqual([]);
  });

  test('🔴 no listing row yet: a next step without a blocked approval is shown, and the icon/cover items it words are not repeated', () => {
    const nextStep =
      "Your app has no store listing yet. Once it is approved, add an icon and a cover on its listing's Media tab.";
    expect(
      listingNoticeOf({
        approvalBlocked: false,
        missing: ['icon', 'cover'],
        nextStep,
        problems: [
          {
            code: 'missing-icon',
            label: 'Missing icon (required before publishing)',
            severity: 'blocking',
          },
          {
            code: 'missing-cover',
            label: 'Missing cover image (required before publishing)',
            severity: 'blocking',
          },
        ],
      })
    ).toEqual({
      approvalBlocked: false,
      nextStep,
      required: [],
      recommended: [],
      // The card leaves out what the next step words; the assistant is still told every problem.
      problems: [
        { code: 'missing-icon', blocking: true },
        { code: 'missing-cover', blocking: true },
      ],
    });
  });

  test('🔴 the sent card for a not-blocked, art-less listing shows the missing icon as an alert', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_1',
            slug: APP,
            version: '0.1.0',
            listing: {
              approvalBlocked: false,
              missing: ['icon'],
              nextStep: null,
              problems: [
                {
                  code: 'missing-icon',
                  label: 'Missing icon (required before publishing)',
                  severity: 'blocking',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect.poll(() => card.querySelector('[role="status"]')).not.toBeNull();
      expect(
        card.querySelector('[data-testid="app-assistant-submit-listing-next-step"]')
      ).toBeNull();
      const alerts = [...card.querySelectorAll('[role="alert"]')].map((e) => e.textContent);
      expect(alerts).toContain('Missing icon (required before publishing)');
    } finally {
      card.remove();
    }
  });

  /**
   * 🔴 The listing's problems reach the next reply. A sent card listed what the listing still
   * needed, the model was never told, and the user had no way to act on it from the chat: the page
   * now hands the receipt over (`sent`, codes only) and offers a press that asks App Assistant.
   */
  test('🔴 a sent submit hands its listing problems to the page, and offers to ask App Assistant', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_1',
            slug: APP,
            version: '0.1.0',
            listing: {
              approvalBlocked: true,
              missing: ['cover'],
              nextStep:
                "Add a cover on your listing's Media tab before a moderator can approve it.",
              problems: [
                { code: 'missing-cover', label: 'Missing cover image', severity: 'blocking' },
                { code: 'empty-tagline', label: 'Missing tagline', severity: 'advisory' },
                // A code a newer civitai might add: shown on the card, never told to the model.
                { code: 'some-new-code', label: 'Something new', severity: 'advisory' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const sent = vi.fn<(receipt: SubmitReceipt, app: string) => void>();
    const followUp = vi.fn(async () => true);
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      sent,
      followUp,
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect.poll(() => sent.mock.calls.length).toBe(1);
      const [receipt, app] = sent.mock.calls[0]!;
      expect(app).toBe(APP);
      expect(submittedListingFrom(receipt, app)).toEqual({
        app: APP,
        version: '0.1.0',
        approvalBlocked: true,
        problems: [
          { code: 'missing-cover', blocking: true },
          { code: 'empty-tagline', blocking: false },
        ],
      });
      const help = card.querySelector<HTMLButtonElement>(
        '[data-testid="app-assistant-submit-listing-follow-up"]'
      );
      expect(help?.textContent).toBe(LISTING_FOLLOW_UP_BUTTON);
      help!.click();
      help!.click();
      expect(followUp).toHaveBeenCalledTimes(1);
    } finally {
      card.remove();
    }
  });

  test('a listing whose only open item is a scan still running offers no follow-up', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_1',
            slug: APP,
            version: '0.1.0',
            listing: {
              approvalBlocked: false,
              missing: [],
              nextStep: null,
              problems: [
                {
                  code: 'scanning-media',
                  label: 'Icon is still being scanned',
                  severity: 'advisory',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      followUp: vi.fn(),
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect
        .poll(() => card.querySelector('[data-testid="app-assistant-submit-listing-recommended"]'))
        .not.toBeNull();
      expect(
        card.querySelector('[data-testid="app-assistant-submit-listing-follow-up"]')
      ).toBeNull();
    } finally {
      card.remove();
    }
  });

  test('a listing ready for approval adds nothing to the sent card', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_1',
            slug: APP,
            version: '0.1.0',
            listing: { approvalBlocked: false, missing: [], nextStep: null, problems: [] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      followUp: vi.fn(),
    });
    await passChecks(gate);
    const { output } = await offer(gate);
    const card = render(gate, output)!;
    document.body.append(card);
    try {
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect.poll(() => card.querySelector('[role="status"]')).not.toBeNull();
      expect(
        card.querySelector('[data-testid="app-assistant-submit-listing-next-step"]')
      ).toBeNull();
      expect(
        card.querySelector('[data-testid="app-assistant-submit-listing-recommended"]')
      ).toBeNull();
      // Nothing left to fix: no press asks App Assistant about it.
      expect(
        card.querySelector('[data-testid="app-assistant-submit-listing-follow-up"]')
      ).toBeNull();
    } finally {
      card.remove();
    }
  });

  test('a card the chat shows before the page hears of the call gets its button once it does', async () => {
    const { gate } = setup();
    await passChecks(gate);
    await gate.beforeToolCall('submit_for_review', {}, conv);
    const output = await gate.tools.submit_for_review.execute({}, ctx);
    const card = render(gate, output)!;
    expect(submitButton(card)).toBeNull();
    gate.onToolResult(result('submit_for_review', output));
    await expect.poll(() => submitButton(card)).not.toBeNull();
  });

  test('a user the route refuses sees why, and cannot press again', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ message: 'Apps are restricted to the Civitai team' }), {
          status: 403,
        })
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
    });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    await expect.poll(() => submitButton(card)).not.toBeNull();
    submitButton(card)!.click();
    await expect
      .poll(() => card.querySelector('[role="alert"]')?.textContent)
      .toBe(
        'Not submitted: Apps are restricted to the Civitai team. Your account cannot submit apps for review.'
      );
    expect(submitButton(card)).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('a version in review being approved right now (409) says to press again once it finishes, never a CLI command', async () => {
    // The route's answer when a moderator's approve of the version this would replace is running.
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            message:
              'a moderator is approving the version of prompt-randomizer that is in review right now, so it cannot be replaced; once that finishes, submit again',
            code: REPLACE_DURING_APPROVE_CODE,
          }),
          { status: 409 }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
    });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    await expect.poll(() => submitButton(card)).not.toBeNull();
    submitButton(card)!.click();
    await expect.poll(() => card.querySelector('[role="alert"]')?.textContent).toBe(BEING_APPROVED);
    expect(card.textContent).not.toMatch(/civitai app|pubreq_/);
  });

  // RESUBMIT REPLACES: with a version of the user's in review, the card says the submit replaces
  // it, the press sends it as any submit, and the sent card names the version it replaced.
  test('a version in review: the button says this update replaces it, and the sent card names it', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            publishRequestId: 'pubreq_2',
            slug: APP,
            version: '0.1.0',
            replaced: { publishRequestId: 'pubreq_1', version: '0.0.9' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    );
    const { gate } = setup({
      send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      resubmit: manifestResubmitSource({
        inReview: async () => ({ version: '0.0.9' }),
        readManifest: async () => APP_FILES['block.manifest.json'],
        writeManifest: async () => undefined,
      }),
    });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    const replacing = () =>
      [...card.querySelectorAll('button')].find(
        (b) => b.textContent === SUBMIT_REPLACING_BUTTON_TEXT
      ) ?? null;
    await expect.poll(replacing).not.toBeNull();
    expect(submitButton(card)).toBeNull();
    expect(card.querySelector('[data-testid="app-assistant-submit-replaces"]')?.textContent).toBe(
      replacesLine({ version: '0.0.9' })
    );
    replacing()!.click();
    await expect
      .poll(() => card.querySelector('[role="status"]')?.textContent)
      .toBe(
        'Submitted Prompt Randomizer 0.1.0 for review, replacing version 0.0.9. It is built first; once the build passes, a moderator reviews it before it goes live in the App Store.'
      );
  });

  test('a bundle that still declares the version in review gets no button', async () => {
    const send = vi.fn<Send>();
    const { gate } = setup({
      send,
      // The bump the offer made did not reach the app's files the bundle is made from.
      resubmit: manifestResubmitSource({
        inReview: async () => ({ version: '0.1.0' }),
        readManifest: async () => APP_FILES['block.manifest.json'],
        writeManifest: async () => undefined,
      }),
    });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    await expect
      .poll(() => card.querySelector('[role="alert"]')?.textContent)
      .toBe(stillInReviewVersion('0.1.0'));
    expect(card.querySelector('button')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  test('an app name another account owns is told in plain words, naming no one', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            message: 'app prompt-randomizer is owned by another user; choose a different blockId',
          }),
          { status: 400 }
        )
    );
    await expect(
      sendForReview({ bundle: new Blob(['x']), manifest: MANIFEST }, fetchImpl)
    ).rejects.toThrow(
      'Not submitted: an app with this name already belongs to another account. Ask App Assistant to give your app a different name, then submit again.'
    );
  });

  test('a bundle missing staff platform updates (409) says to bring them in, never the CLI override', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            message:
              'this bundle does not contain a platform update … or submit with --allow-unmerged-platform-update …',
            code: 'platform_update_missing',
            details: {
              updates: [{ id: 'apu_1', reason: 'Fix', by: 'mod-jane', paths: ['src/a.ts'] }],
            },
          }),
          { status: 409 }
        )
    );
    await expect(
      sendForReview({ bundle: new Blob(['x']), manifest: MANIFEST }, fetchImpl)
    ).rejects.toThrow(
      'Not submitted: this app does not contain the latest updates from Civitai staff yet (apu_1). Ask App Assistant to bring in the platform updates, then submit again.'
    );
  });

  test('any other refusal that names a CLI command is told in plain words', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ message: 'run `civitai app doctor` and try again' }), {
          status: 400,
        })
    );
    await expect(
      sendForReview({ bundle: new Blob(['x']), manifest: MANIFEST }, fetchImpl)
    ).rejects.toThrow(
      'Not submitted: the submission was refused. Ask App Assistant to check the app, then submit again.'
    );
    // Control: a refusal without a command is passed on with what to do.
    fetchImpl.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'manifest.name must be a non-empty string' }), {
        status: 400,
      })
    );
    await expect(
      sendForReview({ bundle: new Blob(['x']), manifest: MANIFEST }, fetchImpl)
    ).rejects.toThrow(
      'Not submitted: manifest.name must be a non-empty string. Ask App Assistant to fix this, then submit again.'
    );
  });

  test('a send that fails after the offer closed gives no button back', async () => {
    let fail!: (error: unknown) => void;
    const send = vi.fn<Send>(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        })
    );
    const { gate } = setup({ send });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    await expect.poll(() => submitButton(card)).not.toBeNull();
    submitButton(card)!.click();
    await expect.poll(() => send.mock.calls.length).toBe(1);
    // The conversation moves on while the bundle is on its way.
    gate.onToolResult(result('sandbox__write_file', 'ok'));
    fail(new SubmitError('Civitai could not be reached. Try again in a moment.', 0));
    await expect
      .poll(() => card.querySelector('[role="alert"]')?.textContent)
      .toBe('Civitai could not be reached. Try again in a moment.');
    expect(submitButton(card)).toBeNull();
    expect(card.textContent).toMatch(/Ask App Assistant to submit the app again\.$/);
  });

  test('a 403 for how the request came is shown as the server says it, not as the account', async () => {
    for (const [body, shown] of [
      [
        { message: 'Cross-origin request blocked' },
        'Submitting was refused: Cross-origin request blocked',
      ],
      [
        { error: 'This action requires a signed-in session or a full-access personal API key' },
        'Submitting was refused: This action requires a signed-in session or a full-access personal API key',
      ],
    ] as const) {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify(body), { status: 403 })
      );
      const { gate } = setup({
        send: vi.fn((prepared: PreparedSubmit) => sendForReview(prepared, fetchImpl)),
      });
      await passChecks(gate);
      const card = render(gate, (await offer(gate)).output)!;
      await expect.poll(() => submitButton(card)).not.toBeNull();
      submitButton(card)!.click();
      await expect.poll(() => card.querySelector('[role="alert"]')?.textContent).toBe(shown);
      expect(card.textContent).not.toMatch(/Your account cannot submit apps/);
      expect(submitButton(card)).toBeNull();
    }
  });

  test('a failed submit says what went wrong and leaves the button to try again', async () => {
    const send = vi
      .fn<Send>()
      .mockRejectedValueOnce(
        new SubmitError(
          'Not submitted: slug prompt-randomizer already has a pending submission from another user; wait for it to be reviewed before submitting a different bundle. Ask App Assistant to fix this, then submit again.',
          400
        )
      )
      .mockResolvedValueOnce({ publishRequestId: 'pubreq_2', slug: APP, version: '0.1.0' });
    const { gate } = setup({ send });
    await passChecks(gate);
    const card = render(gate, (await offer(gate)).output)!;
    await expect.poll(() => submitButton(card)).not.toBeNull();
    submitButton(card)!.click();
    await expect
      .poll(() => card.querySelector('[role="alert"]')?.textContent)
      .toMatch(/^Not submitted: slug prompt-randomizer already has a pending submission/);
    expect(submitButton(card)).not.toBeNull();
    submitButton(card)!.click();
    await expect
      .poll(() => card.querySelector('[role="status"]')?.textContent)
      .toMatch(/^Submitted Prompt Randomizer 0\.1\.0 for review/);
    expect(send).toHaveBeenCalledTimes(2);
  });

  test('the offer closes when anything else happens: a later call, a new reply, a message, another app', async () => {
    for (const moveOn of [
      (gate: ReturnType<typeof createAssistantGate>) =>
        gate.onToolResult(result('sandbox__write_file', 'ok')),
      (gate: ReturnType<typeof createAssistantGate>) =>
        gate.beforeToolCall('sandbox__read_file', {}, { ...conv, reply: 2 }),
      (gate: ReturnType<typeof createAssistantGate>) => gate.answered(),
      (gate: ReturnType<typeof createAssistantGate>) => gate.appChanged('sbx-other'),
    ]) {
      const { gate, send } = setup();
      await passChecks(gate);
      const card = render(gate, (await offer(gate)).output)!;
      await expect.poll(() => submitButton(card)).not.toBeNull();
      moveOn(gate);
      expect(submitButton(card)).toBeNull();
      expect(card.textContent).toMatch(/Ask App Assistant to submit the app again\.$/);
      expect(send).not.toHaveBeenCalled();
    }
  });

  test('a new chat cannot submit the open app it did not make or choose, even once every check passed', async () => {
    const { gate, send, prepare } = setup({ openApp: () => APP });
    await passChecks(gate);
    const { refused } = await offer(gate);
    expect(refused).toBe(submitNotChosen(APP));
    expect(prepare).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  test('the chat that made the open app gets the button', async () => {
    const { gate } = setup({ openApp: () => APP });
    await gate.beforeToolCall('create_app', { name: 'Prompt randomizer' }, conv);
    gate.onToolResult(
      result('create_app', { app: APP, state: 'starting', note: 'n' }, { input: { name: 'x' } })
    );
    await passChecks(gate);
    const { refused, output } = await offer(gate);
    expect(refused).toBeNull();
    const card = render(gate, output)!;
    await expect.poll(() => submitButton(card)).not.toBeNull();
  });

  test('an offer this page did not make (an earlier visit’s) shows no button', async () => {
    const { gate, prepare } = setup();
    await passChecks(gate);
    const { output } = await offer(gate);
    const other = setup().gate;
    const restored = render(other, JSON.parse(JSON.stringify(output)));
    expect(submitButton(restored)).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  test('without a way to submit, the call keeps the chat’s default card', async () => {
    const gate = createAssistantGate();
    expect(gate.tools.submit_for_review.render).toBeUndefined();
  });
});

describe('the bundle a press sends', () => {
  test('refuses a manifest naming another app, which would submit under another slug', async () => {
    const exported = await exportOf({
      ...APP_FILES,
      'block.manifest.json': JSON.stringify({ ...MANIFEST, blockId: 'someone-elses-app' }),
    });
    await expect(submitBundleFromExport(exported, APP)).rejects.toThrow(
      'Your app\'s block.manifest.json names its blockId "someone-elses-app", not "prompt-randomizer". Ask App Assistant to fix it.'
    );
  });

  test('refuses a sensitive scope with no justification before the button is offered', async () => {
    const withScopes = (extra: Record<string, unknown>) =>
      exportOf({ ...APP_FILES, 'block.manifest.json': JSON.stringify({ ...MANIFEST, ...extra }) });
    await expect(
      submitBundleFromExport(await withScopes({ scopes: ['ai:write:budgeted'] }), APP)
    ).rejects.toThrow(
      'Your app asks for ai:write:budgeted without saying why it needs it. Ask App Assistant to add a reason for it to block.manifest.json, then submit again.'
    );
    await expect(
      submitBundleFromExport(
        await withScopes({
          scopes: ['ai:write:budgeted', 'buzz:read:self'],
          scopeJustifications: { 'ai:write:budgeted': '  ' },
        }),
        APP
      )
    ).rejects.toThrow(
      'Your app asks for ai:write:budgeted, buzz:read:self without saying why it needs them. Ask App Assistant to add a reason for each to block.manifest.json, then submit again.'
    );
    // Control: justified, it is packaged.
    const { manifest } = await submitBundleFromExport(
      await withScopes({
        scopes: ['ai:write:budgeted'],
        scopeJustifications: { 'ai:write:budgeted': 'Generates the portrait you ask for.' },
      }),
      APP
    );
    expect(manifest).toEqual(MANIFEST);
  });

  test('refuses an app with no manifest', async () => {
    const { 'block.manifest.json': _, ...rest } = APP_FILES;
    await expect(submitBundleFromExport(await exportOf(rest), APP)).rejects.toThrow(
      'Your app has no block.manifest.json, so it cannot be submitted. Ask App Assistant to add it.'
    );
  });

  test('takes the app folder off an export, and uses an export with the manifest at its root as it is', async () => {
    const files = { ...APP_FILES, 'scratch/probe.ts': 'probe', 'old.zip': 'z' };
    const rooted = new JSZip();
    for (const [path, content] of Object.entries(files)) rooted.file(path, content);
    for (const exported of [await exportOf(files), await rooted.generateAsync({ type: 'blob' })]) {
      const { bundle, manifest } = await submitBundleFromExport(exported, APP);
      expect(manifest).toEqual(MANIFEST);
      const zip = await JSZip.loadAsync(bundle);
      expect(
        Object.keys(zip.files)
          .filter((path) => !zip.files[path].dir)
          .sort()
      ).toEqual(['block.manifest.json', 'package.json', 'src/main.ts']);
    }
  });

  test('keeps a nested scratch folder, which is the app’s own source', async () => {
    const { bundle } = await submitBundleFromExport(
      await exportOf({ ...APP_FILES, 'src/scratch/util.ts': 'x' }),
      APP
    );
    const zip = await JSZip.loadAsync(bundle);
    expect(zip.file('src/scratch/util.ts')).not.toBeNull();
  });
});
