// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appFileUrl, compileForSsr, type SsrComponent } from '../../../../../test/svelte-ssr';
import { reasonRefusal } from '$lib/reason-refusal';
import { overturnBlocker, revokeBlocker, upholdBlocker } from '../ruling-blockers';
import {
  formatRefundAmounts,
  refundAmounts,
  refundChoiceBlocker,
  sameRefundRequest,
} from '$lib/refund-amounts';
import { ratingChanges } from '../rating-change';
import { draftReplaceWarning, overturnDraft, overturnProgress } from '../overturn-progress';

/**
 * A dispute's required reasons, server-rendered: each ruling's button stays disabled until its reason
 * is chosen, and says so in text the button points at. The rules themselves are unit-tested below;
 * the components are compiled with their UI primitives as plain stand-ins that keep the attributes.
 */
const DIR = 'src/routes/generation/disputes/[id]';
const STUBS = {
  Button: `<script>let { children, type = 'button', variant, size, ...rest } = $props();</script><button {type} {...rest}>{@render children?.()}</button>`,
  Field: `<script>let { children, ...rest } = $props();</script><div>{@render children?.()}</div>`,
  Textarea: `<script>let { value = $bindable(''), ...rest } = $props();</script><textarea {...rest}>{value}</textarea>`,
  Input: `<script>let { value = $bindable(''), ...rest } = $props();</script><input {value} {...rest} />`,
  Label: `<script>let { children, ...rest } = $props();</script><label {...rest}>{@render children?.()}</label>`,
  Reason: `<script>let { as, required, error, idPrefix, reason = $bindable(''), note = $bindable('') } = $props();</script><div data-reason={idPrefix} data-reason-value={reason} data-note={note} data-as={as} data-required={String(!!required)}>{error ?? ''}</div>`,
  Unavailable: readFileSync(
    new URL(appFileUrl('src/lib/components/triage/DecisionUnavailable.svelte')),
    'utf8'
  ),
  Item: `<script>let { children, value, class: cls, ...rest } = $props();</script><div data-value={value} {...rest}>{@render children?.()}</div>`,
  RatedBy: `<script>let { ratedBy } = $props();</script>Rated by {ratedBy.username ?? ratedBy.id}`,
  Choice: `<script>let { choice = $bindable('whole'), amount = $bindable(null), noRefundReason = $bindable(''), choices } = $props();</script><input type="hidden" name="refundChoice" value={choice} /><div data-choices={choices.join(',')}></div>`,
  Copy: `<script>let { text, label = 'Copy', ariaLabel } = $props();</script><button type="button" title={text} aria-label={ariaLabel}>{label}</button>`,
  SelectRoot: `<script>let { children, value = $bindable('') } = $props();</script>{@render children?.()}`,
  SelectTrigger: `<script>let { children, ...rest } = $props();</script><button {...rest}>{@render children?.()}</button>`,
  SelectNone: `<script>let { children } = $props();</script>`,
};
const shared = (name: string) =>
  [
    new RegExp(`from '@civitai/shared/${name}';`),
    `from '${appFileUrl(`../../packages/civitai-shared/src/${name}.ts`)}';`,
  ] as [RegExp, string];
const COMMON: [RegExp, string][] = [
  [/import \{ enhance \} from '\$app\/forms';/, 'const enhance = () => ({});'],
  [/import \{ page \} from '\$app\/state';/, 'const page = globalThis.__page;'],
  [/import \{ Button \} from '[^']+';/, "import Button from './Button.js';"],
  [
    /import DecisionUnavailable from '[^']+';/,
    "import DecisionUnavailable from './Unavailable.js';",
  ],
  [/from '\$lib\/reason-refusal';/, `from '${appFileUrl('src/lib/reason-refusal.ts')}';`],
  [/from '\.\/ruling-blockers';/, `from '${appFileUrl(`${DIR}/ruling-blockers.ts`)}';`],
  [
    /import \{ FormState \} from '\$lib\/form-state\.svelte';/,
    'class FormState { error = null; warning = null; submitting = false; enhance = () => ({}); }',
  ],
  [/import \{ denied \} from '\$lib\/permissions';/, 'const denied = (p) => `Needs ${p}.`;'],
];

