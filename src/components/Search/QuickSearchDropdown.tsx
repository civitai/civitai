import type { AutocompleteProps } from '@mantine/core';
import { Group, Select } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { createInstantMeiliSearch } from '~/components/Search/site-search-client';
import {
  createOwnerImageSearch,
  withSemanticImageSearch,
  type OwnerImageUser,
} from '~/components/Search/semanticImageSearchClient';
import { withSemanticArticleSearch } from '~/components/Search/semanticArticleSearchClient';
import { withSemanticComicSearch } from '~/components/Search/semanticComicSearchClient';
import { withUserHydration } from '~/components/Search/userHydration';
import { IconChevronDown } from '@tabler/icons-react';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InstantSearch, useSearchBox } from 'react-instantsearch';
import { ArticlesSearchItem } from '~/components/AutocompleteSearch/renderItems/articles';
import { BountiesSearchItem } from '~/components/AutocompleteSearch/renderItems/bounties';
import { CollectionsSearchItem } from '~/components/AutocompleteSearch/renderItems/collections';
import { ImagesSearchItem } from '~/components/AutocompleteSearch/renderItems/images';
import { ModelSearchItem } from '~/components/AutocompleteSearch/renderItems/models';
import { UserSearchItem } from '~/components/AutocompleteSearch/renderItems/users';
import { ClearableAutoComplete } from '~/components/ClearableAutoComplete/ClearableAutoComplete';
import { useApplyHiddenPreferences } from '~/components/HiddenPreferences/useApplyHiddenPreferences';
import { SearchIndexEntityTypes } from '~/components/Search/parsers/base';
import type { ReverseSearchIndexKey, SearchIndexKey } from '~/components/Search/search.types';
import { reverseSearchIndexMap, searchIndexMap } from '~/components/Search/search.types';

import type { SearchIndexDataMap } from '~/components/Search/search.utils2';
import { useHitsTransformed, useInfiniteHitsTransformed } from '~/components/Search/search.utils2';
import { IndexToLabel } from '~/components/Search/useSearchState';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { IMAGES_SEARCH_INDEX, TOOLS_SEARCH_INDEX } from '~/server/common/constants';
import type { ShowcaseItemSchema } from '~/server/schema/user-profile.schema';
import { paired } from '~/utils/type-guards';
import { searchClient } from '~/components/Search/search.client';
import { createResilientSearchClient } from '~/components/Search/resilientSearchClient';
import {
  shouldRefineSearchQuery,
  useCarriedSearchText,
} from '~/components/Search/useCarriedSearchText';
import { BrowsingLevelFilter } from './CustomSearchComponents';
import { withSearchBrowsingScope } from '~/components/Search/SearchBrowsingScope';
import { buildMinorExclusionFilter } from '~/components/Search/search-filters';
import { useBrowsingLevelContext } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import { isDefined } from '~/utils/type-guards';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { ToolSearchItem } from '~/components/AutocompleteSearch/renderItems/tools';
import { ComicsSearchItem } from '~/components/AutocompleteSearch/renderItems/comics';
import { SongsSearchItem } from '~/components/AutocompleteSearch/renderItems/songs';
import { Model3DSearchItem } from '~/components/AutocompleteSearch/renderItems/model3d';
import { resolveSearchTarget } from '~/components/Search/search-target';
import classes from './QuickSearchDropdown.module.scss';
import { truncate } from 'lodash-es';
import { useShowsSfwFace } from '~/hooks/useShowsSfwFace';
import { searchHitName } from '~/shared/utils/model-sfw-face';

// Wrapped so a Meili outage degrades this dropdown to an empty result set
// instead of an uncaught `MeiliSearchCommunicationError`. Fails quietly (no
// banner) — the header quick-search just shows nothing during a blip.
const meilisearch = withUserHydration(
  createResilientSearchClient(createInstantMeiliSearch({ primaryKey: 'id' }))
);
// The semantic search is flag-protected on the server: without `imageSearch` it rejects (except an
// owner's search of their own images), and the resilient wrapper turns that into an empty dropdown.
const semanticMeilisearch = withUserHydration(
  createResilientSearchClient(
    withSemanticComicSearch(
      withSemanticArticleSearch(
        withSemanticImageSearch(createInstantMeiliSearch({ primaryKey: 'id' }))
      )
    )
  )
);

