import type { ButtonProps, PopoverProps } from '@mantine/core';
import { toPriceBound } from '~/shared/search/model-price-range-filter';
import {
  Chip,
  Divider,
  Drawer,
  Group,
  Indicator,
  NumberInput,
  ScrollArea,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconFilter } from '@tabler/icons-react';
import type { CSSProperties } from 'react';
import { useCallback, useMemo } from 'react';
import { FilterButton } from '~/components/Buttons/FilterButton';
import { PeriodFilter } from '~/components/Filters';
import { FilterChip } from '~/components/Filters/FilterChip';
import { fitDropdownStyle, fitPopoverMiddlewares } from '~/components/Filters/fitPopover';
import { StagedFiltersFooter } from '~/components/Filters/StagedFiltersFooter';
import { useStagedFilters } from '~/components/Filters/useStagedFilters';
import { IsClient } from '~/components/IsClient/IsClient';
import { ModelTagFilter } from '~/components/Model/Infinite/ModelTagFilter';
import { modelFeedTagNames } from '~/shared/utils/model-feed-tags';
import { useModelQueryParams } from '~/components/Model/model.utils';
import {
  COMMERCIAL_USE_FILTERS,
  commercialUseFilterOf,
  commercialUsesOf,
} from '~/components/Model/Infinite/model-license-filter';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useIsMobile } from '~/hooks/useIsMobile';
import { BaseModelFilterSelect } from '~/components/SfwOnlyBadge/BaseModelFilterSelect';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { ModelFilterSchema } from '~/providers/FiltersProvider';
import { useFiltersContext } from '~/providers/FiltersProvider';
import { constants } from '~/server/common/constants';
import {
  Availability,
  CheckpointType,
  MetricTimeframe,
  ModelStatus,
  ModelType,
} from '~/shared/utils/prisma/enums';
import { adjustPublishedRange } from '~/shared/utils/published-range';
import { getDisplayName, splitUppercase } from '~/utils/string-helpers';

const availableStatus = Object.values(ModelStatus).filter((status) =>
  ['Draft', 'Deleted', 'Unpublished'].includes(status)
);

const availableFileFormats = constants.modelFileFormats.filter((format) => format !== 'Other');

const ckptTypeOptions = [{ label: 'All', value: 'all' }].concat(
  Object.values(CheckpointType).map((type) => ({
    label: splitUppercase(type),
    value: type,
  }))
);

export function ModelFiltersDropdown(props: Props) {
  const { filters, setFilters } = useFiltersContext((state) => ({
    filters: state.models,
    setFilters: state.setModelFilters,
  }));

  return <DumbModelFiltersDropdown {...props} filters={filters} setFilters={setFilters} />;
}