let decision: SsrComponent;
let user: SsrComponent;
let fields: SsrComponent;
beforeAll(async () => {
  decision = await compileForSsr({
    file: `${DIR}/DisputeDecision.svelte`,
    stubs: STUBS,
    imports: [
      ...COMMON,
      [/import \{ Textarea \} from '[^']+';/, "import Textarea from './Textarea.js';"],
      [
        /import \{ ToggleGroup, ToggleGroupItem \} from '[^']+';/,
        "import ToggleGroup from './Field.js'; import ToggleGroupItem from './Item.js';",
      ],
      shared('orchestrator-nsfw-level'),
      shared('orchestrator-blocked-reason'),
      // Pulls a sibling module by an extensionless path, which this loader cannot follow; the rule
      // only colours the "stays hidden" line, which these tests do not reach.
      [/import \{ withheldByRating \} from '[^']+';/, 'const withheldByRating = () => null;'],
      [
        /import ResolutionReasonFields from '[^']+';/,
        "import ResolutionReasonFields from './Reason.js';",
      ],
      [
        /import \{ num, relativeTime \} from '\$lib\/format';/,
        "const num = (n) => String(n); const relativeTime = () => '5 minutes ago';",
      ],
      [/from '\.\/overturn-progress';/, `from '${appFileUrl(`${DIR}/overturn-progress.ts`)}';`],
      [/import CopyText from '[^']+';/, "import CopyText from './Copy.js';"],
      shared('resolution-reasons'),
      [/from '\.\/rating-change';/, `from '${appFileUrl(`${DIR}/rating-change.ts`)}';`],
      [/import RatedBy from '[^']+';/, "import RatedBy from './RatedBy.js';"],
      [/import type \{ BlobView \} from '[^']+';/, ''],
      [/import type \{[^}]*\} from '\$lib\/server\/generation-disputes\.service';/, ''],
      [/from '\$lib\/refund-amounts';/, `from '${appFileUrl('src/lib/refund-amounts.ts')}';`],
      [/import type \{[^}]*\} from '\$lib\/workflow-refund';/, ''],
      [/import RefundChoiceFields from '[^']+';/, "import RefundChoiceFields from './Choice.js';"],
    ],
  });
  user = await compileForSsr({
    file: `${DIR}/DisputeUserPanel.svelte`,
    stubs: STUBS,
    imports: [
      ...COMMON,
      [/import \{ Input \} from '[^']+';/, "import Input from './Input.js';"],
      [/import \{ Label \} from '[^']+';/, "import Label from './Label.js';"],
      [
        /import \{ GENERATION_DISPUTE_REVOKE_DAYS \} from '[^']+';/,
        'const GENERATION_DISPUTE_REVOKE_DAYS = 30;',
      ],
      [/import \{ userLookupUrl \} from '\$lib\/entity-url';/, 'const userLookupUrl = () => "#";'],
      [
        /import \{ dateTime, LINK_CLASS \} from '\$lib\/format';/,
        'const dateTime = (d) => String(d); const LINK_CLASS = "";',
      ],
      [/import type \{[^}]*\} from '\$lib\/server\/generation-disputes\.service';/, ''],
    ],
  });
  fields = await compileForSsr({
    file: 'src/lib/components/ResolutionReasonFields.svelte',
    stubs: STUBS,
    imports: [
      [/import \{ Label \} from '[^']+';/, "import Label from './Label.js';"],
      [
        /import \* as Select from '[^']+';/,
        "import SelectRoot from './SelectRoot.js'; import SelectTrigger from './SelectTrigger.js'; import SelectNone from './SelectNone.js'; const Select = { Root: SelectRoot, Trigger: SelectTrigger, Content: SelectNone, Item: SelectNone };",
      ],
      [/import \{ Textarea \} from '[^']+';/, "import Textarea from './Field.js';"],
      [/import \{ cn \} from '[^']+';/, "const cn = (...c) => c.filter(Boolean).join(' ');"],
      [/import type \{ ResolutionSubject \} from '[^']+';/, ''],
      shared('resolution-reasons'),
    ],
  });
});
afterAll(() => {
  decision?.dispose();
  user?.dispose();
  fields?.dispose();
});