// An owner-scoped Images search (the showcase picker), with or without `imageSearch`.
const createOwnerImagesClient = (getUser: () => OwnerImageUser | undefined) =>
  withUserHydration(
    createResilientSearchClient(
      withSemanticImageSearch(
        createInstantMeiliSearch({ primaryKey: 'id' }),
        createOwnerImageSearch({ getUser })
      )
    )
  );

// Caps the option list's scroll area at the room left in the window, so its last row stays
// reachable. Mantine's `size: true` would cap the outer dropdown instead and clip the scroll area.
// Cleared on close: Combobox keeps the closed dropdown mounted (display: none) and reuses it, and
// `flip` measures it at its current height, so a stale small value would keep it cramped.
const MAX_DROPDOWN_HEIGHT = 300;
const AVAILABLE_HEIGHT_VAR = '--quick-search-available-height';
const viewportMiddlewares = (floatingRef: React.MutableRefObject<HTMLElement | null>) => ({
  flip: true,
  shift: true,
  size: {
    padding: 8,
    apply({
      availableHeight,
      elements,
    }: {
      availableHeight: number;
      elements: { floating: HTMLElement };
    }) {
      floatingRef.current = elements.floating;
      const style = getComputedStyle(elements.floating);
      const chrome = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'].reduce(
        (sum, key) => sum + (parseFloat(style[key as keyof CSSStyleDeclaration] as string) || 0),
        0
      );
      elements.floating.style.setProperty(
        AVAILABLE_HEIGHT_VAR,
        `${Math.max(availableHeight - chrome, 0)}px`
      );
    },
  },
});

// TODO: These styles were taken from the original SearchBar component. We should probably migrate that searchbar to use this component.
// const useStyles = createStyles((theme) => ({
//   root: {
//     flexGrow: 1,

//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//       flexGrow: 1,
//     },
//   },
//   wrapper: {
//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },
//   input: {
//     borderRadius: 0,

//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },
//   dropdown: {
//     [containerQuery.smallerThan('sm')]: {
//       marginTop: '-7px',
//     },
//   },

//   targetSelectorRoot: {
//     width: '110px',

//     [containerQuery.smallerThan('sm')]: {
//       width: '25%',
//     },
//   },

//   targetSelectorInput: {
//     borderTopRightRadius: 0,
//     borderBottomRightRadius: 0,
//     backgroundColor: theme.colorScheme === 'dark' ? theme.colors.gray[8] : theme.colors.gray[3],
//     paddingRight: '18px',

//     '&:not(:focus)': {
//       borderRightStyle: 'none',
//     },

//     [containerQuery.smallerThan('md')]: {
//       height: '100%',
//     },
//   },

//   targetSelectorRightSection: {
//     pointerEvents: 'none',
//   },

//   searchButton: {
//     borderTopLeftRadius: 0,
//     borderBottomLeftRadius: 0,
//     backgroundColor: theme.colorScheme === 'dark' ? theme.colors.gray[8] : theme.colors.gray[3],
//     color: theme.colorScheme === 'dark' ? theme.white : theme.black,

//     '&:hover': {
//       backgroundColor: theme.colorScheme === 'dark' ? theme.colors.gray[7] : theme.colors.gray[4],
//     },

//     [containerQuery.smallerThan('md')]: {
//       display: 'none',
//     },
//   },
// }));

export type QuickSearchDropdownProps = Omit<AutocompleteProps, 'data'> & {
  supportedIndexes?: SearchIndexKey[];
  onItemSelected: (
    item: ShowcaseItemSchema,
    data:
      | SearchIndexDataMap['models'][number]
      | SearchIndexDataMap['images'][number]
      | SearchIndexDataMap['articles'][number]
      | SearchIndexDataMap['users'][number]
      | SearchIndexDataMap['collections'][number]
      | SearchIndexDataMap['bounties'][number]
  ) => void;
  /** One filter for whichever index is active, or one per index (an index with no entry gets none). */
  filters?: string | Partial<Record<SearchIndexKey, string>>;
  dropdownItemLimit?: number;
  clearable?: boolean;
  startingIndex?: SearchIndexKey;
  showIndexSelect?: boolean;
  placeholder?: string;
  disableInitialSearch?: boolean;
  /**
   * Scopes the Images search to this username's images. The semantic image search ignores the
   * `filters` string, so the scope goes as a `user.username` facet, which it applies server-side.
   */
  imageOwner?: string;
  /**
   * The ids currently on offer, whenever that set changes. OPTIONAL and inert by default.
   *
   * Exists so a caller whose selection GRANTS something can screen the candidates against the
   * server before offering them — a search hit is a cached document, so "search returned it"
   * is not a statement about the account's current state. Pass a STABLE callback (`useCallback`);
   * it fires on every hit change.
   */
  onHits?: (ids: number[]) => void;
};

