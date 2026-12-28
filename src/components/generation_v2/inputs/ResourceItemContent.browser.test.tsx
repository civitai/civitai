import { describe, expect, test, vi, beforeEach } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithProviders } from '../../../../test/component-setup';

// =============================================================================
// ResourceItemContent — pure-helper exhaustion + real-component render
// =============================================================================
//
// Two layers, with honestly-different fidelity:
//
// LAYER 1 — the 5 PURE helpers (getResourceCompatibility / getResourceStatus /
//   getStatusClasses / isResourceDisabled / shouldShowModelLink). NO render, NO
//   mocks: these are plain functions imported from the REAL module. This is the
//   highest-value, fully-faithful layer — every branch is exercised against the
//   real implementation. A copier should note: because the rest of the file
//   mocks three child modules (below) but NOT ResourceItemContent itself, these
//   helper imports are the genuine exports.
//
// LAYER 2 — the REAL `ResourceItemContent` React component, rendered under the
//   scaffold providers (MantineProvider + QueryClient + next/router). To stand
//   it up we satisfy ONE required context and BOUNDARY-STUB three heavy leaf
//   children. What each mock shadows, and why:
//
//   * useAppContext (`~/providers/AppProvider`) — a REQUIRED context hook that
//     THROWS when there's no <AppProvider>. The component reads ONLY `domain`.
//     So the mock returns just `{ domain }` cast `as any`; every other AppContext
//     field is intentionally omitted — nothing in this component reads them, so a
//     fuller fixture would add no coverage. The mock is what makes the shield
//     (`domain.green` off, and sfwOnly, minor or an SFW-only base) drivable.
//
//   * The strength slider is NOT stubbed: `SliderInput` is light enough to render for real, so
//     its range, value, disabled state and the `onStrengthChange` wiring are asserted on the
//     actual control (role `slider`) rather than on a stub that could drift from it.
//
//   * EdgeMedia2 (`~/components/EdgeMedia/EdgeMedia`) — drags in
//     BrowserSettingsProvider + the edge-image/-video URL pipeline. Stubbed to a
//     thin <img> echoing `src`, just enough to confirm the image branch renders.
//     SHADOWS: all real CF-image URL building / animation logic.
//
//   * ResourceResidencyStatus (`~/components/ResourceLoad/ResourceResidency`) — a
//     REQUIRED-CONTEXT leaf added to the component after this file was written.
//     See the long note on its `vi.mock` below for why it has to be stubbed and
//     what it cost not to be. SHADOWS: the residency dot, its label and its live
//     `resourceLoad.getResidency` read. What the stub KEEPS observable is the row's
//     own `{!isDisabled}` render guard and the `resource.id -> modelVersionId` prop,
//     both pinned in Layer 2 ("residency row"). Nothing else about residency is
//     asserted here — nor by any other COMPONENT test; see the vi.mock note.
//
//   Mantine is NOT mocked (resolve.dedupe handles dual-React at the scaffold).
//
// SCOPE CAVEATS (so nobody over-trusts Layer 2):
//   - Fixtures are hand-built `as any`; nothing ENFORCES they match the real
//     GenerationResource shape, so a type drift wouldn't fail here.
//   - The status->indicator assertions key off each icon's tabler class
//     (`tabler-icon-*`) since the icons are nameless ThemeIcons inside HoverCards;
//     we assert exactly-one indicator by counting those classes. This pins the
//     wiring without adding aria-labels to the component (kept pristine).
//     partial and incompatible BOTH render an alert-triangle, so for those two
//     we additionally assert the ThemeIcon `color` attribute (yellow.7 vs red) —
//     the only thing distinguishing the two branches; the icon count alone lets
//     them swap silently. (A real a11y gap the test does NOT paper over: the
//     status ThemeIcons carry no accessible name, so SR users get the meaning
//     only via the mouse-hover tooltip. Adding a value-bearing aria-label to
//     each is a deliberate, tiny component change left out of this test PR.)
//   - getStatusClasses' returned class strings are applied by the CALLERS
//     (ResourceSelectInput/Multiple), not by ResourceItemContent itself, so
//     Layer 2 does not assert them — Layer 1 covers that helper directly.

