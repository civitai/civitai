import dynamic from 'next/dynamic';
import { LegacyUserMenu, UserMenuTrigger } from '~/components/AppLayout/AppHeader/UserMenu';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

// Apart from UserMenu.tsx: the V2 menu imports its parts from there (docs/dev/import-cycles.md).

// ssr: false: rendered on the server, the lazy chunk was not ready at hydration and React
// reported a mismatch.
const UserMenuV2 = dynamic(() => import('~/components/AppLayout/AppHeader/UserMenuV2/UserMenuV2'), {
  ssr: false,
  loading: () => <UserMenuTrigger open={false} />,
});

export function UserMenu() {
  const features = useFeatureFlags();
  return features.userMenuV2 ? <UserMenuV2 /> : <LegacyUserMenu />;
}
