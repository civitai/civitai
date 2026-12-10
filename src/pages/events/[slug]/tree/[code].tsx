import { TreeFarmGate } from '~/components/Events/TreeFarm/TreeFarmGate';
import { TreeFarmPrivateTreePage } from '~/components/Events/TreeFarm/TreeFarmPrivateTreePage';
import { TREE_FARM_EVENT } from '~/components/Events/TreeFarm/tree-farm.types';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ ctx, features }) =>
    ctx.query.slug === TREE_FARM_EVENT && features?.treeFarm2026Private
      ? { props: { code: String(ctx.query.code) } }
      : { notFound: true },
});

export default function PrivateTreePage({ code }: { code: string }) {
  return (
    <TreeFarmGate>
      <TreeFarmPrivateTreePage code={code} />
    </TreeFarmGate>
  );
}
