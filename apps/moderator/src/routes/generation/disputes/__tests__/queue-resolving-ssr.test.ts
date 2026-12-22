// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileForSsr, type SsrComponent } from '../../../../test/svelte-ssr';

/**
 * The dispute queue, server-rendered: a claimed overturn (Resolving) is tinted and badged with who
 * holds it, so it is never mistaken for a fresh Pending dispute.
 */
const NONE = `<script>let props = $props();</script>`;
let queue: SsrComponent;
beforeAll(async () => {
  queue = await compileForSsr({
    file: 'src/routes/generation/disputes/+page.svelte',
    stubs: { None: NONE, Chips: `<script module>export {};</script>${NONE}` },
    imports: [
      [/import \{ goto \} from '\$app\/navigation';/, 'const goto = () => {};'],
      [
        /import \{ page \} from '\$app\/state';/,
        "const page = { url: new URL('https://m.example/') };",
      ],
      [/import \{ IconZoomCancel \} from '[^']+';/, "import IconZoomCancel from './None.js';"],
      [/import NumberedPager from '[^']+';/, "import NumberedPager from './None.js';"],
      [
        /import TriageFilterChips, \{\s*type ChipGroup,\s*\} from '[^']+';/,
        "import TriageFilterChips from './None.js';",
      ],
      [/import TriagePageHeader from '[^']+';/, "import TriagePageHeader from './None.js';"],
      [/import TriageParamTabs from '[^']+';/, "import TriageParamTabs from './None.js';"],
      [
        /import \{ plural, shortAge \} from '\$lib\/format';/,
        "const plural = (n, w) => `${n} ${w}`; const shortAge = () => '2h';",
      ],
      [
        /import \{ GENERATION_DISPUTE_PAGE_SIZE, generationDisputeUrl \} from '[^']+';/,
        'const GENERATION_DISPUTE_PAGE_SIZE = 50; const generationDisputeUrl = (id) => `/d/${id}`;',
      ],
      [/import \{ urlWith \} from '\$lib\/url';/, 'const urlWith = () => "";'],
      [/import type \{ PageData \} from '\.\/\$types';/, ''],
      [/\s*satisfies ChipGroup/, ''],
    ],
  });
});
afterAll(() => queue?.dispose());

const item = (id: number, status: string, over: Record<string, unknown> = {}) => ({
  id,
  userId: 7,
  username: 'owner',
  status,
  outputs: [{ id: 'a.png' }],
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + 5 * 86_400_000),
  userNote: null,
  resolvingBy: null,
  resolvingAt: null,
  ...over,
});

describe('the dispute queue', () => {
  it('marks a claimed overturn apart from a Pending dispute', () => {
    document.body.innerHTML = queue.render({
      data: {
        filters: { tab: 'Pending', q: '', waiting: false },
        counts: null,
        page: 1,
        total: 2,
        items: [
          item(1, 'Pending'),
          item(2, 'Resolving', { resolvingBy: 'mod', resolvingAt: new Date() }),
        ],
      },
    });
    const rows = [...document.querySelectorAll('[data-dispute-list] a')];
    expect(rows.map((r) => r.hasAttribute('data-resolving'))).toEqual([false, true]);
    expect(rows[1].textContent).toContain('Overturn in progress · mod · 2h');
    expect(rows[0].textContent).not.toContain('Overturn in progress');
  });
});
