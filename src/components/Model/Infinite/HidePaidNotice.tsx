import { FeedFilterNotice } from '~/components/Model/Infinite/FeedFilterNotice';
import { useModelQueryParams } from '~/components/Model/model.utils';
import { useFiltersContext } from '~/providers/FiltersProvider';

/** Hide Paid persists per browser, so the feed says when it is on and offers the way out. */
export function HidePaidNotice() {
  const { set: setQueryParams, hidePaid: urlHidePaid } = useModelQueryParams();
  const setModelFilters = useFiltersContext((state) => state.setModelFilters);

  const showAll = () => {
    setModelFilters({ hidePaid: undefined });
    if (urlHidePaid !== undefined) setQueryParams({ hidePaid: undefined });
  };

  return (
    <FeedFilterNotice onShowAll={showAll}>
      Hiding paid models. Models with a free version show that version.
    </FeedFilterNotice>
  );
}
