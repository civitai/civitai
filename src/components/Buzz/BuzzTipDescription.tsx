import { Anchor } from '@mantine/core';
import { UserLink } from '~/components/User/UserLink';
import type { BuzzTipAttribution } from '~/server/services/buzz-tip-attribution';

export function BuzzTipDescription({ direction, username }: BuzzTipAttribution) {
  const label = direction === 'sent' ? 'Tip sent' : 'Tip received';
  if (!username) return <>{label}</>;

  return (
    <>
      {label} {direction === 'sent' ? 'to' : 'from'}{' '}
      <UserLink username={username}>
        <Anchor size="inherit" fw={500} style={{ overflowWrap: 'anywhere' }}>
          @{username}
        </Anchor>
      </UserLink>
    </>
  );
}
