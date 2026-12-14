import {
  selectedResourceIds,
  type SelectedResources,
} from '~/components/Generate/paid-access-gate';
import { anyTipEligible } from '~/shared/utils/creator-tip';

/** Whether the creator tip applies to this selection: some selected resource can receive a share. */
export function hasTipEligibleSelection(
  snapshot: SelectedResources,
  resourceData: { id: number; tipsEnabled?: boolean; isOwnedByUser?: boolean }[]
): boolean {
  return anyTipEligible(
    selectedResourceIds(snapshot).map((id) => resourceData.find((d) => d.id === id) ?? {})
  );
}

/** The tip rates a submit sends, and so the rates its whatIf must price. */
export function generationTipRates({
  creatorComp,
  hasCreatorTip,
  creatorTip,
  civitaiTip,
}: {
  creatorComp: boolean;
  hasCreatorTip: boolean;
  creatorTip: number;
  civitaiTip: number;
}) {
  return {
    creatorTip: creatorComp && hasCreatorTip ? creatorTip : 0,
    civitaiTip: creatorComp ? civitaiTip : 0,
  };
}