// ---- Boundary stubs (hoisted; factories self-contained) ---------------------

vi.mock('~/components/EdgeMedia/EdgeMedia', () => ({
  EdgeMedia2: ({ src }: { src?: string }) => <img data-testid="edge-media" src={src} alt="" />,
}));

vi.mock('~/providers/AppProvider', () => ({
  useAppContext: vi.fn(),
}));

// 🔴 ResourceResidencyStatus is a REQUIRED-CONTEXT leaf, and leaving it real is what
// made this file permanently red (civitai#5364).
//
// The component grew a `<ResourceResidencyStatus>` row — the `{!isDisabled && …}`
// guarded block at ResourceItemContent.tsx:306-312, the element itself on 307 —
// after this file was written. That leaf calls `useCurrentUser()`, which calls
// `useCivitaiSessionContext()` — a hook that THROWS `missing CivitaiSessionContext`
// when there is no <CivitaiSessionProvider>, which this network-free scaffold
// deliberately does not supply. The throw happens during render, so `document.body`
// stays EMPTY and every `expect.element(...)` in Layer 2 below burns its full 15s
// locator timeout before failing with `Cannot find element with locator` — a message
// that points at the assertion rather than at the cause. 19 tests × 15s = ~285s of
// red per CI run, for one missing mock.
//
// The leaf ALSO issues `trpc.resourceLoad.getResidency.useQuery`, so mocking only
// `~/hooks/useCurrentUser` would move the throw to "Unable to find tRPC Context"
// rather than remove it. One boundary stub closes both.
//
// 🔴 WHAT THE STUB SHADOWS — do NOT read it as "covered elsewhere". The residency
// dot, its label and the live `resourceLoad.getResidency` read are asserted nowhere
// in this file, before this stub or after, and nowhere else at the COMPONENT layer:
// `ResourceResidencyStatus`, `ResidencyBatchProvider`, `useResidency`,
// `useResourceResidency`, `LoadedMark`, `LoadedCornerBadge` and `StatusDot` are the
// subject of no test, and the two files naming `useRefreshResidencyOnOpen` only
// `vi.fn()` it. The one residency test under `src/components/` is
// `src/components/ResourceLoad/__tests__/resource-residency.test.ts`, which exercises
// the pure `describeResidency` availability->label mapping and renders nothing.
//
// Scope that claim to the component layer and no wider: the SERVER side is covered.
// `resourceLoad.getResidency` is a thin delegate to `getResourceResidency`
// (`src/server/routers/resource-load.router.ts`), and that function plus
// `bustResourceResidency` have tests in
// `src/server/services/__tests__/resource-load.service.test.ts`. So what a boundary
// stub here hides from the next reader is the RENDERED row, not the data behind it.
// (Derive rather than trust this paragraph:
// `grep -rl 'ResourceResidencyStatus\|ResidencyBatchProvider' src --include='*.test.ts*'`.)
//
// `importOriginal` rather than a bare factory on purpose: the other exports of that
// module stay REAL, so a future child reaching for one is not silently satisfied by
// an `undefined`.
vi.mock('~/components/ResourceLoad/ResourceResidency', async (importOriginal) => ({
  ...(await importOriginal<typeof ResourceResidencyModule>()),
  ResourceResidencyStatus: ({ modelVersionId }: { modelVersionId: number }) => (
    <div data-testid="residency-status" data-model-version-id={String(modelVersionId)} />
  ),
}));

import type * as ResourceResidencyModule from '~/components/ResourceLoad/ResourceResidency';
import {
  ResourceItemContent,
  getResourceCompatibility,
  getResourceStatus,
  getStatusClasses,
  isResourceDisabled,
  shouldShowModelLink,
} from './ResourceItemContent';
import { useAppContext } from '~/providers/AppProvider';
import { BrowsingModeOverrideCtx } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type { ResourceSelectOptions } from '~/components/ImageGeneration/GenerationForm/resource-select.types';

const appContextMock = vi.mocked(useAppContext);

