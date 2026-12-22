import { describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import {
  box,
  LOADABLE_IMAGE_DATA_URI,
  PHONE_VIEWPORT,
  renderAtViewport,
} from '../../../../test/geometry-setup';
import { ContainerProvider } from '~/components/ContainerProvider/ContainerProvider';
import { ProfileCoverFill, ProfileCoverFrame } from '~/components/Profile/ProfileCoverFill';

// Wider than the 1920px the cover requests from the image CDN, as on the reporter's ultrawide screen.
const ULTRAWIDE = { width: 2560, height: 900 } as const;

describe('ProfileCoverFill', () => {
  test('fills a column wider than the 1920px it requests', async () => {
    await renderAtViewport(
      <div data-testid="cover-box" className="relative h-[400px] w-full">
        <ProfileCoverFill
          image={{ id: 1, url: LOADABLE_IMAGE_DATA_URI, name: 'cover', type: 'image', width: 4000 }}
        />
      </div>,
      ULTRAWIDE
    );
    const image = page.getByAltText('cover');
    await expect.element(image).toBeInTheDocument();

    const coverBox = box(page.getByTestId('cover-box').element());
    expect(coverBox.width).toBe(ULTRAWIDE.width);
    expect(box(image.element()).width).toBe(coverBox.width);
  });
});

// The profile column is a container of its own (AppLayout's ScrollArea), beside the 320px sidebar.
function ProfileColumn({ mainWidth, columnWidth }: { mainWidth: number; columnWidth: number }) {
  return (
    <ContainerProvider containerName="main" style={{ width: mainWidth }}>
      <div className="px-4 @container" style={{ width: columnWidth }}>
        <div data-testid="column-content">
          <ProfileCoverFrame>
            <div />
          </ProfileCoverFrame>
        </div>
      </div>
    </ContainerProvider>
  );
}

const cover = () =>
  box(document.querySelector('[data-testid="column-content"] > div') as HTMLElement);

describe('ProfileCoverFrame', () => {
  test('beside the sidebar it keeps the desktop 4:1 box inside the column', async () => {
    // A 1088px window: the sidebar shows, and the column beside it is under the phone breakpoint.
    const { observed } = await renderAtViewport(
      <ProfileColumn mainWidth={1088} columnWidth={768} />,
      {
        width: 1088,
        height: 900,
      }
    );
    expect(observed.width).toBe(1088);

    const content = box(page.getByTestId('column-content').element());
    expect(cover().left).toBe(content.left);
    expect(cover().width).toBe(content.width);
    expect(cover().height).toBeCloseTo(content.width / 4, 0);
  });

  test('on a phone it bleeds to the screen edges and shows the whole 4:1 banner', async () => {
    const { observed } = await renderAtViewport(
      <ProfileColumn mainWidth={PHONE_VIEWPORT.width} columnWidth={PHONE_VIEWPORT.width} />
    );
    expect(observed.width).toBe(390);

    expect(cover().left).toBe(0);
    expect(cover().width).toBe(390);
    expect(cover().height).toBeCloseTo(390 / 4, 0);
  });
});
