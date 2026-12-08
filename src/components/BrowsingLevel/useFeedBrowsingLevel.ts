import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useDomainColor } from '~/hooks/useDomainColor';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';

/**
 * The level a media feed asks for. On the green (SFW) domain feeds default to PG only: the forced
 * domain cap (PG | PG-13) is narrowed to PG unless the viewer opts in to PG-13 through the filter.
 */
export const capFeedBrowsingLevel = ({
  browsingLevel,
  domainColor,
  includePG13,
}: {
  browsingLevel: number;
  domainColor: string;
  includePG13: boolean | undefined;
}) =>
  domainColor === 'green' && !includePG13
    ? Flags.intersection(browsingLevel, publicBrowsingLevelsFlag)
    : browsingLevel;

/** The debounced page browsing level with the green-domain feed cap applied. */
export function useFeedBrowsingLevel(includePG13: boolean | undefined) {
  return capFeedBrowsingLevel({
    browsingLevel: useBrowsingLevelDebounced(),
    domainColor: useDomainColor(),
    includePG13,
  });
}
