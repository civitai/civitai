import * as z from 'zod';
import { getEdgeUrl } from '~/client-utils/cf-images-utils';
import { canClaimCosmetic, ClaimCosmetic } from '~/components/Claim/ClaimCosmetic';
import {
  GRANNY_GRIPPERS_COSMETIC_ID,
  GrannyGrippersClaim,
} from '~/components/Claim/GrannyGrippersClaim';
import { useQueryCosmetic } from '~/components/Cosmetics/cosmetics.util';
import { Meta } from '~/components/Meta/Meta';
import { NsfwLevel } from '~/server/common/enums';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { getLoginLink } from '~/utils/login-helpers';
import { numericString } from '~/utils/zod-helpers';

const querySchema = z.object({ id: numericString() });

export const getServerSideProps = createServerSideProps({
  useSession: true,
  useSSG: true,
  resolver: async ({ session, ctx, ssg }) => {
    if (!session) {
      return {
        redirect: {
          destination: getLoginLink({ returnUrl: ctx.resolvedUrl, reason: 'perform-action' }),
          permanent: false,
        },
      };
    }

    const queryParse = querySchema.safeParse(ctx.query);
    if (!queryParse.success) return { notFound: true };

    const id = queryParse.data?.id;
    if (id === GRANNY_GRIPPERS_COSMETIC_ID) return { props: { id } };
    if (ssg) await ssg.cosmetic.getById.prefetch({ id });
    return { props: { id } };
  },
});

export default function ClaimCosmeticPage({ id }: { id: number }) {
  if (id === GRANNY_GRIPPERS_COSMETIC_ID) return <GrannyGrippersClaim />;
  return <ClaimCosmeticRoute id={id} />;
}

function ClaimCosmeticRoute({ id }: { id: number }) {
  const { cosmetic } = useQueryCosmetic({ id });
  return (
    <>
      {cosmetic && canClaimCosmetic(cosmetic) && (
        <Meta
          title={`Claim ${cosmetic.name} | Civitai`}
          description={`Claim the ${cosmetic.name}. Awarded for ${cosmetic.description} while you can`}
          imageUrl={getEdgeUrl((cosmetic.data as MixedObject).url, { width: 144, optimized: true })}
          imageNsfwLevel={NsfwLevel.PG}
          deIndex
        />
      )}
      <ClaimCosmetic id={id} />
    </>
  );
}
