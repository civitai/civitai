import { MyImagesSection } from '~/components/Profile/Sections/MyImagesSection';
import { MyModelsSection } from '~/components/Profile/Sections/MyModelsSection';
import { PopularArticlesSection } from '~/components/Profile/Sections/PopularArticlesSection';
import { PopularModelsSection } from '~/components/Profile/Sections/PopularModelsSection';
import { RecentReviewsSection } from '~/components/Profile/Sections/RecentReviewsSection';
import { OnSaleSection } from '~/components/Profile/Sections/OnSaleSection';
import { ShopSection } from '~/components/Profile/Sections/ShopSection';
import { ShowcaseSection } from '~/components/Profile/Sections/ShowcaseSection';
import { CreatorJourneySection } from '~/components/Profile/Sections/CreatorJourneySection';
import { RecentSection } from '~/components/Profile/Sections/RecentSection';
import { MusicSection } from '~/components/Profile/Sections/MusicSection';
import { FoldersSection } from '~/components/Profile/Sections/FoldersSection';
import type { ProfileSectionProps } from '~/components/Profile/ProfileSection';
import type { ProfileSectionType } from '~/server/schema/user-profile.schema';

// Apart from profile.utils: the profile settings form imports profile.utils, and the Creator
// Journey section opens that form (docs/dev/import-cycles.md).
export const ProfileSectionComponent: Record<
  ProfileSectionType,
  React.ComponentType<ProfileSectionProps>
> = {
  showcase: ShowcaseSection,
  popularModels: PopularModelsSection,
  popularArticles: PopularArticlesSection,
  modelsOverview: MyModelsSection,
  imagesOverview: MyImagesSection,
  recentReviews: RecentReviewsSection,
  shop: ShopSection,
  onSale: OnSaleSection,
  creatorJourney: CreatorJourneySection,
  recent: RecentSection,
  music: MusicSection,
  folders: FoldersSection,
  // Drawn by ProfileSidebar.
  holiday: () => null,
} as const;
