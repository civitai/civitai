import { useContainerSmallerThan } from '~/components/ContainerProvider/useContainerSmallerThan';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/**
 * The one place the profile decides phone vs wider layout. On phones the redesign keeps the tabs in
 * the site sub-nav and renders the sidebar inline; header, sidebar and sub-nav must agree, or the tab
 * bar doubles or disappears.
 */
export function useProfileRedesignLayout() {
  const isMobile = useContainerSmallerThan('sm');
  const redesign = !!useFeatureFlags().profileRedesign;
  return { isMobile, redesign, wideRedesign: redesign && !isMobile };
}