export function DumbModelFiltersDropdown({
  filters,
  setFilters,
  filterMode = 'local',
  position = 'bottom-end',
  isFeed,
  maxPopoverHeight,
  hideEarlyAccess = false,
  showPublishedRange = false,
  showTagFilter = false,
  ...buttonProps
}: Props & {
  filters: Partial<ModelFilterSchema>;
  setFilters: (filters: ModelFilterState) => void;
}) {
  const currentUser = useCurrentUser();
  const isModerator = currentUser?.isModerator;
  const flags = useFeatureFlags();
  const mobile = useIsMobile();
  const {
    set: setQueryFilters,
    period = MetricTimeframe.AllTime,
    hidden = undefined,
    ...query
  } = useModelQueryParams();

  const localMode = filterMode === 'local';
  const committedFilters = useMemo<ModelFilterState>(
    () =>
      localMode
        ? showTagFilter
          ? { ...filters, tag: query.tag }
          : filters
        : { ...query, period, hidden },
    [localMode, showTagFilter, filters, query, period, hidden]
  );

  const handleApply = useCallback(
    (next: ModelFilterState) => {
      if (localMode) setFilters(next);
      else setQueryFilters(next);
    },
    [localMode, setFilters, setQueryFilters]
  );

  const handleClear = useCallback(() => {
    const reset = {
      types: undefined,
      baseModels: undefined,
      status: undefined,
      checkpointType: undefined,
      earlyAccess: undefined,
      paidAccess: undefined,
      hidePaid: undefined,
      onSale: undefined,
      priceMin: undefined,
      priceMax: undefined,
      allowCommercialUse: undefined,
      allowDerivatives: undefined,
      allowNoCredit: undefined,
      supportsGeneration: false,
      downloadable: false,
      downloadDisabled: undefined,
      hidden: undefined,
      fileFormats: undefined,
      fromPlatform: false,
      isFeatured: false,
      period: MetricTimeframe.AllTime,
      publishedFrom: undefined,
      publishedTo: undefined,
      availability: undefined,
      ...(showTagFilter && { tag: undefined }),
    };

    if (!localMode)
      setQueryFilters({
        types: undefined,
        baseModels: undefined,
        status: undefined,
        checkpointType: undefined,
        earlyAccess: undefined,
        paidAccess: undefined,
        hidePaid: undefined,
        onSale: undefined,
        priceMin: undefined,
        priceMax: undefined,
        allowCommercialUse: undefined,
        allowDerivatives: undefined,
        allowNoCredit: undefined,
        supportsGeneration: undefined,
        downloadable: undefined,
        hidden: undefined,
        fileFormats: undefined,
        fromPlatform: undefined,
        isFeatured: undefined,
        period: MetricTimeframe.AllTime,
        publishedFrom: undefined,
        publishedTo: undefined,
      });
    setFilters(reset);
  }, [localMode, showTagFilter, setFilters, setQueryFilters]);

  const {
    opened,
    toggle,
    close,
    mergedFilters,
    isDirty,
    patchPending,
    apply,
    reset,
    clearAndClose,
  } = useStagedFilters({
    committed: committedFilters,
    onApply: handleApply,
    onClear: handleClear,
  });

  const patchPublished = (value: string, edited: 'from' | 'to') => {
    const range = adjustPublishedRange(
      {
        from: mergedFilters.publishedFrom,
        to: mergedFilters.publishedTo,
        [edited]: value || undefined,
      },
      edited
    );
    patchPending({ publishedFrom: range.from, publishedTo: range.to });
  };

  // A price range and Hide Paid select different sets, so setting one clears the other.
  const patchPrice = (next: { priceMin?: string | number; priceMax?: string | number }) => {
    patchPending({
      ...('priceMin' in next && { priceMin: toPriceBound(next.priceMin ?? '') }),
      ...('priceMax' in next && { priceMax: toPriceBound(next.priceMax ?? '') }),
      hidePaid: undefined,
    });
  };

  const showCheckpointType =
    !mergedFilters.types?.length || mergedFilters.types.includes('Checkpoint');

  const filterLength =
    (mergedFilters.types?.length ?? 0) +
    (mergedFilters.baseModels?.length ?? 0) +
    (showTagFilter ? modelFeedTagNames({ tag: mergedFilters.tag }).length : 0) +
    (mergedFilters.status?.length ?? 0) +
    (showCheckpointType && mergedFilters.checkpointType ? 1 : 0) +
    (!hideEarlyAccess && mergedFilters.earlyAccess ? 1 : 0) +
    (!hideEarlyAccess && mergedFilters.paidAccess ? 1 : 0) +
    (!hideEarlyAccess && mergedFilters.hidePaid ? 1 : 0) +
    (!hideEarlyAccess && mergedFilters.onSale ? 1 : 0) +
    (!hideEarlyAccess && (mergedFilters.priceMin || mergedFilters.priceMax != null) ? 1 : 0) +
    (mergedFilters.allowCommercialUse?.length ? 1 : 0) +
    (mergedFilters.allowDerivatives ? 1 : 0) +
    (mergedFilters.allowNoCredit ? 1 : 0) +
    (mergedFilters.supportsGeneration ? 1 : 0) +
    (mergedFilters.downloadable ? 1 : 0) +
    (mergedFilters.fromPlatform ? 1 : 0) +
    (mergedFilters.isFeatured ? 1 : 0) +
    (mergedFilters.hidden ? 1 : 0) +
    (mergedFilters.fileFormats?.length ?? 0) +
    (!!mergedFilters.availability ? 1 : 0) +
    (mergedFilters.period && mergedFilters.period !== MetricTimeframe.AllTime ? 1 : 0) +
    (showPublishedRange && (mergedFilters.publishedFrom || mergedFilters.publishedTo) ? 1 : 0) +
    (mergedFilters.poiOnly ? 1 : 0) +
    (mergedFilters.minorOnly ? 1 : 0) +
    (localMode && isModerator && mergedFilters.downloadDisabled ? 1 : 0) +
    (isModerator && mergedFilters.disablePoi ? 1 : 0) +
    (isModerator && mergedFilters.disableMinor ? 1 : 0);

  const filterButton = (
    <FilterButton icon={IconFilter} onClick={toggle} active={opened}>
      Filters
    </FilterButton>
  );

  // Active-filter count badge. Keep the Indicator as a purely visual wrapper:
  // in the desktop path Popover.Target must clone the inner <button> (which
  // forwards the aria-haspopup/expanded/controls it injects), NOT the
  // Indicator's role-less <div> — putting aria-expanded on a <div> trips the
  // aria-allowed-attr a11y rule.
  const indicatorProps = {
    offset: 4,
    label: filterLength ? filterLength : undefined,
    size: 14,
    zIndex: 10,
    disabled: !filterLength,
    inline: true,
  };

  const target = <Indicator {...indicatorProps}>{filterButton}</Indicator>;

  const dropdownBody = (
    <Stack gap={8} p="md">
      <Stack gap={0}>
        <Divider label="Time period" className="text-sm font-bold" mb={4} />
        <PeriodFilter
          type="models"
          variant="chips"
          value={mergedFilters.period ?? MetricTimeframe.AllTime}
          onChange={(period) => patchPending({ period })}
        />
      </Stack>
      {showPublishedRange && (
        <Stack gap={0}>
          <Divider label="Published (up to 31 days)" className="text-sm font-bold" mb={4} />
          <Group gap={8} grow>
            <TextInput
              type="date"
              aria-label="Published from"
              value={mergedFilters.publishedFrom ?? ''}
              onChange={(e) => patchPublished(e.currentTarget.value, 'from')}
            />
            <TextInput
              type="date"
              aria-label="Published to"
              value={mergedFilters.publishedTo ?? ''}
              onChange={(e) => patchPublished(e.currentTarget.value, 'to')}
            />
          </Group>
        </Stack>
      )}
      <Stack gap={0}>
        {currentUser?.isModerator && (
          <>
            <Divider label="Model Availability" className="text-sm font-bold" mb={4} />

            <Chip.Group
              value={mergedFilters.availability}
              onChange={(availability) =>
                patchPending({
                  availability: availability as Availability,
                })
              }
            >
              <Group gap={8} mb={4}>
                {/* EarlyAccess is never a model-level availability (gating is in PaidAccess); use the toggle above. */}
                {Object.values(Availability)
                  .filter((availability) => availability !== Availability.EarlyAccess)
                  .map((availability) => (
                    <FilterChip key={availability} value={availability}>
                      <span>{availability}</span>
                    </FilterChip>
                  ))}
              </Group>
            </Chip.Group>
          </>
        )}
        <Divider label="Model status" className="text-sm font-bold" mb={4} />
        {currentUser?.isModerator && (
          <Chip.Group
            value={mergedFilters.status ?? []}
            onChange={(status) => patchPending({ status: status as ModelStatus[] })}
            multiple
          >
            <Group gap={8} mb={4}>
              {availableStatus.map((status) => (
                <FilterChip key={status} value={status}>
                  <span>{status}</span>
                </FilterChip>
              ))}
            </Group>
          </Chip.Group>
        )}

        <Group gap={8} mb={4}>
          {/* Hide Paid and the three show-only toggles are mutually exclusive: together they select
              the empty set, so each clears the others rather than returning nothing.
              The shop pins Early Access on, so neither toggle can do anything
              useful there. (Gate kinds are disjoint per VERSION, not per model —
              a model with one permanent and one timed version matches both.) */}
          {!hideEarlyAccess && (
            <>
              <FilterChip
                checked={!!mergedFilters.earlyAccess}
                onChange={(checked) => patchPending({ earlyAccess: checked, hidePaid: undefined })}
              >
                <span>Early Access</span>
              </FilterChip>
              <FilterChip
                checked={!!mergedFilters.paidAccess}
                onChange={(checked) => patchPending({ paidAccess: checked, hidePaid: undefined })}
              >
                <span>Paid Access</span>
              </FilterChip>
              <FilterChip
                checked={!!mergedFilters.onSale}
                onChange={(checked) => patchPending({ onSale: checked, hidePaid: undefined })}
              >
                <span>On Sale</span>
              </FilterChip>
              <FilterChip
                checked={!!mergedFilters.hidePaid}
                onChange={(checked) =>
                  patchPending({
                    hidePaid: checked,
                    earlyAccess: undefined,
                    paidAccess: undefined,
                    onSale: undefined,
                    priceMin: undefined,
                    priceMax: undefined,
                  })
                }
              >
                <span>Hide Paid</span>
              </FilterChip>
              {/* A minimum price of 1 is the paid-only set; the chip is a shortcut to it. */}
              <FilterChip
                checked={mergedFilters.priceMin === 1}
                onChange={(checked) =>
                  patchPending({ priceMin: checked ? 1 : undefined, hidePaid: undefined })
                }
              >
                <span>Hide Free</span>
              </FilterChip>
            </>
          )}
          {flags.imageGeneration && (
            <FilterChip
              checked={mergedFilters.supportsGeneration}
              onChange={(checked) => patchPending({ supportsGeneration: checked })}
            >
              <span>On-site Generation</span>
            </FilterChip>
          )}
          <FilterChip
            checked={mergedFilters.downloadable}
            onChange={(checked) => patchPending({ downloadable: checked })}
          >
            <span>Download Available</span>
          </FilterChip>
          <FilterChip
            checked={mergedFilters.fromPlatform}
            onChange={(checked) => patchPending({ fromPlatform: checked })}
          >
            <span>Made On-site</span>
          </FilterChip>
          <FilterChip
            checked={mergedFilters.isFeatured}
            onChange={(checked) => patchPending({ isFeatured: checked })}
          >
            <span>Featured</span>
          </FilterChip>
        </Group>
      </Stack>
      <Stack gap={0}>
        <Divider label="Model types" className="text-sm font-bold" mb={4} />
        <Chip.Group
          value={mergedFilters.types ?? []}
          onChange={(types) => patchPending({ types: types as ModelType[] })}
          multiple
        >
          <Group gap={8} mb={4}>
            {Object.values(ModelType).map((type, index) => (
              <FilterChip key={index} value={type}>
                <span>{getDisplayName(type)}</span>
              </FilterChip>
            ))}
          </Group>
        </Chip.Group>
      </Stack>
      {showCheckpointType ? (
        <>
          <Stack gap={0}>
            <Divider label="Checkpoint type" className="text-sm font-bold" mb={4} />
            <Chip.Group
              value={mergedFilters.checkpointType ?? 'all'}
              onChange={(value) =>
                patchPending({
                  checkpointType: value !== 'all' ? (value as CheckpointType) : undefined,
                })
              }
            >
              <Group gap={8} mb={4}>
                {ckptTypeOptions.map((option, index) => (
                  <FilterChip key={index} value={option.value}>
                    <span>{option.label}</span>
                  </FilterChip>
                ))}
              </Group>
            </Chip.Group>
          </Stack>
          <Stack gap={0}>
            <Divider label="File format" className="text-sm font-bold" mb={4} />
            <Chip.Group
              value={mergedFilters.fileFormats ?? []}
              onChange={(fileFormats) =>
                patchPending({ fileFormats: fileFormats as typeof availableFileFormats })
              }
              multiple
            >
              <Group gap={8} mb={4}>
                {availableFileFormats.map((format, index) => (
                  <FilterChip key={index} value={format}>
                    <span>{format}</span>
                  </FilterChip>
                ))}
              </Group>
            </Chip.Group>
          </Stack>
        </>
      ) : null}
      {!hideEarlyAccess && (
        <Stack gap={0}>
          <Divider label="Price (Buzz)" className="text-sm font-bold" mb={4} />
          <Group gap={8} wrap="nowrap">
            <NumberInput
              aria-label="Minimum price"
              placeholder="Min"
              min={0}
              allowDecimal={false}
              allowNegative={false}
              value={mergedFilters.priceMin ?? ''}
              onChange={(value) => patchPrice({ priceMin: value })}
            />
            <NumberInput
              aria-label="Maximum price"
              placeholder="Max"
              min={0}
              allowDecimal={false}
              allowNegative={false}
              value={mergedFilters.priceMax ?? ''}
              onChange={(value) => patchPrice({ priceMax: value })}
            />
          </Group>
          <Text size="xs" c="dimmed" mt={4}>
            List price of any paid version; sales are not applied. A minimum of 1 shows paid models
            only.
          </Text>
        </Stack>
      )}
      <Stack gap={0}>
        <Divider label="License" className="text-sm font-bold" mb={4} />
        <Chip.Group
          value={commercialUseFilterOf(mergedFilters.allowCommercialUse) ?? 'any'}
          onChange={(value) =>
            patchPending({ allowCommercialUse: commercialUsesOf(value as string) })
          }
        >
          <Group gap={8} mb={4}>
            <FilterChip value="any">
              <span>Any use</span>
            </FilterChip>
            {COMMERCIAL_USE_FILTERS.map((option) => (
              <FilterChip key={option.value} value={option.value}>
                <span>{option.label}</span>
              </FilterChip>
            ))}
          </Group>
        </Chip.Group>
        <Group gap={8} mb={4}>
          <FilterChip
            checked={!!mergedFilters.allowDerivatives}
            onChange={(checked) => patchPending({ allowDerivatives: checked || undefined })}
          >
            <span>Merges allowed</span>
          </FilterChip>
          <FilterChip
            checked={!!mergedFilters.allowNoCredit}
            onChange={(checked) => patchPending({ allowNoCredit: checked || undefined })}
          >
            <span>No credit required</span>
          </FilterChip>
        </Group>
      </Stack>
      {showTagFilter && (
        <Stack gap={0}>
          <Divider label="Tags" className="text-sm font-bold" mb={4} />
          <ModelTagFilter value={mergedFilters.tag} onChange={(tag) => patchPending({ tag })} />
        </Stack>
      )}
      <Stack gap={0}>
        <Divider label="Base model" className="text-sm font-bold" mb={4} />
        <BaseModelFilterSelect
          value={(mergedFilters.baseModels as string[]) ?? []}
          onChange={(baseModels) => patchPending({ baseModels })}
        />
      </Stack>

      <Stack gap={0}>
        <Divider label="Modifiers" className="text-sm font-bold" mb={4} />
        <Group gap={8}>
          {currentUser && isFeed && (
            <>
              <FilterChip
                checked={mergedFilters.hidden}
                onChange={(checked) => patchPending({ hidden: checked })}
              >
                <span>Hidden</span>
              </FilterChip>
            </>
          )}

          {currentUser && currentUser?.isModerator && (
            <>
              <FilterChip
                checked={mergedFilters.poiOnly}
                onChange={(checked) => patchPending({ poiOnly: checked })}
              >
                <span>POI</span>
              </FilterChip>
              <FilterChip
                checked={mergedFilters.minorOnly}
                onChange={(checked) => patchPending({ minorOnly: checked })}
              >
                <span>Minor</span>
              </FilterChip>
              <FilterChip
                checked={mergedFilters.poiOnly}
                onChange={(checked) => patchPending({ disablePoi: checked })}
              >
                <span>Disable POI</span>
              </FilterChip>
              <FilterChip
                checked={mergedFilters.minorOnly}
                onChange={(checked) => patchPending({ disableMinor: checked })}
              >
                <span>Disable Minor</span>
              </FilterChip>
              {/* Not in the URL, which is all a query-mode page reads. */}
              {localMode && (
                <FilterChip
                  checked={mergedFilters.downloadDisabled}
                  onChange={(checked) => patchPending({ downloadDisabled: checked })}
                >
                  <span>Download Disabled</span>
                </FilterChip>
              )}
            </>
          )}
        </Group>
      </Stack>
    </Stack>
  );

  const dropdownFooter = (
    <StagedFiltersFooter
      isDirty={isDirty}
      onApply={apply}
      onReset={reset}
      filterLength={filterLength}
      onClear={clearAndClose}
    />
  );

  if (mobile)
    return (
      <IsClient>
        {target}
        <Drawer
          opened={opened}
          onClose={close}
          size="90%"
          position="bottom"
          styles={{
            content: {
              maxHeight: 'calc(100dvh - var(--header-height))',
              display: 'flex',
              flexDirection: 'column',
            },
            body: {
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              flex: 1,
              minHeight: 0,
            },
            header: { padding: '4px 8px' },
            close: { height: 32, width: 32, '& > svg': { width: 24, height: 24 } },
          }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto">{dropdownBody}</div>
          {dropdownFooter}
        </Drawer>
      </IsClient>
    );

  return (
    <IsClient>
      <Popover
        zIndex={200}
        position={position}
        shadow="md"
        opened={opened}
        onClose={close}
        onChange={(next) => {
          if (!next) close();
        }}
        middlewares={fitPopoverMiddlewares}
        withinPortal
        withArrow
      >
        <Indicator {...indicatorProps}>
          <Popover.Target>{filterButton}</Popover.Target>
        </Indicator>
        <Popover.Dropdown maw={576} p={0} w="100%" style={fitDropdownStyle}>
          <ScrollArea.Autosize
            mih={0}
            mah={maxPopoverHeight ?? 'calc(90vh - var(--header-height) - 156px)'}
            type="hover"
          >
            {dropdownBody}
          </ScrollArea.Autosize>
          {dropdownFooter}
        </Popover.Dropdown>
      </Popover>
    </IsClient>
  );
}

type Props = Omit<ButtonProps, 'onClick' | 'children' | 'rightIcon'> & {
  filterMode?: 'local' | 'query';
  position?: PopoverProps['position'];
  isFeed?: boolean;
  maxPopoverHeight?: CSSProperties['maxHeight'];
  // Hide the Early Access toggle when the caller locks it on (e.g. Creator Shop).
  hideEarlyAccess?: boolean;
  // Only the feeds that pass `publishedFrom`/`publishedTo` on to the query offer the range.
  showPublishedRange?: boolean;
  // Only the /models feed offers its `?tag=` as a picker; the setter must write `tag` to the URL.
  showTagFilter?: boolean;
};

/** The dropdown's filters, plus the URL's `tag` (one name or several) where the picker shows. */
type ModelFilterState = Partial<ModelFilterSchema> & { tag?: string | string[] };