const QuickSearchDropdownInner = ({
  filters,
  dropdownItemLimit = 5,
  startingIndex,
  disableInitialSearch,
  showIndexSelect = true,
  imageOwner,
  ...props
}: QuickSearchDropdownProps) => {
  const features = useFeatureFlags();
  const { settings: addons } = useBrowsingSettingsAddons();
  const currentUser = useCurrentUser();
  const currentUserId = currentUser?.id;
  const currentUsername = currentUser?.username;
  const currentUserImage = currentUser?.image;
  const ownerImagesSearch = useMemo(
    () =>
      createOwnerImagesClient(() =>
        currentUserId
          ? { id: currentUserId, username: currentUsername, image: currentUserImage }
          : undefined
      ),
    [currentUserId, currentUsername, currentUserImage]
  );
  // The target is clamped to `supportedIndexes` — the set the CALLER declared, which is not
  // necessarily the set the selector offers: the offered list below narrows it further by feature
  // flag, and this fallback does not. A bare `models` fallback would leave the component searching
  // an index the caller never supported — a caller that passes `['users']` gets a users picker
  // whose hits are models.
  //
  // Every current caller either passes `startingIndex` or supports `models` first, so the
  // INITIAL value below is unchanged at every call site today. The reachable path is the
  // deselect one: Mantine's single-select is deselectable, so `onChange` can hand the change
  // handler `null`, and a bare `'models'` fallback would then move a `supportedIndexes={['users']}`
  // picker onto the models index.
  //
  // The default goes through `resolveSearchTarget`; it substitutes Models only if
  // `supportedIndexes` includes it, so the clamp above holds.
  const fallbackIndex = resolveSearchTarget(
    startingIndex ?? props.supportedIndexes?.[0] ?? 'models',
    features,
    props.supportedIndexes
  );
  const [targetIndex, setTargetIndex] = useState<SearchIndexKey>(fallbackIndex);
  const handleTargetChange = (value: SearchIndexKey | null) => {
    setTargetIndex(value ?? fallbackIndex);
  };
  // Owned above the keyed search provider below, so it outlives the remount an index switch
  // causes.
  const carriedSearchText = useRef('');

  const indexName = searchIndexMap[targetIndex];
  const indexFilters = [
    typeof filters === 'string' ? filters : filters?.[targetIndex],
    buildMinorExclusionFilter({ targetIndex, addons, currentUser }),
  ].filter(isDefined);
  const ownerScopedImages = !!imageOwner && indexName === IMAGES_SEARCH_INDEX;
  const facetFilters = useMemo(
    () => (ownerScopedImages ? [`user.username:${imageOwner}`] : undefined),
    [ownerScopedImages, imageOwner]
  );

  // The options the selector OFFERS: what the caller declared, narrowed by feature flag. Computed
  // once here because the render below reads it twice — as `data`, and in the `value` expression
  // that blanks the label when the target is not one of these.
  //
  // Not the same set as the one `fallbackIndex` above falls back into: that one stops at
  // `supportedIndexes` and is deliberately NOT narrowed by flag, so a flag-disabled
  // `startingIndex` reaches `targetIndex` and the `value` expression blanks the label rather than
  // the fallback rewriting the target (except `resolveSearchTarget`'s `imageSearch` rewrite).
  const enabledTargets = (props.supportedIndexes ?? [])
    .filter(
      (value) =>
        (features.imageSearch || imageOwner
          ? true
          : searchIndexMap[value] !== IMAGES_SEARCH_INDEX) &&
        (features.toolSearch ? true : searchIndexMap[value] !== TOOLS_SEARCH_INDEX) &&
        (features.articles ? true : value !== 'articles')
    )
    .map((index) => ({ label: IndexToLabel[searchIndexMap[index]], value: index }));

  return (
    <Group className={classes.wrapper} gap={0} wrap="nowrap">
      {!!showIndexSelect && (
        /*
          ABOVE the keyed provider, and that placement is the point. `<InstantSearch>` returns
          `null` whenever its search instance is not STARTED, and outside server rendering it is
          started from a subscription callback that runs after a render has committed — so every
          fresh provider renders once with no subtree at all, and a key change builds a fresh
          provider. Inside it, the control the user just clicked would be destroyed and rebuilt by
          their own click — focus lands on `<body>`. It consumes nothing from the provider's
          context, so nothing is lost by lifting it out.
        */
        <Select
          className="shrink"
          classNames={{
            root: classes.targetSelectorRoot,
            input: classes.targetSelectorInput,
            section: classes.targetSelectorRightSection,
          }}
          maxDropdownHeight={280}
          // CONTROLLED — and the reason this comment used to give is gone, with no replacement
          // established. That reason was that the selector sat inside the keyed provider, so a
          // target switch remounted it and reset its internal state; lifting it above the provider
          // removed the mechanism. `targetIndex` in this component now has exactly one writer,
          // `handleTargetChange`, reached only from this Select's own `onChange` — so there is no
          // second source for a displayed label to drift away from. Do not read the sibling in
          // `AutocompleteSearch` as agreeing: that one has a second writer (a URL-follow effect),
          // and its identical prop is load-bearing for the reason stated there.
          //
          // What does still need a `value` is the expression below, which has no uncontrolled
          // equivalent: `null` rather than the target when the target is not an OFFERED option.
          // Mantine leaves a controlled value it cannot resolve showing the PREVIOUS option's
          // label, which is a lie about what is being searched; blank is honest about "none of
          // these". Reachable, because `fallbackIndex` above is not flag-narrowed.
          value={enabledTargets.some(({ value }) => value === targetIndex) ? targetIndex : null}
          data={enabledTargets}
          rightSection={<IconChevronDown size={16} color="currentColor" />}
          onChange={(value) => handleTargetChange(value as SearchIndexKey)}
          // Mantine's `Select` is deselectable by default: re-clicking the option that is already
          // selected clears it and hands `null` to the change handler, which resolves it to
          // `fallbackIndex`. Where that differs from what the user had selected, a stray click
          // silently changes WHICH INDEX is searched — `ShowcaseItemsInput` and `AssociateModels`
          // both offer two indexes and pass no `startingIndex`, so `fallbackIndex` is their FIRST
          // supported one and re-clicking the second reverts the search to the first.
          //
          // The case that originally motivated this prop no longer needs it, and that is worth
          // saying rather than leaving the stronger claim standing: at
          // `CosmeticShopItemUpsertForm` — `supportedIndexes={['users']}`, writing picked ids into
          // `meta.paidToUserIds` — the old handler fell back to a hardcoded `models`, so a deselect
          // there put model ids into a user-payout list. `fallbackIndex` resolves to `users` at
          // that caller, which closes it independently of this prop.
          allowDeselect={false}
        />
      )}
      <InstantSearch
        // Needs re-render, the same way `SearchLayout` does it. Otherwise the search fires with the
        // previous index's parameters: react-instantsearch sets the new index and searches in its
        // render body, before the children that own `filters` have re-rendered.
        key={indexName}
        searchClient={
          disableInitialSearch
            ? searchClient
            : ownerScopedImages
            ? ownerImagesSearch
            : // With an owner scope, the other tabs stay on Meili: the semantic searches ignore `filters`.
            features.imageSearch && !imageOwner
            ? semanticMeilisearch
            : meilisearch
        }
        indexName={indexName}
        future={{ preserveSharedStateOnUnmount: true }}
      >
        <BrowsingLevelFilter
          indexKey={targetIndex}
          filters={indexFilters}
          facetFilters={facetFilters}
          hitsPerPage={dropdownItemLimit}
        />

        <QuickSearchDropdownContent
          {...props}
          indexName={targetIndex}
          ownerPicker={ownerScopedImages}
          dropdownItemLimit={dropdownItemLimit}
          carriedSearchText={carriedSearchText}
        />
      </InstantSearch>
    </Group>
  );
};