// A fully-hydrated, compatible LORA resource. Override per test.
const makeResource = (over: Record<string, any> = {}): any => ({
  id: 555,
  name: 'v1.0',
  trainedWords: [],
  baseModel: 'SD1',
  canGenerate: true,
  hasAccess: true,
  settings: { strength: { min: -1, max: 2, default: 1 } },
  isOwnedByUser: false,
  isPrivate: false,
  model: { id: 42, name: 'My Cool Model', type: 'LORA', sfwOnly: false, minor: false },
  ...over,
});

// Count rendered tabler icons of a given suffix in the live DOM.
const countIcon = (suffix: string) => document.querySelectorAll(`.tabler-icon-${suffix}`).length;

// The residency row, as emitted by the boundary stub above. Counted rather than
// located so the SUPPRESSED case can assert a hard zero.
const residencyRows = () => document.querySelectorAll('[data-testid="residency-status"]');

// The Mantine `color` prop is rendered as a `color="..."` attribute on the
// ThemeIcon root that wraps the icon svg. partial and incompatible BOTH render
// an alert-triangle, so the icon class alone can't tell them apart — the
// disambiguator is the ThemeIcon color (yellow.7 vs red). Return it.
const iconThemeColor = (suffix: string) =>
  document
    .querySelector(`.tabler-icon-${suffix}`)
    ?.closest('.mantine-ThemeIcon-root')
    ?.getAttribute('color');

// =============================================================================
// LAYER 1 — pure helpers (no render, no mocks)
// =============================================================================

describe('getResourceCompatibility', () => {
  test('no baseModel -> full', () => {
    expect(getResourceCompatibility(undefined, 'LORA', { resources: [] })).toBe('full');
  });

  test('no options.resources -> full', () => {
    expect(getResourceCompatibility('SD1', 'LORA', {})).toBe('full');
    expect(getResourceCompatibility('SD1', 'LORA', undefined)).toBe('full');
  });

  test('no config for this type -> full', () => {
    const options: ResourceSelectOptions = {
      resources: [{ type: 'Checkpoint', baseModels: ['SDXL'] }],
    };
    expect(getResourceCompatibility('SD1', 'LORA', options)).toBe('full');
  });

  test('config present but no baseModels && no partialSupport -> full', () => {
    const options: ResourceSelectOptions = { resources: [{ type: 'LORA' }] };
    expect(getResourceCompatibility('SD1', 'LORA', options)).toBe('full');
  });

  test('baseModel in baseModels -> full', () => {
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SD1', 'SDXL'] }],
    };
    expect(getResourceCompatibility('SD1', 'LORA', options)).toBe('full');
  });

  test('baseModel in partialSupport (not in baseModels) -> partial', () => {
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'], partialSupport: ['SD1'] }],
    };
    expect(getResourceCompatibility('SD1', 'LORA', options)).toBe('partial');
  });

  test('baseModel in neither list -> null', () => {
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'], partialSupport: ['Pony'] }],
    };
    expect(getResourceCompatibility('SD1', 'LORA', options)).toBeNull();
  });
});

describe('getResourceStatus', () => {
  test('canGenerate false + private + not owned -> private', () => {
    const r = makeResource({ canGenerate: false, isPrivate: true, isOwnedByUser: false });
    expect(getResourceStatus(r)).toBe('private');
  });

  test('canGenerate false + private + OWNED -> unavailable (not private)', () => {
    const r = makeResource({ canGenerate: false, isPrivate: true, isOwnedByUser: true });
    expect(getResourceStatus(r)).toBe('unavailable');
  });

  test('canGenerate false + not private -> unavailable', () => {
    const r = makeResource({ canGenerate: false, isPrivate: false });
    expect(getResourceStatus(r)).toBe('unavailable');
  });

  test('canGenerate true + compatibility null -> incompatible', () => {
    const r = makeResource({ baseModel: 'SD1', model: { id: 1, name: 'M', type: 'LORA' } });
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'] }],
    };
    expect(getResourceStatus(r, options)).toBe('incompatible');
  });

  test('canGenerate true + compatibility partial -> partial', () => {
    const r = makeResource({ baseModel: 'SD1', model: { id: 1, name: 'M', type: 'LORA' } });
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'], partialSupport: ['SD1'] }],
    };
    expect(getResourceStatus(r, options)).toBe('partial');
  });

  test('canGenerate true + compatibility full -> compatible', () => {
    const r = makeResource();
    expect(getResourceStatus(r)).toBe('compatible');
  });
});