const GRANTS = {
  'generation.dispute.resolve': true,
  'generation.refund': true,
  'generation.dispute.revoke': true,
};
const dispute = (status = 'Pending') => ({
  id: 7,
  userId: 990004821,
  username: 'owner',
  status,
  outputs: [{ id: 'a.png', blockedReason: 'MatureContent', nsfwLevel: 'x' }],
  resolvingAt: null,
  resolvingBy: null,
});
const show = (html: string) => {
  document.body.innerHTML = html;
  return document.body;
};
const button = (root: HTMLElement, text: RegExp) =>
  [...root.querySelectorAll('button')].find((b) => text.test(b.textContent ?? ''))!;
const describedBy = (root: HTMLElement, el: Element) =>
  root.querySelector(`#${el.getAttribute('aria-describedby')}`)?.textContent ?? null;

describe('the dispute ruling, before a reason is chosen', () => {
  it('keeps Overturn and Uphold disabled, and says why under each', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      decision.render({
        dispute: dispute(),
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: null,
        originals: null,
      })
    );
    const overturn = button(root, /^\s*Overturn\s*$/);
    expect(overturn.disabled).toBe(true);
    expect(describedBy(root, overturn)).toBe(
      'Pick a rating for every output and choose a reason to overturn.'
    );
    // One form at a time: the toggle offers both, Overturn first; Uphold's form waits for it.
    expect(
      [...root.querySelectorAll('[data-value="overturn"], [data-value="uphold"]')].map((e) =>
        e.getAttribute('data-value')
      )
    ).toEqual(['overturn', 'uphold']);
    expect(root.querySelector('form[action="?/uphold"]')).toBeNull();
    // The overturn's reason is the dropdown, marked required.
    for (const prefix of ['overturn']) {
      const field = root.querySelector(`[data-reason="${prefix}"]`)!;
      expect(field.getAttribute('data-as')).toBe('select');
      expect(field.getAttribute('data-required')).toBe('true');
    }
  });

  it('keeps Revoke disabled until a reason is written, with a labelled field', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      user.render({
        dispute: dispute(),
        record: { filed30d: 1, overturned30d: 0, upheld30d: 0, today: 1, revokedUntil: null },
      })
    );
    const revoke = button(root, /Revoke disputes/);
    expect(revoke.disabled).toBe(true);
    expect(describedBy(root, revoke)).toBe('Write a reason to revoke.');
    expect(root.querySelector('label[for="revoke-reason"]')?.textContent?.trim()).toBe(
      'Reason (required)'
    );
  });
});

describe("each disputed output's current rating", () => {
  const view = (over: Record<string, unknown>) => ({
    status: 'withheld',
    contentType: 'image/png',
    nsfwLevel: 'X',
    nsfwCeiling: null,
    blockedReason: 'MatureContent',
    review: null,
    ratedBy: null,
    recorded: true,
    ...over,
  });
  const render = (originals: Record<string, unknown> | null) => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    return show(
      decision.render({
        dispute: dispute(),
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: null,
        originals,
      })
    );
  };
  const now = (root: HTMLElement) =>
    root.querySelector('[data-current-rating="a.png"]')?.textContent?.replace(/\s+/g, ' ').trim();

  it("shows the blob record's rating, the scanner's, and marks it on the picker without picking it", () => {
    const root = render({ 'a.png': view({}) });
    expect(now(root)).toBe('Now: X (scanner)');
    expect(
      [...root.querySelectorAll('[data-current]')].map((e) => e.getAttribute('data-value'))
    ).toEqual(['x']);
    expect(root.querySelector<HTMLInputElement>('input[name="level:a.png"]')?.value).toBe('');
  });

  it('names who rated it by hand', () => {
    const root = render({
      'a.png': view({
        nsfwLevel: 'PG13',
        ratedBy: { id: 'civitai-5', username: 'luis', at: null },
      }),
    });
    expect(now(root)).toBe('Now: PG-13 · Rated by luis');
    expect(root.querySelector('[data-current]')?.getAttribute('data-value')).toBe('pg13');
  });

  it('says the rating is unknown when the record could not be read', () => {
    for (const originals of [
      null,
      { 'a.png': view({ status: 'unreadable', nsfwLevel: null }) },
      // Read, but with no metadata: its silence is not "unrated".
      { 'a.png': view({ nsfwLevel: null, recorded: false }) },
      // Metadata, but no rating where the dispute recorded one.
      { 'a.png': view({ nsfwLevel: null, blockedReason: 'MatureContent' }) },
    ]) {
      const root = render(originals);
      expect(now(root)).toBe('Current rating unknown');
      expect(root.querySelector('[data-current]')).toBeNull();
    }
  });

  it("reads the orchestrator's unrated code as unrated, not as a rating", () => {
    const root = render({ 'a.png': view({ nsfwLevel: 'NA' }) });
    expect(now(root)).toBe('Now: unrated');
    expect(root.querySelector('[data-current]')).toBeNull();
  });

  it('lists each change for the confirm step', () => {
    const outputs = [{ id: 'a.png' }, { id: 'b.png' }, { id: 'c.png' }];
    const current: Record<string, string | null | undefined> = { 'a.png': 'X', 'b.png': null };
    expect(
      ratingChanges(outputs, (id) => current[id], { 'a.png': 'pg13', 'b.png': 'r', 'c.png': 'pg' })
    ).toEqual(['Output #1: X → PG-13', 'Output #2: unrated → R', 'Output #3: unknown → PG']);
  });
});

