// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appFileUrl, compileForSsr, type SsrComponent } from '../../../../test/svelte-ssr';

/**
 * The request's Buzz section, server-rendered: what was charged, what is already refunded and when,
 * and whether a refund is offered. The form plumbing and UI primitives are stand-ins.
 */
let sidebar: SsrComponent;
const grants = (g: Record<string, boolean>) =>
  ((globalThis as { __grants?: Record<string, boolean> }).__grants = g);
const refundModule = await import('$lib/workflow-refund');
const { WORKFLOW_REFUND } = refundModule;
(globalThis as { __workflowRefund?: unknown }).__workflowRefund = refundModule;
beforeAll(async () => {
  sidebar = await compileForSsr({
    file: 'src/routes/generation/[workflowId]/RequestSidebar.svelte',
    imports: [
      [/import \{ enhance \} from '\$app\/forms';/, 'const enhance = () => {};'],
      [
        /import \{ page \} from '\$app\/state';/,
        'const page = { get data() { return { grants: globalThis.__grants ?? {} }; } };',
      ],
      [/import \{ Badge \} from '[^']+';/, "import Badge from './Slot.js';"],
      [/import \{ Button \} from '[^']+';/, "import Button from './Button.js';"],
      [/import \{ Textarea \} from '[^']+';/, "import Textarea from './Textarea.js';"],
      [/from '\$lib\/entity-url';/, `from '${appFileUrl('src/lib/entity-url.ts')}';`],
      [
        /import \{ FormState \} from '\$lib\/form-state\.svelte';/,
        'class FormState { error = null; submitting = false; enhance = () => {}; }',
      ],
      [/from '\$lib\/format';/, `from '${appFileUrl('src/lib/format.ts')}';`],
      [/from '\$lib\/permissions';/, `from '${appFileUrl('src/lib/permissions.ts')}';`],
      [/from '\$lib\/refund-amounts';/, `from '${appFileUrl('src/lib/refund-amounts.ts')}';`],
      [
        /import RefundChoiceFields from '\$lib\/components\/RefundChoiceFields\.svelte';/,
        "import RefundChoiceFields from './RefundChoiceFields.js';",
      ],
      [/import type \{[^}]*\} from '\$lib\/server\/[^']+';\n/g, ''],
      // The test's own instance of the module, so its switch can be turned on here.
      [
        /import \{ REFUND_REASON_MAX, WORKFLOW_REFUND, type RefundState \} from '\$lib\/workflow-refund';/,
        'const { REFUND_REASON_MAX, WORKFLOW_REFUND } = globalThis.__workflowRefund;',
      ],
    ],
    stubs: {
      Slot: `<script>let { children } = $props();</script>{@render children?.()}`,
      Button: `<script>let { children, size, variant, ...rest } = $props();</script><button {...rest}>{@render children?.()}</button>`,
      Textarea: `<script>let { value = $bindable(), ...rest } = $props();</script><textarea {...rest}></textarea>`,
      RefundChoiceFields: `<script>let { choice = $bindable('whole'), amount = $bindable(null), choices, left } = $props();</script><input type="hidden" name="refundChoice" value={choice} data-choices={choices.join(',')} data-left={left} />`,
    },
  });
});
afterAll(() => sidebar.dispose());

const charges = [
  { accountType: 'blue', debited: 300, credited: 0 },
  { accountType: 'yellow', debited: 50, credited: 0 },
];
function show(refund: unknown, refunds: unknown[] = []) {
  document.body.innerHTML = sidebar.render({
    owner: null,
    ownerId: 990004821,
    charges,
    refund,
    refunds,
  });
  return document.querySelector('[data-refund]')!;
}
const ready = (refunded: [number, number], at: string | null = null) => ({
  kind: 'ready',
  refunded: refunded[0] === 300 && refunded[1] === 50,
  blocked: null,
  accounts: [
    { accountType: 'blue', charged: 300, refunded: refunded[0], refundedAt: at },
    { accountType: 'yellow', charged: 50, refunded: refunded[1], refundedAt: null },
  ],
});

describe("a request's refund", () => {
  it('offers to refund what is still owed, per account, behind its switch', () => {
    WORKFLOW_REFUND.ready = false;
    let section: Element;
    try {
      section = show(ready([300, 0]));
    } finally {
      WORKFLOW_REFUND.ready = true;
    }
    const button = section.querySelector('button');
    expect(button?.textContent).toMatch(/Refund 50 yellow/);
    // All that is left, or a set amount up to it; the released share is an overturn's alone.
    const choice = section.querySelector('input[name="refundChoice"]');
    expect(choice?.getAttribute('data-choices')).toBe('whole,custom');
    expect(choice?.getAttribute('data-left')).toBe('50');
    // Switched off: shown, disabled, with why.
    expect(button?.hasAttribute('disabled')).toBe(true);
    expect(section.textContent).toMatch(/Refunds are off/);
    expect(section.querySelector('textarea[name="reason"][required]')).not.toBeNull();
  });

  it('enables the refund only with its switch on and the permission held', () => {
    grants({ 'generation.refund': true });
    try {
      WORKFLOW_REFUND.ready = false;
      expect(
        show(ready([300, 0]))
          .querySelector('button')
          ?.hasAttribute('disabled')
      ).toBe(true);
      WORKFLOW_REFUND.ready = true;
      expect(
        show(ready([300, 0]))
          .querySelector('button')
          ?.hasAttribute('disabled')
      ).toBe(false);
      grants({});
      expect(
        show(ready([300, 0]))
          .querySelector('button')
          ?.hasAttribute('disabled')
      ).toBe(true);
    } finally {
      WORKFLOW_REFUND.ready = true;
      grants({});
    }
  });

  it('says it is refunded, with the amounts and when, and offers no refund', () => {
    const section = show(ready([300, 50], '2026-12-14T09:00:00.000Z'));
    expect(section.querySelector('[data-refunded]')?.textContent).toMatch(
      /Refunded 300 blue, 50 yellow/
    );
    expect(section.querySelector('[data-refunded] time')?.getAttribute('datetime')).toBe(
      '2026-12-14T09:00:00.000Z'
    );
    expect(section.querySelector('form')).toBeNull();
  });

  it('offers nothing when the ledger could not be asked, or the charge cannot be refunded here', () => {
    expect(
      show({ kind: 'unknown', error: 'The ledger is down.' }).querySelector('form')
    ).toBeNull();
    // Blocked wins over refunded: nothing given back must never read as "Refunded".
    const blocked = show({ ...ready([300, 50]), blocked: 'Paid from a fund.' });
    expect(blocked.querySelector('form')).toBeNull();
    expect(blocked.textContent).toMatch(/Paid from a fund/);
  });

  it('lists the refunds made from here, with who, what and why', () => {
    const section = show(ready([300, 50]), [
      {
        key: '7',
        moderator: 'mod-r',
        refunded: { blue: 300 },
        reason: 'never delivered',
        at: new Date().toISOString(),
      },
    ]);
    expect(
      section.querySelector('[data-refund-history] li')?.textContent?.replace(/\s+/g, ' ').trim()
    ).toMatch(/^mod-r refunded 300 blue, now: “never delivered”$/);
  });
});
