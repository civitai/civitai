import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
// The header's cut is measured layout: both sheets must load or pills have no real width.
import '~/styles/globals.css';
import '@mantine/core/styles.layer.css';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork, type ScriptedAnswer } from '../../../../test/scriptedTrpcNetwork';
import { DialogProvider } from '~/components/Dialog/DialogProvider';
import { dialogStore } from '~/components/Dialog/dialogStore';
import { HiddenPreferencesProvider } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { ImageTagsCard } from '~/components/Image/DetailV2/ImageTagsCard';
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

const card = () => <ImageTagsCard imageId={IMAGE_ID} nsfwLevel={PG} />;

/** The header's pills a reader can see (computed visibility, not markup), and how many rows. */
const headerLinks = () => [
  ...document.querySelectorAll<HTMLElement>('[data-testid="image-tags-line"] a'),
];
const isShown = (link: HTMLElement) => getComputedStyle(link).visibility !== 'hidden';
function visibleLinks() {
  const links = headerLinks().filter(isShown);
  return {
    count: links.length,
    rows: new Set(links.map((link) => Math.round(link.getBoundingClientRect().top))).size,
  };
}
const hiddenLinks = () => headerLinks().filter((link) => !isShown(link)).length;
const more = () => page.getByText(/^\+\d+$/);
const header = () => page.getByRole('button', { name: /^(Expand|Collapse) Tags$/ });
/** A click on the header away from its links: the chevron. */
const clickChevron = () =>
  header()
    .element()
    .querySelector('svg:last-child')!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }));
const voteArrows = () => document.querySelectorAll('.tabler-icon-arrow-big-up').length;

beforeEach(() => {
  tags = manyTags;
  calls = [];
  localStorage.removeItem('image-detail-section:tags');
  localStorage.removeItem('showAllTags');
  dialogStore.closeAll();
  // `requireLogin` (the vote buttons' gate) reads the page's signed-in marker.
  window.isAuthed = true;
});

describe('the tags card, folded', () => {
  test.each([450, 375])('is one row of pills at %ipx, and +N counts the rest', async (width) => {
    render(card(), { width });
    await expect.element(more()).toBeVisible();
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');

    const { count, rows } = visibleLinks();
    expect(rows).toBe(1);
    expect(count).toBeGreaterThan(0);
    expect(count + hiddenLinks()).toBe(30);
    await expect.element(more()).toHaveTextContent(`+${hiddenLinks()}`);
    expect(voteArrows()).toBe(0);
  });

  test('a wider sidebar shows more pills', async () => {
    render(card(), { width: 300 });
    await expect.element(more()).toBeVisible();
    const narrow = visibleLinks().count;

    (document.querySelector('[data-testid="sidebar"]') as HTMLElement).style.width = '900px';
    await expect.poll(() => visibleLinks().count).toBeGreaterThan(narrow);
    expect(visibleLinks().rows).toBe(1);
  });

  // Comma-joined names were hard to tell apart; each tag is its own pill.
  test('each tag is its own pill linking to its feed, under its display name', async () => {
    tags = [tag(1, 'castle'), tag(2, '1girl'), tag(3, 'river')];
    render(card());
    await expect.element(page.getByRole('link', { name: 'river' })).toBeVisible();
    expect(headerLinks().map((link) => link.textContent)).toEqual(['castle', 'woman', 'river']);
    expect(headerLinks().every((link) => link.closest('.mantine-Badge-root'))).toBe(true);
    expect(headerLinks()[0].getAttribute('href')).toContain('tags=1');
    expect(isShown(more().element() as HTMLElement)).toBe(false);
  });

  test('+N never counts tags this viewer may not see', async () => {
    tags = [
      ...Array.from({ length: 20 }, (_, i) => tag(i + 1, `public ${i + 1}`)),
      ...Array.from({ length: 10 }, (_, i) => tag(100 + i, `restricted ${i + 1}`, R)),
    ];
    render(card(), { flags: { canViewNsfw: false } });
    await expect.element(more()).toBeVisible();

    expect(visibleLinks().count + hiddenLinks()).toBe(20);
    expect(document.body.textContent).not.toContain('restricted');
  });

  test('a tag click follows its link and leaves the card folded', async () => {
    tags = manyTags.slice(0, 3);
    render(card());
    const link = page.getByRole('link', { name: 'tag number 1' });
    await expect.element(link).toBeVisible();
    const element = link.element() as HTMLElement;
    let followed = false;
    element.addEventListener(
      'click',
      (event) => {
        followed = true;
        event.preventDefault();
      },
      { once: true }
    );
    element.click();
    expect(followed).toBe(true);
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');
  });

  // A rating vote, not a tag vote: the badge keeps its click, and it does not fold the card.
  test('the rating badge opens the rating vote and leaves the card folded', async () => {
    tags = manyTags.slice(0, 3);
    render(card());
    await expect.element(page.getByText('PG', { exact: true })).toBeVisible();
    await page.getByText('PG', { exact: true }).click();
    await expect.element(page.getByRole('dialog', { name: 'Vote for image rating' })).toBeVisible();
    await expect.element(header()).toHaveAttribute('aria-expanded', 'false');
  });
});

