import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';
import { ScriptedTrpcNetwork } from '../../../../test/scriptedTrpcNetwork';
import { ProfileSectionsSettingsInput } from '~/components/Profile/ProfileSectionsSettingsInput';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { ProfileSectionSchema } from '~/server/schema/user-profile.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

/**
 * On a phone, a finger on a section row has to scroll the customizer; only the grip may pick the
 * row up. A row that drags from anywhere leaves the user a sliver at the screen edge to scroll with.
 */

const value: ProfileSectionSchema[] = [
  { key: 'showcase', enabled: true },
  { key: 'popularModels', enabled: true },
  { key: 'popularArticles', enabled: true },
];

function renderInput(
  onChange: (value: ProfileSectionSchema[]) => void,
  {
    flags = {},
    sections = value,
  }: { flags?: Partial<FeatureAccess>; sections?: ProfileSectionSchema[] } = {}
) {
  return renderWithProviders(
    <ScriptedTrpcNetwork answer={() => undefined}>
      <FeatureFlagsProvider flags={{ profileRedesign: true, ...flags } as FeatureAccess}>
        <ProfileSectionsSettingsInput value={sections} onChange={onChange} />
      </FeatureFlagsProvider>
    </ScriptedTrpcNetwork>
  );
}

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
  test('a touch on the row body scrolls; only the grip reorders', async () => {
    const onChange = vi.fn();
    await renderInput(onChange);
    const label = el(page.getByText('Most popular articles', { exact: true }));
    const grip = el(page.getByRole('button', { name: 'Reorder Most popular articles' }));
    const target = el(page.getByRole('button', { name: 'Reorder Showcase' }));

    // `touch-action` is not inherited, so check every box between the label and the page.
    for (let node: HTMLElement | null = label; node; node = node.parentElement)
      expect(getComputedStyle(node).touchAction).not.toBe('none');
    await drag(label, target);
    expect(onChange).not.toHaveBeenCalled();

    expect(getComputedStyle(grip).touchAction).toBe('none');
    await drag(grip, target);
    await vi.waitFor(() => expect(firstKey(onChange)).toBe('popularArticles'));
  });

  test.each([
    { music: true, listed: true },
    { music: false, listed: false },
  ])('the Music row is offered only with the music flag ($music)', async ({ music, listed }) => {
    await renderInput(vi.fn(), {
      flags: { music },
      sections: [...value, { key: 'music', enabled: true }],
    });
    await expect.element(page.getByText('Most popular articles', { exact: true })).toBeVisible();
    expect(page.getByText('Music', { exact: true }).elements().length).toBe(listed ? 1 : 0);
  });
});
