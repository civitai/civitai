import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// The line's cut is measured layout: both sheets must load or links have no real width.
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../test/scriptedTrpcNetwork';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { VotableTags } from '~/components/VotableTags/VotableTags';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { EMPTY_HIDDEN_CACHE } from '~/shared/hidden-preferences/compact';

const IMAGE_ID = 77;
const PG = 1;
const R = 4;

const tag = (id: number, name: string, nsfwLevel = PG) => ({
  id,
  name,
  type: 'Label' as const,
  nsfwLevel,
  score: 5,
  upVotes: 0,
  downVotes: 0,
  automated: true,
  needsReview: false,
  concrete: true,
  lastUpvote: null,
});

const manyTags = Array.from({ length: 30 }, (_, i) => tag(i + 1, `tag number ${i + 1}`));

let tags = manyTags;
let calls: { path: string; input: unknown }[] = [];
const answer: ScriptedAnswer = (path, input) => {
  calls.push({ path, input });
  if (path === 'tag.getVotableTags') return tags;
  if (path === 'hiddenPreferences.getHidden') return EMPTY_HIDDEN_CACHE;
  if (path === 'tag.addTagVotes' || path === 'tag.removeTagVotes') return null;
  return undefined;
};
const sent = (path: string) => calls.filter((call) => call.path === path).map((c) => c.input);

const user = { id: 5, username: 'viewer', isModerator: false };
const moderator = { ...user, isModerator: true };

function render(
  ui: React.ReactElement,
  { flags = { canViewNsfw: true }, viewer = user as typeof user | null, width = 450 } = {}
) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={answer}>
      <FeatureFlagsProvider flags={flags as unknown as FeatureAccess}>
        <BrowserSettingsProvider>
          <HiddenPreferencesProvider>
            <DialogProvider />
            <div data-testid="sidebar" style={{ width }}>
              {ui}
            </div>
          </HiddenPreferencesProvider>
        </BrowserSettingsProvider>
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>,
    viewer ? { user: viewer } : {}
  );
}

const line = () => (
  <VotableTags entityType="image" entityId={IMAGE_ID} nsfwLevel={PG} canAdd variant="line" />
);

/** The links a reader can see (computed visibility, not markup), and how many rows they take. */
const sidebarLinks = () => [...document.querySelectorAll<HTMLElement>('[data-testid="sidebar"] a')];
const isShown = (link: HTMLElement) => getComputedStyle(link).visibility !== 'hidden';
function visibleLinks() {
  const links = sidebarLinks().filter(isShown);
  return {
    count: links.length,
    rows: new Set(links.map((link) => Math.round(link.getBoundingClientRect().top))).size,
  };
}
const hiddenLinks = () => sidebarLinks().filter((link) => !isShown(link)).length;
const more = () => page.getByRole('button', { name: /^\+\d+$/ });
const editButton = () => page.getByRole('button', { name: 'Edit tags' });

beforeEach(() => {
  tags = manyTags;
  calls = [];
  localStorage.removeItem('showAllTags');
  dialogStore.closeAll();
  // `requireLogin` (the vote buttons' gate) reads the page's signed-in marker.
  window.isAuthed = true;
});

