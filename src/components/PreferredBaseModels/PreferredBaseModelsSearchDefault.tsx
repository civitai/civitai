import { isEqual } from 'lodash-es';
import { useEffect, useRef } from 'react';
import { useInstantSearch } from 'react-instantsearch';
import {
  PreferredBaseModelsNotice,
  showAllBaseModels,
  usePreferredBaseModels,
} from '~/components/PreferredBaseModels/PreferredBaseModels';

const ATTRIBUTE = 'versions.baseModel';

/**
 * Ticks the preference in the Base model facet rather than adding a filter clause: a clause would
 * narrow the facet to those boxes too, leaving nothing else to pick.
 */
export function PreferredBaseModelsSearchDefault({ indexName }: { indexName: string }) {
  const preferred = usePreferredBaseModels();
  const { uiState, setIndexUiState } = useInstantSearch();
  const refined = uiState[indexName]?.refinementList?.[ATTRIBUTE] ?? [];
  const seeded = useRef(false);

  useEffect(() => {
    if (seeded.current || !preferred || refined.length) return;
    seeded.current = true;
    setIndexUiState((state) => ({
      ...state,
      refinementList: { ...state.refinementList, [ATTRIBUTE]: preferred.baseModels },
    }));
  }, [preferred, refined.length, setIndexUiState]);

  // Known by its value, not by this mount having seeded it: the seed travels into the URL and the
  // search store, so a reload or a tab switch comes back with it already ticked.
  if (!preferred || !isEqual([...refined].sort(), [...preferred.baseModels].sort())) return null;
  return (
    <PreferredBaseModelsNotice
      labels={preferred.labels}
      noun="models"
      onShowAll={() => {
        showAllBaseModels();
        setIndexUiState((state) => ({
          ...state,
          refinementList: { ...state.refinementList, [ATTRIBUTE]: [] },
        }));
      }}
    />
  );
}
