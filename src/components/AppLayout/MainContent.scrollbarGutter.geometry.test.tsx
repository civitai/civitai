/**
 * The page scroller reserves its scrollbar gutter; other scroll areas do not.
 *
 * Where scrollbars take up space (not overlay scrollbars), a page that first paints shorter than
 * the window narrows by the scrollbar's width once its feed loads, and the centered masonry grid
 * moves sideways in the same frame: one layout shift covering the whole grid. `scrollbar-gutter:
 * stable` on the page scroller keeps that width fixed. Every other `ScrollArea` (modals, the right
 * aside, sidebars, panels) must NOT get it, or a non-overflowing one carries a permanent gutter.
 *
 * 🟡 STATE GUARD, not a behavioural one: this harness's headless Chromium hides scrollbars (they
 * take 0px), so a scrollbar appearing cannot narrow anything here and a test that grew the content
 * would pass with or without the fix. It pins the computed property on the real `MainContent`
 * scroller and its absence on a plain `ScrollArea`, both rendered side by side in one tree.
 */
import { describe, expect, test } from 'vitest';
import { cascadeEvidence, renderAtViewport } from '../../../test/geometry-setup';
import { ScriptedTrpcNetwork } from '../../../test/scriptedTrpcNetwork';
import { MainContent } from '~/components/AppLayout/AppLayout';
import { ScrollArea } from '~/components/ScrollArea/ScrollArea';
import { SignedOutSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';

function Page() {
  return (
    // Signed out, with no flags, over a network that never answers: the email banner and the
    // announcement slot MainContent holds render nothing.
    <ScriptedTrpcNetwork answer={() => undefined}>
      <SignedOutSessionProvider>
        <FeatureFlagsProvider flags={{} as FeatureAccess}>
          <div style={{ height: 600, display: 'flex' }}>
            <MainContent data-testid="page-scroller" subNav={null} footer={null}>
              <div style={{ height: 100 }} />
            </MainContent>
            <ScrollArea data-testid="plain-scroller">
              <div style={{ height: 100 }} />
            </ScrollArea>
          </div>
        </FeatureFlagsProvider>
      </SignedOutSessionProvider>
    </ScriptedTrpcNetwork>
  );
}

const style = (testId: string) =>
  getComputedStyle(document.querySelector(`[data-testid="${testId}"]`)!);

describe('MainContent: scrollbar gutter', () => {
  test('the page scroller reserves it, a plain ScrollArea does not', async () => {
    await renderAtViewport(<Page />, { width: 1200, height: 900 });
    expect(cascadeEvidence().tailwindFlexUtilityResolves, 'the real cascade did not load').toBe(
      true
    );
    // Both are real scrollers (`.scroll-area` loaded): without the cascade both would compute
    // `visible` and `auto`, and the negative case below would pass for the wrong reason.
    expect(style('page-scroller').overflowY).toBe('auto');
    expect(style('plain-scroller').overflowY).toBe('auto');

    expect(style('page-scroller').scrollbarGutter).toBe('stable');
    expect(style('plain-scroller').scrollbarGutter).toBe('auto');
  });
});