describe('the reason dropdown', () => {
  const render = (props: Record<string, unknown>) =>
    show(
      fields.render({
        subject: 'generationDispute',
        verdict: 'Upheld',
        idPrefix: 'uphold',
        as: 'select',
        required: true,
        ...props,
      })
    );

  it('starts on a prompt, never on a reason, and says it is required', () => {
    const root = render({});
    expect(root.querySelector('legend')?.textContent?.trim()).toBe('Reason (required)');
    expect(root.querySelector('#uphold-reason')?.textContent?.trim()).toBe('Choose a reason…');
    expect(root.querySelector<HTMLInputElement>('input[name="resolvedReason"]')?.value).toBe('');
  });

  it('shows the chosen reason, and the server refusal on the field', () => {
    const root = render({ reason: 'generation-correctly-rated', error: 'Say why.' });
    expect(root.querySelector('#uphold-reason')?.textContent?.trim()).toBe('Correctly rated');
    expect(root.querySelector('#uphold-reason-error')?.textContent).toBe('Say why.');
    expect(root.querySelector('#uphold-reason')?.getAttribute('aria-describedby')).toBe(
      'uphold-reason-error'
    );
  });
});

describe('the rules behind the disabled buttons', () => {
  it('clear once the reason (and every rating) is chosen', () => {
    const misrated = 'generation-misrated';
    expect(overturnBlocker({ permitted: true, allPicked: false, reason: misrated, note: '' })).toBe(
      'Pick a rating for every output to overturn.'
    );
    expect(overturnBlocker({ permitted: true, allPicked: true, reason: '', note: '' })).toBe(
      'Choose a reason to overturn.'
    );
    expect(
      overturnBlocker({ permitted: true, allPicked: true, reason: misrated, note: '' })
    ).toBeNull();
    expect(
      upholdBlocker({ permitted: true, reason: 'generation-correctly-rated', note: '' })
    ).toBeNull();
    // "Other" needs its note before the button frees, as the server would refuse it.
    expect(upholdBlocker({ permitted: true, reason: 'other', note: '  ' })).toBe(
      'Add a note when the reason is Other.'
    );
    expect(upholdBlocker({ permitted: true, reason: 'other', note: 'context' })).toBeNull();
    expect(overturnBlocker({ permitted: true, allPicked: true, reason: 'other', note: '' })).toBe(
      'Add a note when the reason is Other.'
    );
    expect(revokeBlocker({ permitted: true, reason: '   ' })).toBe('Write a reason to revoke.');
    expect(revokeBlocker({ permitted: true, reason: 'bad faith' })).toBeNull();
  });

  it('leave a moderator without the permission to the permission message', () => {
    expect(
      overturnBlocker({ permitted: false, allPicked: false, reason: '', note: '' })
    ).toBeNull();
    expect(upholdBlocker({ permitted: false, reason: '', note: '' })).toBeNull();
    expect(revokeBlocker({ permitted: false, reason: '' })).toBeNull();
  });

  it('puts only a refused reason on the field, not every refusal', () => {
    expect(
      reasonRefusal({ type: 'failure', status: 400, data: { error: 'Pick one.', field: 'reason' } })
    ).toBe('Pick one.');
    expect(
      reasonRefusal({ type: 'failure', status: 409, data: { error: 'Already upheld.' } })
    ).toBeNull();
    expect(reasonRefusal({ type: 'success', status: 200, data: {} })).toBeNull();
  });
});

