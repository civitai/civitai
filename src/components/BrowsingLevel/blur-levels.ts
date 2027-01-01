import { sessionBrowsingPreference } from '~/components/CivitaiWrapped/session-browsing-preference';
import {
  browsingModeDefaults,
  nsfwBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';

/**
 * Browsing-level rules shared by `BrowsingLevelProvider` and server modules; keep them React-free.
 * `BrowsingLevelProvider`'s `userBrowsingLevel`: the saved level, or public while NSFW is off. */
export function viewerUserBrowsingLevel({
  showNsfw,
  browsingLevel,
}: {
  showNsfw: boolean;
  browsingLevel: number;
}) {
  return showNsfw ? browsingLevel : publicBrowsingLevelsFlag;
}

/** `AppProvider`'s `allowMatureContent`: every domain but green. */
export function domainAllowsMatureContent(domain: string | null | undefined) {
  return domain !== 'green';
}

/**
 * `BrowsingLevelProvider`'s `blurLevels`, the set `ImageGuard2` blurs (`isBlurredLevel`): every
 * mature level under "blur mature content", else the mature levels the viewer does not browse.
 */
export function imageGuardBlurLevels({
  blurNsfw,
  userBrowsingLevel,
}: {
  blurNsfw: boolean;
  userBrowsingLevel: number;
}) {
  return blurNsfw ? nsfwBrowsingLevelsFlag : Flags.diff(nsfwBrowsingLevelsFlag, userBrowsingLevel);
}

/**
 * `CivitaiSessionProvider`'s signed-in `blurNsfw`: the `getSettings` value when read, else the
 * session's; a domain without mature content (green) overrides both with the default (blur).
 */
export function sessionBlurNsfw({
  user,
  settingsBlurNsfw,
  allowMatureContent,
}: {
  user: { blurNsfw: boolean };
  settingsBlurNsfw: boolean | undefined;
  allowMatureContent: boolean;
}) {
  if (!allowMatureContent) return browsingModeDefaults.blurNsfw;
  return settingsBlurNsfw ?? user.blurNsfw;
}

/**
 * The `blurLevels` a SIGNED-IN viewer's page renders with on its first paint, from the inputs
 * `_app` hands the client: the session, the `user.getSettings` seed, the domain and the region —
 * `sessionBrowsingPreference` and `sessionBlurNsfw` as `CivitaiSessionProvider` applies them, then
 * `viewerUserBrowsingLevel` and `imageGuardBlurLevels` as `BrowsingLevelProvider` does. Never for a
 * crawler (`verifiedBot: false`).
 */
export function signedInViewerBlurLevels({
  user,
  settings,
  allowMatureContent,
  isRestricted,
}: {
  user: { showNsfw: boolean; blurNsfw: boolean; browsingLevel: number };
  settings: { showNsfw?: boolean; blurNsfw?: boolean };
  allowMatureContent: boolean;
  isRestricted: boolean;
}) {
  const preference = sessionBrowsingPreference({
    user,
    settingsShowNsfw: settings.showNsfw,
    allowMatureContent,
    isRestricted,
    verifiedBot: false,
  });
  return imageGuardBlurLevels({
    blurNsfw: sessionBlurNsfw({ user, settingsBlurNsfw: settings.blurNsfw, allowMatureContent }),
    userBrowsingLevel: viewerUserBrowsingLevel(preference),
  });
}
