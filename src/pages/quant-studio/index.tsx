import { Page } from '~/components/AppLayout/Page';
import { QuantStudioEmbed } from '~/components/QuantStudio/QuantStudioEmbed';
import { createServerSideProps } from '~/server/utils/server-side-helpers';

export const getServerSideProps = createServerSideProps({
  useSession: true,
  resolver: async ({ session }) => {
    if (!session) return { redirect: { destination: '/login', permanent: false } };
    return { props: { session } };
  },
});

export default Page(() => <QuantStudioEmbed view="home" />, {
  features: (features) => features.quantStudio,
});