describe('the tag line', () => {
  test.each([450, 375])('is one row at %ipx, and +N counts the rest', async (width) => {
    render(line(), { width });
    await expect.element(more()).toBeVisible();

    const { count, rows } = visibleLinks();
    expect(rows).toBe(1);
    expect(count).toBeGreaterThan(0);
    expect(count + hiddenLinks()).toBe(30);
    await expect.element(more()).toHaveTextContent(`+${hiddenLinks()}`);
  });

  test('+N expands the line in place, and Show less folds it back', async () => {
    render(line());
    await more().click();
    await expect.element(page.getByRole('button', { name: 'Show less' })).toBeVisible();
    expect(hiddenLinks()).toBe(0);
    expect(visibleLinks().count).toBe(30);
    expect(visibleLinks().rows).toBeGreaterThan(1);

    await page.getByRole('button', { name: 'Show less' }).click();
    await expect.element(more()).toBeVisible();
    expect(visibleLinks().rows).toBe(1);
    expect(hiddenLinks()).toBeGreaterThan(0);
  });

  test('a wider sidebar shows more links', async () => {
    render(line(), { width: 300 });
    await expect.element(more()).toBeVisible();
    const narrow = visibleLinks().count;

    (document.querySelector('[data-testid="sidebar"]') as HTMLElement).style.width = '900px';
    await expect.poll(() => visibleLinks().count).toBeGreaterThan(narrow);
    expect(visibleLinks().rows).toBe(1);
  });

  test('reads as comma-separated names, each linking to its feed, under its display name', async () => {
    tags = [tag(1, 'castle'), tag(2, '1girl'), tag(3, 'river')];
    render(line());
    await expect.element(page.getByRole('link', { name: 'river' })).toBeVisible();
    expect(sidebarLinks().map((link) => link.textContent)).toEqual([
      'castle, ',
      'woman, ',
      'river',
    ]);
    expect(sidebarLinks()[0].getAttribute('href')).toContain('tags=1');
    // Everything fits: no +N.
    expect(
      (document.querySelector('[data-testid="sidebar"]') as HTMLElement).innerText
    ).not.toMatch(/\+\d/);
  });

  test('+N never counts tags this viewer may not see', async () => {
    tags = [
      ...Array.from({ length: 20 }, (_, i) => tag(i + 1, `public ${i + 1}`)),
      ...Array.from({ length: 10 }, (_, i) => tag(100 + i, `restricted ${i + 1}`, R)),
    ];
    render(line(), { flags: { canViewNsfw: false } });
    await expect.element(more()).toBeVisible();

    expect(visibleLinks().count + hiddenLinks()).toBe(20);
    expect(document.body.textContent).not.toContain('restricted');
  });

  // Decision (hq:new_image_sidebar_cb9p): any signed-in viewer votes on tags, as on the V1 page.
  // Community votes are how a wrong tag gets corrected; do not narrow this back to owner and mods.
  test('a signed-in viewer who is not the owner gets the ⋯ editor; the line itself has no vote arrows', async () => {
    tags = manyTags.slice(0, 3);
    render(line());
    await expect.element(page.getByRole('link', { name: /tag number 1/ })).toBeVisible();
    const sidebar = document.querySelector('[data-testid="sidebar"]')!;
    expect(editButton().query(), 'the ⋯ tag editor').not.toBeNull();
    expect(sidebar.querySelectorAll('.tabler-icon-arrow-big-up').length).toBe(0);
    expect(sidebar.querySelectorAll('.tabler-icon-plus').length).toBe(0);
  });

  test('a signed-out viewer gets the links and no ⋯', async () => {
    tags = manyTags.slice(0, 3);
    render(line(), { viewer: null });
    await expect.element(page.getByRole('link', { name: /tag number 1/ })).toBeVisible();
    expect(editButton().query()).toBeNull();
  });

  // A rating vote, not a tag vote: the spec (v8, Task 2) keeps its click.
  test("the rating badge keeps today's rating vote", async () => {
    tags = manyTags.slice(0, 3);
    render(line());
    await expect.element(page.getByText('PG', { exact: true })).toBeVisible();
    await page.getByText('PG', { exact: true }).click();
    await expect.element(page.getByRole('dialog', { name: 'Vote for image rating' })).toBeVisible();
  });
});