export const QuickSearchDropdown = withSearchBrowsingScope(QuickSearchDropdownInner);

type QuickSearchDropdownContentProps<TIndex extends SearchIndexKey> = QuickSearchDropdownProps & {
  indexName: TIndex;
  ownerPicker?: boolean;
  carriedSearchText: React.MutableRefObject<string>;
};

function QuickSearchDropdownContent<TIndex extends SearchIndexKey>(
  props: QuickSearchDropdownContentProps<TIndex>
) {
  return props.ownerPicker ? <OwnerPickerOptions {...props} /> : <FirstPageOptions {...props} />;
}

function FirstPageOptions<TIndex extends SearchIndexKey>(
  props: QuickSearchDropdownContentProps<TIndex>
) {
  const { hits, results } = useHitsTransformed<TIndex>();
  return <QuickSearchDropdownOptions {...props} hits={hits} searchResults={results} />;
}

function OwnerPickerOptions<TIndex extends SearchIndexKey>(
  props: QuickSearchDropdownContentProps<TIndex>
) {
  const { hits, results, showMore, isLastPage } = useInfiniteHitsTransformed<TIndex>();
  return (
    <QuickSearchDropdownOptions
      {...props}
      hits={hits}
      searchResults={results}
      onListEnd={isLastPage ? undefined : showMore}
    />
  );
}

