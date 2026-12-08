import { resemblesReservedModerationUsername } from '~/server/auth/moderation-account';
import { isReservedSystemUsername } from '~/server/auth/reserved-system-usernames';
import { BlocklistType } from '~/server/common/enums';
import { getBlocklistData } from '~/server/services/blocklist.service';
import { isUsernameBlocked } from '~/server/utils/username-blocklist';
import blockedUsernames from '~/utils/blocklist-username.json';

export const isUsernamePermitted = async (username: string): Promise<boolean> => {
  if (resemblesReservedModerationUsername(username)) return false;
  if (isReservedSystemUsername(username)) return false;
  if (isUsernameBlocked(username, blockedUsernames)) return false;

  const [exact, partial] = await Promise.all([
    getBlocklistData(BlocklistType.UsernameExact),
    getBlocklistData(BlocklistType.UsernamePartial),
  ]);
  return !isUsernameBlocked(username, { exact, partial });
};
