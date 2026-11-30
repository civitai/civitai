import type { ReactNode } from 'react';
import { StoryTRPCProvider } from '../../../.ladle/trpc';
import { FixedSessionProvider } from '~/components/CivitaiWrapped/CivitaiSessionProvider';
import { CosmeticPreview } from '~/components/CosmeticShop/CosmeticPreview';
import { BrowserSettingsProvider } from '~/providers/BrowserSettingsProvider';
import { FeatureFlagsProvider } from '~/providers/FeatureFlagsProvider';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { CosmeticType } from '~/shared/utils/prisma/enums';

// The shop's preview of a profile sidebar background, as a signed-in buyer and a signed-out shopper.

const cosmetic = {
  id: 1,
  name: 'Splash',
  type: CosmeticType.SidebarBackground,
  source: 'Purchase',
  description: 'Art behind the top of your profile sidebar.',
  // Served from `public/` by Ladle, so the story needs no network.
  data: { url: 'http://localhost:61111/images/daily-challenge-hero.png', type: 'image' },
} as Parameters<typeof CosmeticPreview>[0]['cosmetic'];

const profile = {
  id: 1,
  username: 'buyer',
  deletedAt: null,
  image: null,
  profilePicture: null,
  cosmetics: [],
};

function Frame({ children, signedIn }: { children: ReactNode; signedIn: boolean }) {
  const inner = (
    <FeatureFlagsProvider flags={{} as FeatureAccess}>
      <BrowserSettingsProvider>
        <div className="w-[560px] rounded-lg bg-gray-0 p-6 dark:bg-dark-8">{children}</div>
      </BrowserSettingsProvider>
    </FeatureFlagsProvider>
  );
  return (
    <StoryTRPCProvider mocks={{ 'userProfile.get': profile }}>
      {signedIn ? (
        <FixedSessionProvider user={{ id: 1, username: 'buyer' }}>{inner}</FixedSessionProvider>
      ) : (
        inner
      )}
    </StoryTRPCProvider>
  );
}

export const SignedIn = () => (
  <Frame signedIn>
    <CosmeticPreview cosmetic={cosmetic} />
  </Frame>
);

export const SignedOut = () => (
  <Frame signedIn={false}>
    <CosmeticPreview cosmetic={cosmetic} />
  </Frame>
);