// Decision (#12686): any signed-in viewer votes on tags, as on the V1 page. Community votes are how
// a wrong tag gets corrected; do not narrow this back to owner and mods.
describe('the tags card, open (any signed-in viewer)', () => {
  const chip = (name: string) =>
    [...document.querySelectorAll<HTMLElement>('.mantine-Card-root a')]
      .filter((link) => !link.closest('[data-testid="image-tags-line"]'))
      .find((link) => link.textContent === name)!
      .closest('.mantine-Badge-root') as HTMLElement;
  const adders = () =>
    [...document.querySelectorAll<HTMLElement>('.mantine-Card-root .mantine-Badge-root')].filter(
      (badge) => badge.querySelector('.tabler-icon-plus')
    );
  const settleDebounce = () => new Promise((resolve) => setTimeout(resolve, 600));

  async function openCard() {
    clickChevron();
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(voteArrows).toBeGreaterThan(0);
  }

  test('opening shows every tag with its votes, and the choice is remembered', async () => {
    render(card());
    await expect.element(more()).toBeVisible();
    await openCard();
    await expect.element(page.getByRole('link', { name: 'tag number 30' })).toBeVisible();
    expect(voteArrows()).toBe(30);
    expect(localStorage.getItem('image-detail-section:tags')).toBe('true');
  });

  test('signed out, the card still opens to every tag as a link', async () => {
    window.isAuthed = false;
    render(card(), { viewer: null });
    await expect.element(more()).toBeVisible();
    clickChevron();
    await expect.element(header()).toHaveAttribute('aria-expanded', 'true');
    await expect.element(page.getByRole('link', { name: 'tag number 30' })).toBeVisible();
    expect(chip('tag number 1').querySelector('a')?.getAttribute('href')).toContain('tags=1');
  });

  test('a viewer upvotes, downvotes and un-votes; each reaches the server', async () => {
    tags = manyTags.slice(0, 3);
    render(card());
    await expect.element(page.getByRole('link', { name: 'tag number 1' })).toBeVisible();
    await openCard();

    const [up, down] = chip('tag number 1').querySelectorAll('button');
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
    render(card());
    await expect.element(page.getByRole('link', { name: 'tag number 1' })).toBeVisible();
    await openCard();
    expect(adders()).toHaveLength(1);
    adders()[0].click();
    const input = page.getByPlaceholder('Type your tag');
    await expect.element(input).toBeVisible();
    await userEvent.type(input, 'castle{Enter}');

    await expect
      .poll(() => sent('tag.addTagVotes'))
      .toEqual([{ tags: ['castle'], vote: 1, type: 'image', id: IMAGE_ID }]);
  });

  test('a moderator adds a moderation tag', async () => {
    tags = manyTags.slice(0, 3);
    render(card(), { viewer: moderator });
    await expect.element(page.getByRole('link', { name: 'tag number 1' })).toBeVisible();
    await openCard();
    // The moderation adder is the second add control, beside today's.
    expect(adders()).toHaveLength(2);
    adders()[1].click();
    await expect.element(page.getByRole('checkbox').first()).toBeInTheDocument();
    (page.getByRole('checkbox').first().element() as HTMLElement).click();

    await expect.poll(() => sent('tag.addTagVotes').length).toBe(1);
    expect(sent('tag.addTagVotes')[0]).toMatchObject({ vote: 1, type: 'image', id: IMAGE_ID });
  });
});

describe('with the flag off (the old sidebar)', () => {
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
