import { Alert, Center, Loader, Stack } from '@mantine/core';
import { IconEye } from '@tabler/icons-react';
import { useState } from 'react';
import { useRouter } from 'next/router';
import { NotFound } from '~/components/AppLayout/NotFound';
import { Page } from '~/components/AppLayout/Page';
import {
  useMutateCreatorShop,
  useQueryCreatorShop,
} from '~/components/CreatorShop/creator-shop.util';
import { ShopDraftBanner } from '~/components/CreatorShop/Manage/ShopDraftBanner';
import { storefrontShowsServices } from '~/components/CreatorShop/section-meta';
import { EmptyShopState } from '~/components/CreatorShop/Storefront/EmptyShopState';
import { ShopHeader } from '~/components/CreatorShop/Storefront/ShopHeader';
import { StorefrontSections } from '~/components/CreatorShop/Storefront/StorefrontSections';
import { useQueryShopServices } from '~/components/CreatorShop/Services/creator-service.util';
import {
  isStorefrontEmpty,
  useOwnedCosmeticIds,
} from '~/components/CreatorShop/Storefront/storefront.util';
import { UserProfileLayout } from '~/components/Profile/ProfileLayout2';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { getUserBannedAtByUsername } from '~/server/services/user-banned-at.service';
import { createServerSideProps } from '~/server/utils/server-side-helpers';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';
import { postgresSlugify } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';

export const getServerSideProps = createServerSideProps({
  useSSG: true,
  resolver: async ({ ctx, features, ssg, session }) => {
    const username = ctx.query.username as string;
    if (!features?.creatorShop)
      return { redirect: { destination: `/user/${username}`, permanent: false } };

    const user = await getUserBannedAtByUsername(username);
    if (user?.bannedAt) return { redirect: { destination: `/user/${username}`, permanent: true } };

    await Promise.all([
      ssg?.userProfile.get.prefetch({ username }),
      ssg?.userProfile.overview.prefetch({ username }),
      // The layout's header filters its cover through these, so without them no cover is rendered.
      prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
    ]);
  },
});

function UserShopPage() {
  const router = useRouter();
  const currentUser = useCurrentUser();
  const isModerator = currentUser?.isModerator ?? false;
  const username = (router.query.username as string) ?? '';
  const { data: user } = trpc.userProfile.get.useQuery({ username }, { enabled: !!username });
  // Moderator-only preview: fill every section with site-wide sample data for
  // design work, regardless of whether this creator has set their shop up.
  const [preview, setPreview] = useState(false);
  const { shop, isLoading, isError } = useQueryCreatorShop(user?.id, isModerator && preview);
  const { updateSettings } = useMutateCreatorShop();
  const ownedCosmeticIds = useOwnedCosmeticIds();
  const features = useFeatureFlags();
  const servicesEnabled = !!features.creatorServices && !!user?.id;
  const { offerings: services, isLoading: servicesLoading } = useQueryShopServices(
    user?.id ?? 0,
    servicesEnabled
  );

  const isOwner =
    !!currentUser && postgresSlugify(currentUser.username) === postgresSlugify(username);
  const canManage = isOwner || isModerator;

  if (!username) return <NotFound />;
  // A disabled shop returns NOT_FOUND to visitors — stay quiet about it.
  // Moderators bypass the gate so they can view/manage any creator's shop.
  if (isError && !isModerator) return <NotFound />;

  const baseUrl = `/user/${username}`;
  const displayName = user?.username ?? username;
  const isEmpty =
    !isLoading &&
    isStorefrontEmpty({
      cosmeticCount: shop?.cosmetics.length ?? 0,
      activeServiceCount: services.length,
      servicesEnabled,
    });

  // ServicesSection renders only with an Active offering, and only where the shop shows it.
  const showServicesLink = !isEmpty && storefrontShowsServices(shop, services.length, features);

  // The header/banners and non-Featured sections are constrained to a max width
  // and centered; the outer wrapper stays full-width so the Featured section can
  // bleed its background to the page edges.
  const constrained = 'mx-auto w-full max-w-[1600px]';

  return (
    <div className="mt-4 w-full pb-12">
      <Stack gap="xl">
        <div className={constrained} data-profile-panel>
          <Stack gap="xl">
            <ShopHeader
              displayName={displayName}
              description={shop?.settings.description}
              isOwner={isOwner}
              canManage={canManage}
              baseUrl={baseUrl}
              isModerator={isModerator}
              preview={preview}
              onTogglePreview={() => setPreview((v) => !v)}
              showServicesLink={showServicesLink}
            />

            {isModerator && preview && (
              <Alert color="yellow" variant="light" icon={<IconEye size={16} />}>
                Preview mode — sections are filled with site-wide sample cosmetics and models for
                design work. This is not {displayName}&apos;s real shop; don&apos;t purchase from
                preview, as buys would resolve against these sample items.
              </Alert>
            )}

            {isOwner && shop && shop.settings.enabled !== true && (
              <ShopDraftBanner
                onEnable={() => updateSettings.mutate({ enabled: true })}
                enabling={updateSettings.isPending}
              />
            )}
          </Stack>
        </div>

        {isLoading || servicesLoading ? (
          <div className={constrained} data-profile-panel>
            <Center py="xl">
              <Loader />
            </Center>
          </div>
        ) : !shop || isEmpty ? (
          <div className={constrained} data-profile-panel>
            <EmptyShopState isOwner={isOwner} displayName={displayName} baseUrl={baseUrl} />
          </div>
        ) : (
          <StorefrontSections
            shop={shop}
            ownedCosmeticIds={ownedCosmeticIds}
            username={username}
            ownerUserId={user?.id ?? 0}
            preview={isModerator && preview}
          />
        )}
      </Stack>
    </div>
  );
}

export default Page(UserShopPage, { getLayout: UserProfileLayout });
