import { afterEach, describe, expect, test } from 'vitest';
import { cleanup } from 'vitest-browser-react';
import { IconClock } from '@tabler/icons-react';
import { renderAtViewport } from '../../../test/geometry-setup';
import { ProfileSection, ProfileSectionPreview } from '~/components/Profile/ProfileSection';
import { ShowcaseGrid } from '~/components/Profile/Sections/ShowcaseGrid';
import sectionClasses from '~/components/Profile/ProfileSection.module.css';

afterEach(() => cleanup());

// The loading skeleton is replaced by a ProfileSection around a ShowcaseGrid; any difference in
// header or grid shape makes the section jump when it loads.
async function measure(node: React.ReactNode, { panel = false, width = 1280 } = {}) {
  await renderAtViewport(
    <div className={panel ? sectionClasses.panelLayout : undefined}>
      <div className={sectionClasses.panelCell}>
        <div className={sectionClasses.profileSection} style={{ width }} data-testid="section">
          {node}
        </div>
      </div>
    </div>,
    { width: 1280, height: 900 }
  );
  const stack = document.querySelector('[data-testid="section"] > .mantine-Stack-root')!;
  const header = stack.firstElementChild as HTMLElement;
  const grid = stack.children[1] as HTMLElement | undefined;
  const result = {
    headerHeight: header.getBoundingClientRect().height,
    columns: grid && getComputedStyle(grid).gridTemplateColumns.split(' ').length,
    firstCellWidth: grid && (grid.firstElementChild as HTMLElement).getBoundingClientRect().width,
  };
  cleanup();
  return result;
}

const tile = <div style={{ aspectRatio: '7 / 9' }} />;

describe('ProfileSectionPreview', () => {
  for (const panel of [false, true]) {
    test(`header matches ProfileSection's (${panel ? 'redesign panel' : 'legacy'})`, async () => {
      const loaded = await measure(<ProfileSection title="Most recent" icon={<IconClock />} />, {
        panel,
      });
      const preview = await measure(<ProfileSectionPreview />, { panel });
      expect(loaded.headerHeight).toBeGreaterThan(0);
      expect(preview.headerHeight).toBe(loaded.headerHeight);
    });
  }

  // A 1140px content box (the section pads 16px a side) fits 4 tracks of 280px only when the gaps live inside the tracks, as ShowcaseGrid's do.
  test('grid has the columns and card width of the ShowcaseGrid that replaces it', async () => {
    const loaded = await measure(
      <ProfileSection title="Most popular models" icon={<IconClock />}>
        <ShowcaseGrid itemCount={14} rows={2}>
          {Array.from({ length: 14 }).map((_, i) => (
            <div key={i}>{tile}</div>
          ))}
        </ShowcaseGrid>
      </ProfileSection>,
      { width: 1172 }
    );
    const preview = await measure(<ProfileSectionPreview rowCount={2} />, { width: 1172 });
    expect(loaded.columns).toBe(4);
    expect(preview.columns).toBe(loaded.columns);
    expect(preview.firstCellWidth).toBe(loaded.firstCellWidth);
  });
});
