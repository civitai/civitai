import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  resolver: async ({ ctx }) =>
    ctx.query.slug === TREE_FARM_EVENT
      ? {
          redirect: {
            destination: `/events/${TREE_FARM_EVENT}/celebration-board`,
            permanent: true,
          },
        }
      : { notFound: true },
});

export default function Redirect() {
  return null;
}