function QuickSearchDropdownOptions<TIndex extends SearchIndexKey>({
  hits,
  searchResults: results,
  onListEnd,
  indexName: indexNameProp,
  onItemSelected,
  filters,
  supportedIndexes,
  dropdownItemLimit = 5,
  placeholder,
  onHits,
  carriedSearchText,
  ownerPicker,
  ...autocompleteProps
}: QuickSearchDropdownContentProps<TIndex> & {
  hits: ReturnType<typeof useHitsTransformed<TIndex>>['hits'];
  searchResults: ReturnType<typeof useHitsTransformed<TIndex>>['results'];
  onListEnd?: () => void;
}) {
  // const currentUser = useCurrentUser();
  const { browsingLevel: viewerLevel } = useBrowsingSettingsAddons();
  const { blurLevels } = useBrowsingLevelContext();
  const { query, refine: setQuery, isSearchStalled } = useSearchBox();
  const [search, setSearch] = useCarriedSearchText(carriedSearchText, query);
  const [debouncedSearch] = useDebouncedValue(search, 300);
  const isSubmittingOptionRef = useRef(false);
  const showSfwFace = useShowsSfwFace();
  // The dropdown portals at Mantine's popover z-index (300), but a registry dialog stacked on
  // another sits at 300 + index and would cover it.
  const dialogZIndex = useDialogContext().zIndex;
  const floatingRef = useRef<HTMLElement | null>(null);
  const middlewares = useMemo(() => viewportMiddlewares(floatingRef), []);

  const indexName = results?.index
    ? reverseSearchIndexMap[results.index as ReverseSearchIndexKey]
    : indexNameProp;
  const { key, value } = useMemo(
    () => paired<SearchIndexDataMap>(indexName, hits as SearchIndexDataMap[TIndex]),
    [indexName, hits]
  );
  const { items: filtered } = useApplyHiddenPreferences({
    type: key,
    data: value,
  });

  const items = useMemo(() => {
    const items = filtered.map((hit) => ({
      // key: String(hit.id),
      hit,
      value: String(hit.id),
      label:
        'prompt' in hit
          ? truncate(hit.prompt, { length: 50 })
          : 'name' in hit
          ? searchHitName(hit, showSfwFace)
          : 'title' in hit
          ? hit.title
          : 'username' in hit
          ? hit.username
          : '',
    }));
    return items;
  }, [filtered, showSfwFace]);

  // Report what is on offer. Keyed on the joined id list rather than on `items`, whose identity
  // changes on every re-render of the memo's inputs — re-firing on an unchanged set would make a
  // caller that turns this into a query re-issue it forever.
  const hitIds = useMemo(
    () => items.map((item) => Number(item.value)).filter((id) => Number.isFinite(id)),
    [items]
  );
  const hitIdsKey = hitIds.join(',');
  useEffect(() => {
    if (!onHits) return;
    onHits(hitIdsKey.length ? hitIdsKey.split(',').map(Number) : []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hitIdsKey, onHits]);

  const getItemFromValue = useCallback(
    (value: string) => {
      const item = items.find((item) => item.value === value);
      if (!item) return null;

      return item;
    },
    [items]
  );

  const renderOption = useCallback<NonNullable<AutocompleteProps['renderOption']>>(
    ({ option }) => {
      const item = getItemFromValue(option.value);
      if (!item) return null;

      const RenderItem = IndexRenderItem[indexName] ?? ModelSearchItem;
      const pickerRow = ownerPicker && indexName === 'images';
      return <RenderItem {...item} {...(pickerRow && { pickerRow, viewerLevel, blurLevels })} />;
    },
    [getItemFromValue, indexName, ownerPicker, viewerLevel, blurLevels]
  );

  useEffect(() => {
    // Only set the query when the debounced search changes
    // and user didn't select from the list
    if (!shouldRefineSearchQuery(debouncedSearch, query)) return;

    setQuery(debouncedSearch);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, query]);

  // Covers both halves of the wait: the 300ms debounce before the query is even sent, and the
  // request itself. `isSearchStalled` alone leaves the first 300ms looking like a dead input.
  const loading = search.length > 0 && (search !== query || isSearchStalled);

  return (
    <ClearableAutoComplete
      key={indexName}
      classNames={classes}
      placeholder={placeholder ?? 'Search Civitai'}
      type="search"
      maxDropdownHeight={`min(${MAX_DROPDOWN_HEIGHT}px, var(${AVAILABLE_HEIGHT_VAR}, ${MAX_DROPDOWN_HEIGHT}px))`}
      // TODO: Mantine7
      // nothingFound={
      //   !hits.length ? (
      //     <Stack gap={0} align="center">
      //       <TimeoutLoader delay={1500} renderTimeout={() => <Text>No results found</Text>} />
      //     </Stack>
      //   ) : undefined
      // }
      limit={
        results && results.nbHits > dropdownItemLimit
          ? dropdownItemLimit + 1 // Allow one more to show more results option
          : dropdownItemLimit
      }
      defaultValue={query}
      value={search}
      data={items}
      onChange={(value) => {
        // Ignore onChange events that happen during option submission
        if (isSubmittingOptionRef.current) {
          isSubmittingOptionRef.current = false;
          return;
        }
        setSearch(value);
      }}
      onClear={() => setSearch('')}
      // onBlur={() => (!isMobile ? onClear?.() : undefined)}
      onOptionSubmit={(value) => {
        const item = getItemFromValue(value);
        if (item) {
          // Set flag before calling onItemSelected to prevent onChange from overwriting
          isSubmittingOptionRef.current = true;

          onItemSelected(
            {
              entityId: item.hit.id,
              entityType: SearchIndexEntityTypes[searchIndexMap[indexName]],
            },
            item.hit as any
          );

          setSearch('');
        }
      }}
      renderOption={renderOption}
      scrollAreaProps={onListEnd ? { onBottomReached: onListEnd } : undefined}
      // prevent default filtering behavior
      filter={({ options }) => options}
      clearable={query.length > 0}
      loading={loading}
      {...autocompleteProps}
      comboboxProps={{
        zIndex: dialogZIndex ? dialogZIndex + 1 : undefined,
        middlewares,
        ...autocompleteProps.comboboxProps,
      }}
      onDropdownClose={() => {
        floatingRef.current?.style.removeProperty(AVAILABLE_HEIGHT_VAR);
        autocompleteProps.onDropdownClose?.();
      }}
    />
  );
}

const IndexRenderItem: Record<SearchIndexKey, React.ComponentType<any>> = {
  models: ModelSearchItem,
  articles: ArticlesSearchItem,
  users: UserSearchItem,
  images: ImagesSearchItem,
  collections: CollectionsSearchItem,
  bounties: BountiesSearchItem,
  tools: ToolSearchItem,
  comics: ComicsSearchItem,
  songs: SongsSearchItem,
  model3d: Model3DSearchItem,
};
