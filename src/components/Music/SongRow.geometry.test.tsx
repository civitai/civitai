import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { PHONE_VIEWPORT, renderAtViewport } from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { SongRow } from '~/components/Music/SongRow';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import type { ImagesInfiniteModel } from '~/server/services/image.service';

const TITLE = "Crate Digger's Crisis Level";
/** Wider than the title's cell at either viewport. */
const LONG_TITLE = Array(12).fill(TITLE).join(' ');

const song = (username: string, title: string) =>
  ({
    id: 1,
    url: 'song-1.mp3',
    type: 'audio',
    metadata: { title, duration: 185 },
    user: { id: 101, username },
    stats: { likeCountAllTime: 3, commentCountAllTime: 1 },
  } as unknown as ImagesInfiniteModel);

const renderRow = (username: string, viewport: { width: number; height: number }, title = TITLE) =>
  renderAtViewport(
    <ScriptedTrpcNetwork
      answer={(path) => (path === 'image.getSongPlays' ? { 1: 12400 } : undefined)}
    >
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={{} as FeatureAccess}>
          <div style={{ padding: '0 16px' }}>
            <SongRow data={song(username, title)} index={0} />
          </div>
        </FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>,
    viewport
  );

/** The creator's link: their avatar and name, to their music. */
const creatorLink = (username: string) =>
  document.querySelector<HTMLAnchorElement>(`a[href="/user/${username}/music"]`)!;
const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
const byText = (tag: string, text: string) =>
  [...document.querySelectorAll(tag)]
    .find((el) => el.textContent === text)!
    .getBoundingClientRect();

/** The title's link, only as wide as its text, and the cell that holds the title's room. */
const titleLink = (title: string) =>
  [...document.querySelectorAll('a')].find((el) => el.textContent === title)!;
const titleCell = (title: string) => titleLink(title).parentElement!.getBoundingClientRect();

describe('the Song Row at phone width (Pencil `HGCfv`)', () => {
  test('puts the stats under the title, beside the creator, and leaves the title its room', async () => {
    await renderRow('CivitaiRadio', PHONE_VIEWPORT);
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="12400 plays"]')).toBeTruthy()
    );
    const title = titleCell(TITLE);
    const plays = box('[aria-label="12400 plays"]');
    expect(plays.top).toBeGreaterThanOrEqual(title.bottom);
    expect(title.width).toBeGreaterThanOrEqual(200);
    const creator = creatorLink('CivitaiRadio').getBoundingClientRect();
    expect(plays.left - creator.right).toBeLessThan(24);
    // The creator is a link, so it is a 24px target even with a 20px avatar.
    expect(creator.height).toBeGreaterThanOrEqual(24);
    const cell = creatorLink('CivitaiRadio').parentElement!;
    expect(cell.scrollWidth).toBeLessThanOrEqual(cell.clientWidth);
  });

  test('a 25-character username gives way to the stats, which never reach the duration', async () => {
    const longName = 'xX_SynthwaveNightRider_Xx';
    await renderRow(longName, PHONE_VIEWPORT);
    await vi.waitFor(() =>
      expect(document.querySelector('[aria-label="1 comments"]')).toBeTruthy()
    );
    // The cell clips the name; the link inside it runs on under the stats, hidden.
    const creator = creatorLink(longName).parentElement!.getBoundingClientRect();
    const plays = box('[aria-label="12400 plays"]');
    const comments = box('[aria-label="1 comments"]');
    const duration = byText('span', '3:05');
    expect(creator.right).toBeLessThanOrEqual(plays.left);
    expect(comments.right).toBeLessThanOrEqual(duration.left);
    expect(document.documentElement.scrollWidth).toBe(PHONE_VIEWPORT.width);
  });
});

test('a hovered title stays plain, as every link in the music feed does', async () => {
  await renderRow('CivitaiRadio', { width: 1440, height: 900 });
  const title = () => titleLink(TITLE);
  await vi.waitFor(() => expect(title()).toBeTruthy());
  await page.elementLocator(title()).hover();
  expect(getComputedStyle(title()).textDecorationLine).toBe('none');
});

test('on desktop the stats stay beside the title (Pencil `VQ3N0`)', async () => {
  await renderRow('CivitaiRadio', { width: 1440, height: 900 });
  await vi.waitFor(() => expect(document.querySelector('[aria-label="12400 plays"]')).toBeTruthy());
  const title = titleCell(TITLE);
  const plays = box('[aria-label="12400 plays"]');
  expect(plays.top).toBeLessThan(title.bottom);
  expect(plays.left).toBeGreaterThan(title.right);
  const cover = box('img, svg').right;
  const rank = [...document.querySelectorAll('span')].find(
    (el) => el.textContent === '1' && !el.closest('[aria-label]')
  )!;
  expect(rank.getBoundingClientRect().right).toBeLessThanOrEqual(title.left);
  expect(title.left).toBeGreaterThanOrEqual(cover);
  expect(title.width).toBeGreaterThan(300);
});

test.each([
  { name: 'phone', viewport: PHONE_VIEWPORT, room: 200 },
  { name: 'desktop', viewport: { width: 1440, height: 900 }, room: 300 },
])('a long title takes all its room before it is cut off ($name)', async ({ viewport, room }) => {
  await renderRow('CivitaiRadio', viewport, LONG_TITLE);
  await vi.waitFor(() => expect(document.querySelector('[aria-label="12400 plays"]')).toBeTruthy());
  const link = titleLink(LONG_TITLE);
  const { width, right } = link.getBoundingClientRect();
  expect(link.scrollWidth).toBeGreaterThan(link.clientWidth);
  expect(width).toBeGreaterThan(room);
  expect(right).toBeCloseTo(titleCell(LONG_TITLE).right, 0);
  expect(right).toBeLessThanOrEqual(byText('span', '3:05').left);
});
