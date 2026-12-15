import {
  allBrowsingLevelsFlag,
  browsingModeDefaults,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

/**
 * The viewer's own browsing preference (`showNsfw`, `browsingLevel`) as `CivitaiSessionProvider`
 * hands it to the browsing-settings store. Pure, so a server render can compute the level the
 * client will ask with (the /models landing seed) from the same inputs `_app` hands the client.
 *
 * - Signed out: the public defaults, except a verified crawler on a domain that allows mature
 *   content, which gets every level.
 * - Signed in: the `getSettings` value of `showNsfw` when read (it is patched at once on change),
 *   else the session's; the saved level, or SFW in a restricted region. As saved: nothing here
 *   drops a bit the viewer may not use, so the level can differ from the server's normalised one.
 * - A domain without mature content (green) overrides both with the defaults.
 */
export function sessionBrowsingPreference({
  user,
  settingsShowNsfw,
  allowMatureContent,
  isRestricted,
  verifiedBot,
}: {
  user: { showNsfw: boolean; browsingLevel: number } | null | undefined;
  settingsShowNsfw: boolean | undefined;
  allowMatureContent: boolean;
  isRestricted: boolean;
  verifiedBot: boolean;
}): { showNsfw: boolean; browsingLevel: number } {
  const defaults = {
    showNsfw: browsingModeDefaults.showNsfw,
    browsingLevel: browsingModeDefaults.browsingLevel,
  };
  if (!user)
    return verifiedBot && allowMatureContent
      ? { showNsfw: true, browsingLevel: allBrowsingLevelsFlag }
      : defaults;
  if (!allowMatureContent) return defaults;
  return {
    showNsfw: settingsShowNsfw ?? user.showNsfw,
    browsingLevel: isRestricted ? sfwBrowsingLevelsFlag : user.browsingLevel,
  };
}
