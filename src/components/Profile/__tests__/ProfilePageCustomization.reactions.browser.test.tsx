import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { ProfilePageCustomization } from '~/components/Profile/ProfilePageCustomization';
import { TwCosmeticWrapper } from '~/components/TwCosmeticWrapper/TwCosmeticWrapper';
import { installTrpcWire, renderWithTrpcWire } from '../../../../test/trpcWireHarness';

// The real customization component over the real tRPC client; only the server is fake.
let wire: ReturnType<typeof installTrpcWire>;
beforeEach(() => {
  wire = installTrpcWire({
    'userProfile.customization': () => ({
      background: null,
      pageTheme: { reactions: { opacity: 35 } },
    }),
  });
});
afterEach(() => wire.restore());

function Content() {
  return (
    <>
      <ProfilePageCustomization userId={1} />
      <div data-profile-content>
        <div data-images-card data-testid="plain" />
        <TwCosmeticWrapper
          cosmetic={{ cssFrame: 'linear-gradient(90deg, #8a6a1c 4%, #f5d77a 47%, #8a6a1c 95%)' }}
        >
          <div data-images-card data-testid="framed" />
        </TwCosmeticWrapper>
      </div>
    </>
  );
}

const background = (testId: string) =>
  getComputedStyle(document.querySelector(`[data-testid="${testId}"]`)!).backgroundColor;

describe('ProfilePageCustomization reaction box', () => {
  test('a framed card keeps its reaction box opaque, so the frame does not show through', async () => {
    renderWithTrpcWire(<Content />, {
      viewer: { id: 2, username: 'viewer' },
      flags: { profileRedesign: true },
    });
    // The component project renders the light scheme. The member's see-through box still applies
    // to an unframed card.
    await expect.poll(() => background('plain')).toBe('rgba(255, 255, 255, 0.35)');
    expect(background('framed')).toBe('rgb(255, 255, 255)');
  });
});
