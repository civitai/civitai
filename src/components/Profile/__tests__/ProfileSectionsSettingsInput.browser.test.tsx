import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ProfileSectionsSettingsInput } from '~/components/Profile/ProfileSectionsSettingsInput';
import type * as FeatureFlagsModule from '~/providers/FeatureFlagsProvider';
import type { ProfileSectionSchema } from '~/server/schema/user-profile.schema';

/**
 * On a phone, a finger on a section row has to scroll the customizer; only the grip may pick the
 * row up. A row that drags from anywhere leaves the user a sliver at the screen edge to scroll with.
 */

vi.mock('~/providers/FeatureFlagsProvider', async (orig) => ({
  ...(await orig<typeof FeatureFlagsModule>()),
  useFeatureFlags: () => ({ profileRedesign: true }),
}));

const value: ProfileSectionSchema[] = [
  { key: 'showcase', enabled: true },
  { key: 'popularModels', enabled: true },
  { key: 'popularArticles', enabled: true },
];

// dnd-kit's PointerSensor needs separate moves to activate and then to find the drop target.
async function drag(from: HTMLElement, to: HTMLElement) {
  const center = (e: HTMLElement) => {
    const r = e.getBoundingClientRect();
    return { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  };
  const a = center(from);
  const b = center(to);
  const pointer = { bubbles: true, isPrimary: true, pointerId: 1, button: 0 };
  from.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, ...a }));
  const frame = () => new Promise((resolve) => setTimeout(resolve, 50));
  for (const t of [0.1, 0.5, 1]) {
    await frame();
    document.dispatchEvent(
      new PointerEvent('pointermove', {
        ...pointer,
        clientX: a.clientX,
        clientY: a.clientY + (b.clientY - a.clientY) * t + (t === 0.1 ? 10 : 0),
      })
    );
  }
  await frame();
  document.dispatchEvent(new PointerEvent('pointerup', { ...pointer, ...b }));
  await frame();
}

const el = (locator: { element: () => Element }) => locator.element() as HTMLElement;
const firstKey = (onChange: ReturnType<typeof vi.fn>) =>
  (onChange.mock.lastCall?.[0] as ProfileSectionSchema[] | undefined)?.[0]?.key;

describe('ProfileSectionsSettingsInput', () => {
  test('a touch on the row body scrolls instead of starting a drag', async () => {
    const onChange = vi.fn();
    await renderWithProviders(<ProfileSectionsSettingsInput value={value} onChange={onChange} />);
    const label = el(page.getByText('Most popular articles', { exact: true }));
    const target = el(page.getByText('Showcase', { exact: true }));

    // `touch-action` is not inherited, so check every box between the label and the page.
    for (let node: HTMLElement | null = label; node; node = node.parentElement)
      expect(getComputedStyle(node).touchAction).not.toBe('none');
    await drag(label, target);
    expect(firstKey(onChange)).not.toBe('popularArticles');
  });

  test('dragging the grip reorders the section', async () => {
    const onChange = vi.fn();
    await renderWithProviders(<ProfileSectionsSettingsInput value={value} onChange={onChange} />);
    const grip = el(page.getByRole('button', { name: 'Reorder Most popular articles' }));
    const target = el(page.getByRole('button', { name: 'Reorder Showcase' }));

    expect(getComputedStyle(grip).touchAction).toBe('none');
    await drag(grip, target);
    await vi.waitFor(() => expect(firstKey(onChange)).toBe('popularArticles'));
  });
});