describe('an overturn in progress', () => {
  const view = (over: Record<string, unknown> = {}) => ({
    status: 'withheld',
    contentType: 'image/png',
    nsfwLevel: 'PG13',
    nsfwCeiling: null,
    blockedReason: null,
    review: null,
    ratedBy: { id: 'civitai-990000090', username: 'mod', at: null },
    recorded: true,
    ...over,
  });
  const resolving = {
    ...dispute('Resolving'),
    outputs: [
      { id: 'a.png', blockedReason: 'MatureContent', nsfwLevel: 'x', overturnLevel: 'pg13' },
    ],
    resolvingById: 990000090,
    resolvingBy: 'mod',
    resolvingAt: new Date('2026-12-18T16:13:15Z'),
    resolvedReason: 'generation-misrated',
    resolvedMessage: 'It is a dig site.',
    internalNote: 'checked the set',
  };
  const ready = (refunded: boolean) => ({
    kind: 'ready',
    accounts: [
      { accountType: 'green', charged: 60, refunded: refunded ? 60 : 0, refundedAt: null },
    ],
    refunded,
    blocked: null,
    byDecision: {},
  });

  it('shows who claimed it, which steps are done, the last error, and Resume first', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      decision.render({
        dispute: resolving,
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: ready(false),
        originals: { 'a.png': view() },
        overturnFailure: { error: 'The Buzz ledger has no such transaction.', at: new Date() },
      })
    );
    const banner = root.querySelector('[data-overturn-banner]')!;
    expect(banner.textContent).toContain('Overturn in progress');
    expect(banner.textContent).toContain('Claimed by mod, 5 minutes ago');
    const step = (name: string) =>
      banner.querySelector(`[data-step="${name}"]`)?.textContent?.trim();
    expect(step('rerated')).toBe('✓ Re-rated');
    expect(step('refund')).toBe('✗ Refund');
    expect(step('closed')).toBe('✗ Closed');
    expect(banner.querySelector('[data-overturn-failure]')?.textContent).toContain(
      'no such transaction'
    );
    const buttons = [...banner.querySelectorAll('button')].map((b) => b.textContent?.trim());
    expect(buttons).toEqual(['Resume overturn', 'Release to Pending']);
    expect(banner.querySelector('button')?.getAttribute('form')).toBe('overturn-form');
  });

  it('starts the overturn form from what the claim saved', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      decision.render({
        dispute: resolving,
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: ready(false),
        originals: { 'a.png': view() },
      })
    );
    expect(root.querySelector<HTMLInputElement>('input[name="level:a.png"]')?.value).toBe('pg13');
    const reason = root.querySelector('[data-reason="overturn"]')!;
    expect(reason.getAttribute('data-reason-value')).toBe('generation-misrated');
    expect(reason.getAttribute('data-note')).toBe('checked the set');
    expect(root.querySelector('#overturn-form textarea[name="message"]')?.textContent).toBe(
      'It is a dig site.'
    );
    // Every rating and the reason are there, so Resume is ready.
    expect(root.querySelector<HTMLButtonElement>('[data-overturn-banner] button')?.disabled).toBe(
      false
    );
  });

  it('reads the steps from the blob records and the ledger', () => {
    const base = { outputs: resolving.outputs, claimerId: 990000090 };
    const of = (o: Record<string, unknown>) =>
      overturnProgress({ ...base, originals: null, refund: null, ...o } as never);
    expect(of({ originals: { 'a.png': view() }, refund: ready(true) })).toMatchObject({
      rerated: 'done',
      refund: { state: 'done' },
    });
    // At the saved level, whoever rated it (a takeover, or a level already there); not at it: to do.
    expect(of({ originals: { 'a.png': view({ ratedBy: { id: 'civitai-5' } }) } }).rerated).toBe(
      'done'
    );
    expect(of({ originals: { 'a.png': view({ nsfwLevel: 'R' }) } }).rerated).toBe('todo');
    // A claim from before levels were saved: the claimer's own re-rate is the evidence.
    const unsaved = {
      outputs: [{ ...resolving.outputs[0], overturnLevel: undefined }],
      claimerId: 990000090,
    };
    expect(
      overturnProgress({
        ...unsaved,
        originals: { 'a.png': view({ ratedBy: { id: 'civitai-5' } }) },
        refund: null,
      } as never).rerated
    ).toBe('todo');
    expect(
      overturnProgress({ ...unsaved, originals: { 'a.png': view() }, refund: null } as never)
        .rerated
    ).toBe('done');
    expect(of({ originals: null }).rerated).toBe('unknown');
    expect(of({ refund: { kind: 'unknown', error: 'x' } }).refund.state).toBe('unknown');
    // A share or a set amount is done once this dispute's key paid every part; no refund is skipped.
    const share = { kind: 'share', released: 1, outputs: 4 };
    const partly = {
      ...ready(false),
      accounts: [{ accountType: 'green', charged: 60, refunded: 15, refundedAt: null }],
      byDecision: { 'dispute:7': { paid: { green: 15 }, request: share, finished: true } },
    };
    expect(of({ refund: partly, refundChoice: 'share', disputeId: 7 }).refund.state).toBe('done');
    // One account of two paid: still to do, and resuming sends the rest.
    expect(
      of({
        refund: {
          ...partly,
          byDecision: { 'dispute:7': { paid: { green: 15 }, request: share, finished: false } },
        },
        refundChoice: 'custom',
        disputeId: 7,
      }).refund
    ).toEqual({ state: 'todo', note: expect.stringMatching(/resuming/) });
    // Buzz back from elsewhere (the orchestrator, an earlier refund) is not this dispute's refund.
    expect(
      of({
        refund: {
          ...partly,
          byDecision: { 'submission:x': { paid: { green: 15 }, request: share, finished: true } },
        },
        refundChoice: 'share',
        disputeId: 7,
      }).refund.state
    ).toBe('todo');
    expect(of({ refund: partly, refundChoice: 'whole' }).refund.state).toBe('todo');
    expect(of({ refund: partly, refundChoice: 'none' }).refund.state).toBe('skipped');
    expect(of({ refund: { ...ready(false), blocked: 'Paid from a fund.' } }).refund).toEqual({
      state: 'skipped',
      note: 'Paid from a fund.',
    });
  });

  it("says who saved the draft, and asks before replacing another moderator's", () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      decision.render({
        dispute: resolving,
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: ready(false),
        originals: { 'a.png': view() },
        draftAuthor: { moderatorId: 5, by: 'other-mod', at: new Date() },
      })
    );
    expect(
      root.querySelector('[data-draft-author]')?.textContent?.replace(/\s+/g, ' ').trim()
    ).toBe('Draft saved by other-mod, 5 minutes ago');
    const author = { moderatorId: 5, by: 'other-mod', at: new Date() };
    const ago = () => '5 minutes ago';
    expect(draftReplaceWarning(author, 990000090, ago)).toBe(
      "This replaces other-mod's draft from 5 minutes ago."
    );
    expect(draftReplaceWarning(author, 5, ago)).toBeNull();
    expect(draftReplaceWarning(null, 5, ago)).toBeNull();
  });

  it("never pre-fills an overturn with an uphold's reason", () => {
    expect(
      overturnDraft({
        outputs: [],
        resolvedReason: 'generation-correctly-rated',
        resolvedMessage: null,
        internalNote: null,
        overturnReasons: ['generation-misrated'],
      }).reason
    ).toBe('');
  });
});