describe('getStatusClasses', () => {
  test('partial -> yellow border+background', () => {
    expect(getStatusClasses('partial')).toEqual({
      border: 'border-yellow-5',
      background: 'bg-yellow-1 dark:bg-yellow-9/20',
    });
  });

  test.each(['incompatible', 'private', 'unavailable'] as const)(
    '%s -> red border+background',
    (status) => {
      expect(getStatusClasses(status)).toEqual({
        border: 'border-red-5',
        background: 'bg-red-1 dark:bg-red-9/20',
      });
    }
  );

  test('compatible -> empty object', () => {
    expect(getStatusClasses('compatible')).toEqual({});
  });
});

describe('isResourceDisabled', () => {
  test.each(['incompatible', 'private', 'unavailable'] as const)('%s -> true', (s) => {
    expect(isResourceDisabled(s)).toBe(true);
  });

  test.each(['compatible', 'partial'] as const)('%s -> false', (s) => {
    expect(isResourceDisabled(s)).toBe(false);
  });
});

describe('shouldShowModelLink', () => {
  test('owned -> true even when private', () => {
    expect(shouldShowModelLink({ isOwnedByUser: true, isPrivate: true } as any)).toBe(true);
  });

  test('public (not private) + not owned -> true', () => {
    expect(shouldShowModelLink({ isOwnedByUser: false, isPrivate: false } as any)).toBe(true);
  });

  test('private + not owned -> false', () => {
    expect(shouldShowModelLink({ isOwnedByUser: false, isPrivate: true } as any)).toBe(false);
  });
});

// =============================================================================
// LAYER 2 — real component render (useAppContext mocked, children stubbed)
// =============================================================================