describe('the editor behind ⋯ (any signed-in viewer)', () => {
  const modal = () => page.getByRole('dialog', { name: 'Tags' });
  const modalChip = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('[role="dialog"] a')]
      .find((link) => link.textContent === name)!
      .closest('.mantine-Badge-root') as HTMLElement;
  const modalAdders = () =>
    [...document.querySelectorAll<HTMLElement>('[role="dialog"] .mantine-Badge-root')].filter(
      (badge) => badge.querySelector('.tabler-icon-plus')
    );
  const settleDebounce = () => new Promise((resolve) => setTimeout(resolve, 600));

  test('a viewer upvotes, downvotes and un-votes; each reaches the server', async () => {
    tags = manyTags.slice(0, 3);
    render(line());
    await editButton().click();
    await expect.element(modal()).toBeVisible();

    const [up, down] = modalChip('tag number 1').querySelectorAll('button');
    (up as HTMLElement).click();
    await expect.poll(() => sent('tag.addTagVotes').length).toBe(1);
    await settleDebounce();
    (down as HTMLElement).click();
    await expect.poll(() => sent('tag.addTagVotes').length).toBe(2);
    await settleDebounce();
    (down as HTMLElement).click();
    await expect.poll(() => sent('tag.removeTagVotes').length).toBe(1);

    expect(sent('tag.addTagVotes')).toEqual([
      { tags: ['tag number 1'], vote: 1, type: 'image', id: IMAGE_ID },
      { tags: ['tag number 1'], vote: -1, type: 'image', id: IMAGE_ID },
    ]);
    expect(sent('tag.removeTagVotes')).toEqual([
      { tags: ['tag number 1'], type: 'image', id: IMAGE_ID },
    ]);
  });

  test('a viewer adds a tag', async () => {
    tags = manyTags.slice(0, 3);
    render(line());
    await editButton().click();
    await expect.element(modal()).toBeVisible();
    expect(modalAdders()).toHaveLength(1);
    modalAdders()[0].click();
    const input = page.getByPlaceholder('Type your tag');
    await expect.element(input).toBeVisible();
    await userEvent.type(input, 'castle{Enter}');

    await expect
      .poll(() => sent('tag.addTagVotes'))
      .toEqual([{ tags: ['castle'], vote: 1, type: 'image', id: IMAGE_ID }]);
  });

  test("a tag's hide menu opens above the dialog and takes the click", async () => {
    tags = manyTags.slice(0, 3);
    render(line());
    await editButton().click();
    await expect.element(modal()).toBeVisible();
    const dots = modalChip('tag number 1').querySelector('.tabler-icon-dots-vertical')!;
    (dots.closest('button') as HTMLElement).click();
    const item = page.getByRole('menuitem', { name: /Hide content with this tag/ });
    await expect.element(item).toBeVisible();

    const rect = item.element().getBoundingClientRect();
    const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    // Behind the dialog, the topmost element here is the dialog's own layer, not the item.
    expect(top?.closest('[role="menuitem"]'), `topmost is ${top?.className}`).toBe(item.element());
  });

  test('a tag up for vote shows its hover card above the dialog', async () => {
    const voting = { ...tag(1, 'tag number 1'), concrete: false, lastUpvote: new Date() };
    tags = [voting as unknown as ReturnType<typeof tag>, tag(2, 'tag number 2')];
    render(line());
    await editButton().click();
    await expect.element(modal()).toBeVisible();
    await userEvent.hover(modal().getByRole('link', { name: 'tag number 1' }));
    const card = page.getByText('Up for consideration');
    await expect.element(card).toBeVisible();

    const rect = card.element().getBoundingClientRect();
    const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    expect(top, `topmost is ${top?.className}`).toBe(card.element());
  });

  test('a moderator adds a moderation tag', async () => {
    tags = manyTags.slice(0, 3);
    render(line(), { viewer: moderator });
    await editButton().click();
    await expect.element(modal()).toBeVisible();
    // The moderation adder is the second add control, beside today's.
    expect(modalAdders()).toHaveLength(2);
    modalAdders()[1].click();
    await expect.element(page.getByRole('checkbox').first()).toBeInTheDocument();
    (page.getByRole('checkbox').first().element() as HTMLElement).click();

    await expect.poll(() => sent('tag.addTagVotes').length).toBe(1);
    expect(sent('tag.addTagVotes')[0]).toMatchObject({ vote: 1, type: 'image', id: IMAGE_ID });
  });
});

describe('with the flag off (variant "full")', () => {
  test('chips keep their vote arrows, and an upvote reaches the server', async () => {
    tags = manyTags.slice(0, 3);
    render(<VotableTags entityType="image" entityId={IMAGE_ID} canAdd collapsible />);
    await expect.element(page.getByRole('link', { name: 'tag number 1' })).toBeVisible();
    const chip = page
      .getByRole('link', { name: 'tag number 1' })
      .element()
      .closest('.mantine-Badge-root')!;
    (chip.querySelector('button') as HTMLElement).click();

    await expect
      .poll(() => sent('tag.addTagVotes'))
      .toEqual([{ tags: ['tag number 1'], vote: 1, type: 'image', id: IMAGE_ID }]);
  });
});
