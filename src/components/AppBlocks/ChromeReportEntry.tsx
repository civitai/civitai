import { ActionIcon } from '@mantine/core';
import { IconFlag } from '@tabler/icons-react';
import { useState } from 'react';

import { Tooltip } from '~/components/MantineOverlays';
import {
  ReportListingModal,
  type ReportListingTarget,
  useReportListingAffordance,
} from '~/components/Apps/ReportListingModal';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useOptionalFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { AppFeedbackTarget } from '~/server/schema/app-feedback.schema';
import { hasAppsStoreAccess } from '~/shared/utils/app-blocks-access';
import { appReportEntryTarget, appReportRoute } from './appFeedbackChrome';
import type { BlockHostSurface } from './blockInitFragmentGate';

export const APP_REPORT_BUTTON_LABEL = 'Report this app';

/** Hover for a pointer, and focus so a keyboard user sees the label too (Mantine: hover only). */
const TOOLTIP_EVENTS = { hover: true, focus: true, touch: false };

/**
 * "Report this app" in the running app's chrome, beside the feedback button: a report to the
 * moderators that the app itself does not have to build. It files the store's own listing report
 * (`appListings.reportListing`) by TARGET, so it lands in the off-site reports queue.
 *
 * Renders `null` unless `appReportEntryTarget` admits the viewer, and asks the server nothing on
 * mount: the server checks the flag and resolves the listing when the report is sent.
 *
 * Trigger and modal live together here because the trigger is a bar button, not an item in a ⋮
 * surface that unmounts on close. The trigger goes disabled once this viewer's report lands
 * (`useReportListingAffordance`), as the store's ⋮ item does. The chrome keys this component on
 * the target, so a page host reused for another app starts fresh, and the report input is taken
 * at click time, so a modal opened for one route reports that route.
 */
export function ChromeReportEntry({
  target,
  hostSurface,
  appRoute,
}: {
  target: AppFeedbackTarget | null;
  hostSurface: BlockHostSurface | undefined;
  /** The app's own route on the page host. */
  appRoute?: string;
}) {
  const currentUser = useCurrentUser();
  const features = useOptionalFeatureFlags();
  const entry = appReportEntryTarget({
    isSignedIn: !!currentUser,
    hasStoreAccess: hasAppsStoreAccess(features),
    flagOn: !!features?.appBlocksChromeReport,
    hostSurface,
    target,
  });
  if (!entry) return null;
  return <ChromeReportEntryBody target={entry} appRoute={appRoute} />;
}

function ChromeReportEntryBody({
  target,
  appRoute,
}: {
  target: AppFeedbackTarget;
  appRoute?: string;
}) {
  const report = useReportListingAffordance();
  const [input, setInput] = useState<ReportListingTarget | null>(null);
  const open = () => {
    const route = appReportRoute(appRoute);
    setInput(route ? { target, appRoute: route } : { target });
    report.triggerProps.onClick();
  };
  return (
    <>
      <Tooltip
        label={report.reported ? 'Reported' : APP_REPORT_BUTTON_LABEL}
        withArrow
        openDelay={300}
        events={TOOLTIP_EVENTS}
      >
        <ActionIcon
          variant="subtle"
          color="gray"
          size="sm"
          aria-label={report.reported ? 'Reported' : APP_REPORT_BUTTON_LABEL}
          data-testid="app-block-report-button"
          disabled={report.triggerProps.disabled}
          onClick={open}
          // The bar is `nowrap` and must stay one line (CHROME_BAR_PX); see the ⋮ trigger.
          style={{ flexShrink: 0 }}
        >
          <IconFlag size={16} stroke={1.5} />
        </ActionIcon>
      </Tooltip>
      {input && <ReportListingModal input={input} {...report.modalProps} />}
    </>
  );
}