describe('ResourceItemContent (render)', () => {
  beforeEach(() => {
    appContextMock.mockReset();
    // Component reads ONLY domain; green=false makes SFW indicators active.
    appContextMock.mockReturnValue({ domain: { green: false, blue: true, red: false } } as any);
  });

  test('partial status renders exactly the yellow alert-triangle indicator', async () => {
    const r = makeResource({ baseModel: 'SD1', model: { id: 1, name: 'M', type: 'LORA' } });
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'], partialSupport: ['SD1'] }],
    };
    renderWithProviders(<ResourceItemContent resource={r} options={options} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    // partial = exactly one IconAlertTriangle; no lock/ban/shield.
    expect(countIcon('alert-triangle')).toBe(1);
    expect(countIcon('lock')).toBe(0);
    expect(countIcon('ban')).toBe(0);
    expect(countIcon('shield')).toBe(0);
    // partial and incompatible share the alert-triangle icon — the disambiguator
    // is the YELLOW ThemeIcon (incompatible is red). Without this, routing a
    // partial resource through the incompatible (scary red) branch passes.
    expect(iconThemeColor('alert-triangle')).toBe('yellow.7');
  });

  test('incompatible status renders exactly one alert-triangle, no other indicators', async () => {
    const r = makeResource({ baseModel: 'SD1', model: { id: 1, name: 'M', type: 'Checkpoint' } });
    const options: ResourceSelectOptions = {
      resources: [{ type: 'Checkpoint', baseModels: ['SDXL'] }],
    };
    renderWithProviders(<ResourceItemContent resource={r} options={options} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('alert-triangle')).toBe(1);
    expect(countIcon('lock')).toBe(0);
    expect(countIcon('ban')).toBe(0);
    // RED disambiguates incompatible from the yellow partial branch.
    expect(iconThemeColor('alert-triangle')).toBe('red');
  });

  test('private status renders the lock indicator only', async () => {
    const r = makeResource({
      canGenerate: false,
      isPrivate: true,
      isOwnedByUser: false,
      model: { id: 1, name: 'M', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('lock')).toBe(1);
    expect(countIcon('ban')).toBe(0);
    expect(countIcon('alert-triangle')).toBe(0);
  });

  test('unavailable status renders the ban indicator only', async () => {
    const r = makeResource({
      canGenerate: false,
      isPrivate: false,
      model: { id: 1, name: 'M', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('ban')).toBe(1);
    expect(countIcon('lock')).toBe(0);
    expect(countIcon('alert-triangle')).toBe(0);
  });

  test('sfw-only (domain not green) renders the green shield indicator', async () => {
    const r = makeResource({ model: { id: 1, name: 'M', type: 'Checkpoint', sfwOnly: true } });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('shield')).toBe(1);
    // compatible + sfw: no warning/lock/ban.
    expect(countIcon('alert-triangle')).toBe(0);
    expect(countIcon('ban')).toBe(0);
  });

  test('minor model (domain not green) ALSO renders the shield (the || operand)', async () => {
    // The minor operand of the shield condition.
    const r = makeResource({
      model: { id: 1, name: 'M', type: 'Checkpoint', sfwOnly: false, minor: true },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('shield')).toBe(1);
  });

  test('green domain SUPPRESSES the shield even when sfwOnly', async () => {
    // The !domain.green guard: on the green domain a sfwOnly resource shows NO
    // shield (green is the SFW-only surface, so the indicator is redundant).
    appContextMock.mockReturnValue({ domain: { green: true, blue: false, red: false } } as any);
    const r = makeResource({ model: { id: 1, name: 'M', type: 'Checkpoint', sfwOnly: true } });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('shield')).toBe(0);
  });

  // The shield is the generator's SFW-only marker on .red: it also covers resources on a base that
  // caps generation to PG-13.
  const hoverShield = async () => {
    const shield = document.querySelector('.tabler-icon-shield');
    expect(shield, 'shield rendered').toBeTruthy();
    await page.elementLocator(shield as Element).hover();
  };

  test.each(['Ideogram 4.5', 'SD 3.5 Large', 'SDXL Turbo'])(
    '%s checkpoint (domain not green) renders the shield with the generation copy',
    async (baseModel) => {
      const r = makeResource({ baseModel, model: { id: 1, name: 'M', type: 'Checkpoint' } });
      renderWithProviders(<ResourceItemContent resource={r} />);

      await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
      expect(countIcon('shield')).toBe(1);
      await hoverShield();
      await expect
        .element(page.getByText('This resource cannot be used to generate mature content'))
        .toBeInTheDocument();
    }
  );

  test.each(['Illustrious', 'SDXL 1.0', 'Flux.2 D'])(
    '%s checkpoint renders no shield',
    async (baseModel) => {
      const r = makeResource({ baseModel, model: { id: 1, name: 'M', type: 'Checkpoint' } });
      renderWithProviders(<ResourceItemContent resource={r} />);

      await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
      expect(countIcon('shield')).toBe(0);
    }
  );

  test('green domain SUPPRESSES the shield on a restricted base', async () => {
    appContextMock.mockReturnValue({ domain: { green: true, blue: false, red: false } } as any);
    const r = makeResource({
      baseModel: 'Ideogram 4.5',
      model: { id: 1, name: 'M', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('shield')).toBe(0);
  });

  test('showLink (public + not owned): model name is a link', async () => {
    const r = makeResource({
      isPrivate: false,
      isOwnedByUser: false,
      model: { id: 42, name: 'Linked Model', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    const link = page.getByRole('link', { name: 'Linked Model', exact: true });
    await expect.element(link).toBeInTheDocument();
    await expect.element(link).toHaveAttribute('href');
  });

  test('private + not owned: model name is plain text, NO link', async () => {
    const r = makeResource({
      canGenerate: false,
      isPrivate: true,
      isOwnedByUser: false,
      model: { id: 42, name: 'Hidden Model', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('Hidden Model', { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByRole('link', { name: 'Hidden Model', exact: true }))
      .not.toBeInTheDocument();
  });

  test('version-name secondary line shows (name) only when it differs from model name', async () => {
    const r = makeResource({
      name: 'epoch-12',
      model: { id: 1, name: 'My Cool Model', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('(epoch-12)', { exact: true })).toBeInTheDocument();
  });

  test('version-name secondary line absent when name equals model name (case-insensitive)', async () => {
    const r = makeResource({
      name: 'My Cool Model',
      model: { id: 1, name: 'my cool model', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('my cool model', { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByText('(My Cool Model)', { exact: true }))
      .not.toBeInTheDocument();
  });

  test('showLink={false} forces plain text even for a public resource', async () => {
    // The explicit override path: showLink = (showLinkProp ?? true) &&
    // shouldShowModelLink(resource). A public resource would normally link;
    // showLink={false} suppresses it.
    const r = makeResource({
      isPrivate: false,
      isOwnedByUser: false,
      model: { id: 42, name: 'Public Model', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} showLink={false} />);

    await expect.element(page.getByText('Public Model', { exact: true })).toBeInTheDocument();
    await expect
      .element(page.getByRole('link', { name: 'Public Model', exact: true }))
      .not.toBeInTheDocument();
  });

  test('Epoch badge renders when epochDetails.epochNumber is set', async () => {
    const r = makeResource({
      model: { id: 1, name: 'M', type: 'Checkpoint' },
      epochDetails: { jobId: 'j', fileName: 'f', epochNumber: 12, isExpired: false },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('Epoch 12', { exact: true })).toBeInTheDocument();
  });

  test('resource image renders via EdgeMedia2 (image branch)', async () => {
    const r = makeResource({
      model: { id: 1, name: 'M', type: 'Checkpoint' },
      image: {
        id: 9,
        url: 'abc-123',
        type: 'image',
        width: 100,
        height: 100,
        hash: 'h',
        nsfwLevel: 1,
      },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    const img = page.getByTestId('edge-media');
    await expect.element(img).toBeInTheDocument();
    await expect.element(img).toHaveAttribute('src', 'abc-123');
  });

  const matureImageResource = () =>
    makeResource({
      model: { id: 1, name: 'Mature Preview', type: 'Checkpoint' },
      image: {
        id: 9,
        url: 'x-video',
        type: 'video',
        width: 100,
        height: 100,
        hash: 'h',
        nsfwLevel: 8,
      },
    });

  test('a preview above the viewer browsing level is not rendered', async () => {
    renderWithProviders(<ResourceItemContent resource={matureImageResource()} />);

    await expect.element(page.getByText('Mature Preview')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="edge-media"]')).toBeNull();
  });

  test('the same preview renders for a viewer whose level admits it', async () => {
    renderWithProviders(
      <BrowsingModeOverrideCtx.Provider value={{ userBrowsingLevel: 1 | 2 | 4 | 8, blurLevels: 0 }}>
        <ResourceItemContent resource={matureImageResource()} />
      </BrowsingModeOverrideCtx.Provider>
    );

    await expect.element(page.getByTestId('edge-media')).toHaveAttribute('src', 'x-video');
  });

  test('a plain LoRA shows no Turbo badge', async () => {
    const r = makeResource({ model: { id: 1, name: 'M', type: 'LORA' } });
    renderWithProviders(<ResourceItemContent resource={r} />);
    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(page.getByText('Turbo', { exact: true }).query()).toBeNull();
  });

  test('a turbo LoRA shows the Turbo badge and keeps its strength slider', async () => {
    const r = makeResource({
      model: { id: 1, name: 'M', type: 'LORA' },
      samplingMode: 'turbo',
    });
    renderWithProviders(<ResourceItemContent resource={r} onStrengthChange={vi.fn()} />);

    await expect.element(page.getByText('Turbo', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole('slider', { name: 'M strength' })).toBeInTheDocument();
  });

  test("another kind's LoRA shows its own badge", async () => {
    const r = makeResource({
      model: { id: 1, name: 'M', type: 'LORA' },
      samplingMode: 'lightning',
    });
    renderWithProviders(<ResourceItemContent resource={r} />);
    await expect.element(page.getByText('Lightning', { exact: true })).toBeInTheDocument();
  });

  test('strength slider present for LORA + onStrengthChange + enabled; onChange wires back', async () => {
    // Distinct min/max (NOT the -1/2 fallbacks) so the min/max wiring has teeth.
    const r = makeResource({
      settings: { strength: { min: 0.1, max: 1.5, default: 1 } },
      model: { id: 1, name: 'M', type: 'LORA' },
    });
    const onStrengthChange = vi.fn();
    renderWithProviders(<ResourceItemContent resource={r} onStrengthChange={onStrengthChange} />);

    const slider = page.getByRole('slider', { name: 'M strength' });
    await expect.element(slider).toBeInTheDocument();
    // min/max from resource (not the isSameMinMaxStrength -1/2 fallback).
    await expect.element(slider).toHaveAttribute('aria-valuemin', '0.1');
    await expect.element(slider).toHaveAttribute('aria-valuemax', '1.5');

    // One step right from the version default of 1.
    (slider.element() as HTMLElement).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onStrengthChange).toHaveBeenCalledWith(1.05);
  });

  test('strength slider uses the -1/2 fallback when the bounds are equal', async () => {
    // Equal bounds are a version that set none it meant: the slider keeps the full range.
    const r = makeResource({
      settings: { strength: { min: 1, max: 1, default: 1 } },
      model: { id: 1, name: 'M', type: 'LORA' },
    });
    renderWithProviders(<ResourceItemContent resource={r} onStrengthChange={vi.fn()} />);

    const slider = page.getByRole('slider', { name: 'M strength' });
    await expect.element(slider).toBeInTheDocument();
    await expect.element(slider).toHaveAttribute('aria-valuemin', '-1');
    await expect.element(slider).toHaveAttribute('aria-valuemax', '2');
  });

  test('strength slider passes the disabled prop through and uses the value fallback', async () => {
    const r = makeResource({
      settings: { strength: { min: -1, max: 2, default: 0.8 } },
      model: { id: 1, name: 'M', type: 'LORA' },
    });
    renderWithProviders(<ResourceItemContent resource={r} onStrengthChange={vi.fn()} disabled />);

    const slider = page.getByRole('slider', { name: 'M strength' });
    await expect.element(slider).toBeInTheDocument();
    await expect.element(slider).toHaveAttribute('aria-disabled', 'true');
    await expect.element(slider).toHaveAttribute('aria-valuenow', '0.8');
  });

  test("strength slider prefers strengthValue over the version's default", async () => {
    const r = makeResource({
      settings: { strength: { min: -1, max: 2, default: 0.8 } },
      model: { id: 1, name: 'M', type: 'LORA' },
    });
    renderWithProviders(
      <ResourceItemContent resource={r} strengthValue={0.3} onStrengthChange={vi.fn()} />
    );

    const slider = page.getByRole('slider', { name: 'M strength' });
    await expect.element(slider).toBeInTheDocument();
    await expect.element(slider).toHaveAttribute('aria-valuenow', '0.3');
  });

  test('strength slider ABSENT when showStrength is false', async () => {
    const r = makeResource({ model: { id: 1, name: 'M', type: 'LORA' } });
    renderWithProviders(
      <ResourceItemContent resource={r} onStrengthChange={vi.fn()} showStrength={false} />
    );

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole('slider', { name: 'M strength' })).not.toBeInTheDocument();
  });

  test('strength slider ABSENT when no onStrengthChange', async () => {
    const r = makeResource({ model: { id: 1, name: 'M', type: 'LORA' } });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole('slider', { name: 'M strength' })).not.toBeInTheDocument();
  });

  test('strength slider ABSENT when type is not LORA/LoCon/DoRA', async () => {
    const r = makeResource({ model: { id: 1, name: 'M', type: 'Checkpoint' } });
    renderWithProviders(<ResourceItemContent resource={r} onStrengthChange={vi.fn()} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole('slider', { name: 'M strength' })).not.toBeInTheDocument();
  });

  test('strength slider ABSENT when status is disabled (incompatible)', async () => {
    const r = makeResource({ baseModel: 'SD1', model: { id: 1, name: 'M', type: 'LORA' } });
    const options: ResourceSelectOptions = {
      resources: [{ type: 'LORA', baseModels: ['SDXL'] }], // SD1 not listed -> incompatible
    };
    renderWithProviders(
      <ResourceItemContent resource={r} options={options} onStrengthChange={vi.fn()} />
    );

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    await expect.element(page.getByRole('slider', { name: 'M strength' })).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // The residency row's OWN render guard: `{!isDisabled && <ResourceResidencyStatus
  // … />}` (ResourceItemContent.tsx:306-312). Two reasons this pair exists rather
  // than being left to the stub:
  //
  //   1. At the merge base that guard is literally what SPLIT this describe block's
  //      two outcome sets. The five Layer 2 tests whose fixture carried a disabled
  //      status never reached the real leaf and passed; the other nineteen rendered
  //      it, threw, and burned their full 15s locator timeout. So the branch that
  //      hid the defect from a fifth of the block was itself asserted nowhere.
  //   2. Without them the stub's `data-testid="residency-status"` has no reader at
  //      all — it would be the only occurrence of that id in `src/`, i.e. an
  //      attribute emitted for nobody.
  //
  // These assert the guard in BOTH directions (1 row vs 0), and the enabled case
  // also pins the one prop the component passes down, `resource.id -> modelVersionId`.
  // Watched red first by inverting the guard to `{isDisabled && …}`: the enabled
  // case fails `expected +0 to be 1`, the suppressed case `expected 1 to be +0`.
  test('residency row renders for an ENABLED resource, carrying resource.id', async () => {
    // 777 is distinct from the default fixture id (555) AND from model.id (1), so a
    // mutant that hardcoded either, or passed the model id instead of the version
    // id, still fails the attribute assertion.
    const r = makeResource({ id: 777, model: { id: 1, name: 'M', type: 'Checkpoint' } });
    renderWithProviders(<ResourceItemContent resource={r} />);

    // Await a positive element first: this is what stops either of these two tests
    // from reading its count against an empty body (the exact failure mode the
    // residency stub exists to prevent).
    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(residencyRows().length).toBe(1);
    expect(residencyRows()[0].getAttribute('data-model-version-id')).toBe('777');
  });

  test('residency row is SUPPRESSED for a disabled resource (unavailable)', async () => {
    // canGenerate:false + not private -> `unavailable`, which Layer 1 pins as
    // disabled (`isResourceDisabled`). The ban indicator below proves we are on
    // that branch and that the component rendered, so the zero is a real absence.
    const r = makeResource({
      canGenerate: false,
      isPrivate: false,
      model: { id: 1, name: 'M', type: 'Checkpoint' },
    });
    renderWithProviders(<ResourceItemContent resource={r} />);

    await expect.element(page.getByText('M', { exact: true })).toBeInTheDocument();
    expect(countIcon('ban')).toBe(1);
    expect(residencyRows().length).toBe(0);
  });
});

// The file chip (docs/features/paid-model-loading.md, "The user's pick").
describe('ResourceItemContent (file chip)', () => {
  const choices = [
    { id: 1, label: 'bf16', name: 'model_bf16.safetensors', sizeKB: 1024, isDefault: true },
    { id: 2, label: 'int8', name: 'model_int8.safetensors', sizeKB: 512, isDefault: false },
  ];
  const checkpoint = (over: Record<string, any> = {}) =>
    makeResource({
      model: { id: 42, name: 'Ckpt', type: 'Checkpoint', sfwOnly: false, minor: false },
      fileChoices: choices,
      ...over,
    });

  beforeEach(() => {
    appContextMock.mockReset();
    appContextMock.mockReturnValue({ domain: { green: false, blue: true, red: false } } as any);
  });

  test('shows the picked file, and picking the default stores no pick', async () => {
    const onFileChange = vi.fn();
    renderWithProviders(
      <ResourceItemContent resource={checkpoint({ fileId: 2 })} onFileChange={onFileChange} />
    );

    const chip = page.getByRole('button', { name: 'Choose which file to generate with' });
    await expect.element(chip).toHaveTextContent('int8');
    await chip.click();
    await page.getByRole('menuitem', { name: /bf16/ }).click();
    expect(onFileChange).toHaveBeenLastCalledWith(undefined);

    await chip.click();
    await page.getByRole('menuitem', { name: /int8/ }).click();
    expect(onFileChange).toHaveBeenLastCalledWith(2);
  });

  test('no chip on a card that cannot change the value, or a version with no choices', async () => {
    renderWithProviders(<ResourceItemContent resource={checkpoint()} />);
    renderWithProviders(
      <ResourceItemContent
        resource={checkpoint({ id: 556, fileChoices: undefined })}
        onFileChange={vi.fn()}
      />
    );

    await expect.element(page.getByText('Ckpt').first()).toBeInTheDocument();
    expect(
      document.querySelectorAll('[aria-label="Choose which file to generate with"]')
    ).toHaveLength(0);
  });
});
