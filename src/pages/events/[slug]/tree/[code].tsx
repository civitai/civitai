import { Container, Text } from '@mantine/core';
import { Meta } from '~/components/Meta/Meta';
import { TreeFarmGate } from '~/components/Events/TreeFarm/TreeFarmGate';
import { TreeFarmTreeInvite } from '~/components/Events/TreeFarm/TreeFarmTreeInvite';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { getPrivateTreeInviteCard } from '~/server/events/tree-farm/private-tree.read';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

type Props = { code: string; inviter: string | null; available: boolean };

// Link previews are fetched signed out, where the private flag is off. So the page answers every
// fetch with its preview tags, and only the body waits on the flag; every read and the join check
// the flag themselves.
export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ ctx, features }) => {
    if (ctx.query.slug !== TREE_FARM_EVENT) return { notFound: true };
    const code = String(ctx.query.code);
    // Codes are 16 characters; anything far longer is not one.
    const card = code.length <= 32 ? await getPrivateTreeInviteCard(code) : null;
    const props: Props = {
      code,
      inviter: card?.open ? card.username ?? 'A tree farmer' : null,
      available: !!features?.treeFarm2026Private,
    };
    return { props };
  },
});

export default function PrivateTreeInvitePage({ code, inviter, available }: Props) {
  return (
    <>
      <Meta
        title="A private tree invite | Holiday Tree Farm | Civitai"
        linkPreview={
          inviter
            ? {
                title: `${inviter} invited you to decorate their tree`,
                description:
                  'Join their private tree in the Holiday Tree Farm and hang ornaments together.',
              }
            : undefined
        }
        ogEndpoint={inviter ? `/api/og?type=tree-invite&id=${encodeURIComponent(code)}` : undefined}
        deIndex
      />
      {available ? (
        <TreeFarmGate>
          <TreeFarmTreeInvite code={code} />
        </TreeFarmGate>
      ) : (
        <Container size={480} py="xl">
          <Text ta="center">This page is not available.</Text>
        </Container>
      )}
    </>
  );
}
