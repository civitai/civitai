import { Alert } from '@mantine/core';
import { IconAlertTriangle } from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';

/**
 * Before payment, to a buyer whose account can't hang: the shop still sells them Tree Farm
 * ornaments and boxes. Nothing for a buyer who can, or while the answer loads.
 */
export function TreeFarmHangNotice() {
  const signedIn = !!useCurrentUser();
  const { data } = trpc.treeFarm.getCanHang.useQuery(undefined, { enabled: signedIn });
  if (data?.canHang !== false) return null;
  return (
    <Alert color="yellow" icon={<IconAlertTriangle />} data-testid="tree-farm-hang-notice">
      Your account can&apos;t hang ornaments in the Tree Farm. You can still buy them, but you
      won&apos;t be able to hang them on a tree.
    </Alert>
  );
}
