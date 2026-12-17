import { describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { box, LOADABLE_IMAGE_DATA_URI, renderAtViewport } from '../../../../test/geometry-setup';
import { SidebarBackgroundPreview } from '~/components/Profile/SidebarBackgroundPreview';
import { constants } from '~/server/common/constants';

const data = { url: LOADABLE_IMAGE_DATA_URI, type: 'image' as const };
const DESKTOP = { width: 1280, height: 800 } as const;
const { sidebarWidth, sidebarArtHeight, sidebarAvatarSize, sidebarAvatarTop } = constants.profile;

describe('SidebarBackgroundPreview', () => {
  test('marks the profile picture where ProfileSidebar draws it, at the sidebar scale', async () => {
    const { observed } = await renderAtViewport(<SidebarBackgroundPreview data={data} />, DESKTOP);
    expect(observed).toEqual(DESKTOP);
    const guide = page.getByTestId('sidebar-avatar-guide');
    await expect.element(guide).toBeVisible();

    const guideBox = box(guide.element());
    const artBox = box(guide.element().parentElement as HTMLElement);
    expect(artBox.width).toBe(sidebarWidth);
    expect(artBox.height).toBe(sidebarArtHeight);
    expect(guideBox.width).toBeCloseTo(sidebarAvatarSize, 0);
    expect(guideBox.height).toBeCloseTo(sidebarAvatarSize, 0);
    expect(guideBox.top - artBox.top).toBeCloseTo(sidebarAvatarTop, 0);
    expect(guideBox.left + guideBox.width / 2).toBeCloseTo(artBox.left + artBox.width / 2, 0);
  });

  test('the guide can be switched off to see the art alone', async () => {
    await renderAtViewport(<SidebarBackgroundPreview data={data} />, DESKTOP);
    await userEvent.click(page.getByText('Show profile picture size'));
    await expect.element(page.getByTestId('sidebar-avatar-guide')).not.toBeInTheDocument();
  });

  test("with `outlines`, the caller's toggle draws the art box and picture outlines instead", async () => {
    await renderAtViewport(<SidebarBackgroundPreview data={data} outlines />, DESKTOP);
    const art = page.getByTestId('sidebar-outline-art');
    await expect.element(art).toBeVisible();
    await expect.element(page.getByText('Show profile picture size')).not.toBeInTheDocument();
    await expect.element(page.getByTestId('sidebar-avatar-guide')).not.toBeInTheDocument();

    const artBox = box(art.element());
    const avatarBox = box(page.getByTestId('sidebar-outline-avatar').element());
    expect(artBox.width).toBe(sidebarWidth);
    expect(artBox.height).toBe(sidebarArtHeight);
    expect(avatarBox.width).toBeCloseTo(sidebarAvatarSize, 0);
    expect(avatarBox.height).toBeCloseTo(sidebarAvatarSize, 0);
    expect(avatarBox.top - artBox.top).toBeCloseTo(sidebarAvatarTop, 0);
  });

  test('`outlines` off draws neither', async () => {
    await renderAtViewport(<SidebarBackgroundPreview data={data} outlines={false} />, DESKTOP);
    await vi.waitFor(() => expect(document.querySelector('img')).toBeTruthy());
    await expect.element(page.getByTestId('sidebar-outline-art')).not.toBeInTheDocument();
    await expect.element(page.getByTestId('sidebar-avatar-guide')).not.toBeInTheDocument();
  });
});
