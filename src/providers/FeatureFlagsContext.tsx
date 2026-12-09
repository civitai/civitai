import { createContext, useContext } from 'react';
import { type FeatureAccess } from '~/server/services/feature-flags.service';

// The flag contexts and their hooks, with no runtime imports beyond React.
// `FeatureFlagsProvider` re-exports everything public here; app code keeps importing from
// there. This module exists so the component-test harness can mount
// `FixedFeatureFlagsProvider` without loading `FeatureFlagsProvider`'s module graph (tRPC and
// the transport setters), which a test's `vi.mock` factory for one of those modules would
// otherwise have to satisfy.

export const FeatureFlagsCtx = createContext<FeatureAccess | null>(null);
// Whether the per-user `getFeatureFlags` overlay has resolved. SSR seeds
// host-level flags synchronously, but user-specific flags arrive via the
// client query — consumers that would flash if they rendered against the
// anon SSR flags (chat icon, migration alerts) gate on this instead of
// forcing their own `getSettings` refetch.
export const FeatureFlagsReadyCtx = createContext<boolean>(true);

export type UseFeatureFlagsReturn = ReturnType<typeof useFeatureFlags>;
export const useFeatureFlags = () => {
  const context = useContext(FeatureFlagsCtx);
  if (!context) throw new Error('useFeatureFlags can only be used inside FeatureFlagsCtx');
  return context;
};
/**
 * The resolved flags, or `null` outside the provider.
 *
 * `useFeatureFlags` throws there, which is right for a component that cannot do
 * its job without flags. It is wrong for shared machinery that merely wants to
 * ASK — `useFeatureNotice` runs at every notice call site, and making it throw
 * would turn "this notice has no audience, so flags are irrelevant" into a
 * crash. Callers must decide what a `null` means for them; the notice hook
 * fails closed (see `isNoticeAudienceMatched`).
 */
export const useOptionalFeatureFlags = () => useContext(FeatureFlagsCtx);
/**
 * True once the per-user feature-flag overlay is known (or there is no logged-in
 * user). Use to defer rendering UI whose visibility depends on user flags, so it
 * doesn't flash against the anonymous SSR snapshot.
 */
export const useFeatureFlagsReady = () => useContext(FeatureFlagsReadyCtx);

/** Fixed flags with no per-user overlay, for harnesses (component tests). The app mounts
 * `FeatureFlagsProvider`. */
export function FixedFeatureFlagsProvider({
  flags,
  children,
}: {
  flags: Partial<FeatureAccess>;
  children: React.ReactNode;
}) {
  return (
    <FeatureFlagsCtx.Provider value={flags as FeatureAccess}>{children}</FeatureFlagsCtx.Provider>
  );
}
