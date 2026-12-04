import { useCurrentUser } from '~/hooks/useCurrentUser';

export const useIsParticipationBanned = () => !!useCurrentUser()?.meta?.contestBanDetails;