describe('the refund choice', () => {
  const accounts = [
    { accountType: 'blue', charged: 300, refunded: 0, refundedAt: null },
    { accountType: 'yellow', charged: 50, refunded: 0, refundedAt: null },
  ];

  it('compares refund requests by their fields, whatever order a stored one keeps its keys in', () => {
    const stored = JSON.parse('{"outputs":4,"kind":"share","released":2}');
    expect(sameRefundRequest(stored, { kind: 'share', released: 2, outputs: 4 })).toBe(true);
    expect(sameRefundRequest(stored, { kind: 'share', released: 3, outputs: 4 })).toBe(false);
    expect(sameRefundRequest({ kind: 'custom', amount: 70 }, { kind: 'custom', amount: 50 })).toBe(
      false
    );
    expect(sameRefundRequest({ kind: 'whole' }, null)).toBe(false);
    expect(sameRefundRequest(null, null)).toBe(true);
  });

  it('sizes each choice per account, rounded down, never past what is left', () => {
    expect(refundAmounts(accounts, { kind: 'whole' })).toEqual({ blue: 300, yellow: 50 });
    // 1 of 4 outputs released: a quarter of each charge, rounded down.
    expect(refundAmounts(accounts, { kind: 'share', released: 1, outputs: 4 })).toEqual({
      blue: 75,
      yellow: 12,
    });
    // 70 of the 350 left, split by what is left in each, the parts adding up to 70.
    expect(refundAmounts(accounts, { kind: 'custom', amount: 70 })).toEqual({
      blue: 60,
      yellow: 10,
    });
    expect(refundAmounts(accounts, { kind: 'custom', amount: 1 })).toEqual({ blue: 1 });
    // An odd Buzz between two equal accounts is not lost to rounding.
    const even = [accounts[0], { ...accounts[1], charged: 300 }];
    expect(refundAmounts(even, { kind: 'custom', amount: 51 })).toEqual({ blue: 26, yellow: 25 });
    expect(refundAmounts(accounts, { kind: 'custom', amount: 349 })).toEqual({
      blue: 299,
      yellow: 50,
    });
    // Blue mostly back already: what is left decides the split, never more than that.
    const partlyBack = [{ ...accounts[0], refunded: 280 }, accounts[1]];
    expect(refundAmounts(partlyBack, { kind: 'custom', amount: 35 })).toEqual({
      blue: 10,
      yellow: 25,
    });
    expect(refundAmounts(partlyBack, { kind: 'custom', amount: 350 })).toEqual({
      blue: 20,
      yellow: 50,
    });
    expect(formatRefundAmounts({ blue: 1500, yellow: 10 })).toBe('1,500 blue, 10 yellow');
    expect(formatRefundAmounts({})).toBe('nothing');
  });

  it('holds Overturn back until a set amount fits, or no refund has its reason', () => {
    const base = { amount: null, left: 350, noRefundReason: '' };
    expect(refundChoiceBlocker({ ...base, choice: 'whole' })).toBeNull();
    expect(refundChoiceBlocker({ ...base, choice: 'custom' })).toMatch(/whole number/);
    expect(refundChoiceBlocker({ ...base, choice: 'custom', amount: 351 })).toMatch(/Only 350/);
    expect(refundChoiceBlocker({ ...base, choice: 'custom', amount: 350 })).toBeNull();
    expect(refundChoiceBlocker({ ...base, choice: 'none' })).toMatch(/refunds nothing/);
    expect(refundChoiceBlocker({ ...base, choice: 'none', noRefundReason: 'promo' })).toBeNull();
  });

  it('offers the choice on the overturn, defaulting to the whole request', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      decision.render({
        dispute: dispute(),
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: { kind: 'ready', accounts, refunded: false, blocked: null, byDecision: {} },
        originals: null,
        outputCount: 4,
      })
    );
    expect(root.querySelector<HTMLInputElement>('input[name="refundChoice"]')?.value).toBe('whole');
    expect(root.querySelector('[data-refund-summary]')?.textContent).toBe(
      'Refunds 300 blue, 50 yellow Buzz, each to its own account.'
    );
  });

  it('holds a refund this dispute started to its choice, and says what a resume still sends', () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const request = { kind: 'custom', amount: 70 };
    const root = show(
      decision.render({
        dispute: dispute(),
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: {
          kind: 'ready',
          accounts: accounts.map((a) => (a.accountType === 'blue' ? { ...a, refunded: 60 } : a)),
          refunded: false,
          blocked: null,
          byDecision: { 'dispute:7': { paid: { blue: 60 }, request, finished: false } },
        },
        originals: null,
        outputCount: 4,
      })
    );
    expect(root.querySelector('[data-refund-choice]')).toBeNull();
    expect(root.querySelector<HTMLInputElement>('input[name="refundChoice"]')?.value).toBe(
      'custom'
    );
    expect(root.querySelector<HTMLInputElement>('input[name="refundAmount"]')?.value).toBe('70');
    expect(root.querySelector('[data-refund-started]')?.textContent).toMatch(
      /already started as a set amount of 70 Buzz:\s+60 blue Buzz sent\.\s+Resuming sends the rest: 10 yellow Buzz\./
    );
    // Blocked since (say, the orchestrator part-credited an account): nothing more is promised.
    const blocked = show(
      decision.render({
        dispute: dispute(),
        workflow: { allowMatureContent: false, nsfwCap: null },
        refund: {
          kind: 'ready',
          accounts,
          refunded: false,
          blocked: 'Part of it was paid from a fund.',
          byDecision: { 'dispute:7': { paid: { blue: 60 }, request, finished: false } },
        },
        originals: null,
        outputCount: 4,
      })
    );
    expect(blocked.querySelector('[data-refund-started]')?.textContent).toMatch(
      /No more can be sent: Part of it was paid from a fund\./
    );
  });
});

