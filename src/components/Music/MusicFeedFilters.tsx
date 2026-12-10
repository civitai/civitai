import { SortFilter } from '~/components/Filters/SortFilter';
import { MediaFiltersDropdown } from '~/components/Image/Filters/MediaFiltersDropdown';

/** All music's sort and filters, inline beside its title and in the sub-nav once scrolled past. */
export function MusicFeedFilters() {
  return (
    <div className="flex flex-nowrap items-center gap-2">
      <SortFilter type="music" />
      <MediaFiltersDropdown filterType="music" hideMediaTypes isFeed />
    </div>
  );
}
