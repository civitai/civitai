import { AppsBuildRequestView } from '~/components/Apps/AppsBuildBody';
import { AppsPageLayout } from '~/components/Apps/AppsPageLayout';
import { APPS_PITCH_MEASURE } from '~/components/Apps/appsPageWidths';

/**
 * `/apps/build`'s `request` mode (a signed-in viewer the build gate refuses): the pitch and the
 * Request access panel in the shared layout.
 *
 * CENTRED, unlike the page's other modes: this is a recruiting pitch, often shown with no rail
 * beside it, so a left-aligned 960px column left most of a wide screen empty. It centres the way
 * the listing detail page does — the layout's declared `measure` + `align="center"`, which bounds
 * the title and the pitch together. Its own component so the geometry test can render exactly
 * what the page renders, without the page's shell.
 */
export function AppsBuildRequestLayout() {
  return (
    <AppsPageLayout title="Build" measure={APPS_PITCH_MEASURE} align="center">
      <AppsBuildRequestView />
    </AppsPageLayout>
  );
}