describe('the ruling panel says what it needs', () => {
  const render = (props: Record<string, unknown>) => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    return show(
      decision.render({
        dispute: dispute(),
        workflow: null,
        refund: null,
        originals: null,
        ...props,
      })
    );
  };

  it('holds Overturn while the request cannot be read, and says why and what to do', () => {
    const root = render({ requestProblem: 'Sign in to the orchestrator to read the request.' });
    const overturn = button(root, /^\s*Overturn\s*$/);
    expect(overturn.disabled).toBe(true);
    expect(describedBy(root, overturn)).toBe(
      'Overturn needs the request. Sign in to the orchestrator to read the request.'
    );
    expect(root.textContent).toContain(
      'Whether the request can be refunded is unknown until it can be read. Sign in to the orchestrator'
    );
  });

  it('says there is nothing to refund when nothing was charged, not that it is unknown', () => {
    const root = render({
      workflow: { allowMatureContent: false, nsfwCap: null },
      refund: { kind: 'none' },
    });
    expect(root.textContent).toContain('Nothing was charged, so there is nothing to refund.');
    expect(root.textContent).not.toContain('until it can be read');
  });

  it('sends a moderator to the Buzz service only for a ledger it could not read', () => {
    const root = render({
      workflow: { allowMatureContent: false, nsfwCap: null },
      refund: { kind: 'unknown', error: "The orchestrator's answer carried no charges." },
    });
    expect(root.textContent).toContain('carried no charges. Reload to try again.');
    expect(root.textContent).not.toContain('Buzz service');
  });

  it('says why the refund is unknown when the ledger could not be read, and what to do', () => {
    const root = render({
      workflow: { allowMatureContent: false, nsfwCap: null },
      refund: {
        kind: 'unknown',
        error: 'The Buzz ledger could not be asked whether it is refunded.',
      },
    });
    expect(root.textContent).toMatch(
      /could not be asked whether it is refunded\. Reload to try again/
    );
  });

  it('names each output by its number, with its id one click away', () => {
    const root = render({ workflow: { allowMatureContent: false, nsfwCap: null } });
    expect(root.textContent).toContain('Output #1');
    const copy = [...root.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === 'Copy id'
    );
    expect(copy?.getAttribute('title')).toBe('a.png');
  });

  it("heads the revoke form as turning the user's disputes off", () => {
    (globalThis as { __page?: unknown }).__page = { data: { grants: GRANTS } };
    const root = show(
      user.render({
        dispute: dispute(),
        record: { filed30d: 1, overturned30d: 0, upheld30d: 0, today: 1, revokedUntil: null },
      })
    );
    expect(root.querySelector('form[action="?/revoke"] h3')?.textContent).toBe(
      "Turn this user's disputes off"
    );
  });
});
