import { createContext, useContext } from 'react';
import { useContainerSmallerThan } from '~/components/ContainerProvider/useContainerSmallerThan';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/**
 * The phone-or-wider guess for the profile's first render (server and hydration), from the
 * request's user agent (`profileLayoutSeedProps`, under `profileUaLayoutSeed`). Undefined (the
 * flag off, or a page that does not set it) keeps the wider layout until the container is measured.
 */
const ProfileInitialMobileContext = createContext<boolean | undefined>(undefined);
export const ProfileInitialMobileProvider = ProfileInitialMobileContext.Provider;

/**
 * The one place the profile decides phone vs wider layout. On phones the redesign keeps the tabs in
 * the site sub-nav and renders the sidebar inline; header, sidebar and sub-nav must agree, or the tab
 * bar doubles or disappears.
 *
 * The server cannot measure the container, so until it is measured the answer is the request's
 * device guess when the page passed one: without it a phone gets the wider layout in the HTML and
 * switches to the phone layout after mount, moving the whole page.
 */
export function useProfileRedesignLayout() {
  const initialMobile = useContext(ProfileInitialMobileContext);
  const isMobile = useContainerSmallerThan('sm', initialMobile);
  const redesign = !!useFeatureFlags().profileRedesign;
  return { isMobile, redesign, wideRedesign: redesign && !isMobile };
}
