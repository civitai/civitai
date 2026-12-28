import { MultiSelect } from '@mantine/core';
import { getBaseModelSelectData } from '@civitai/shared/basemodel2';
import { renderBaseModelOption } from '~/components/SfwOnlyBadge/SfwOnlyBadge';
import { isMobileDevice } from '~/hooks/useIsMobile';
import { useMemo } from 'react';
import type { MediaType } from '~/shared/utils/prisma/enums';

// The base model filter shared by the Models and Images filter dropdowns.
export function BaseModelFilterSelect({
  value,
  onChange,
  includeHidden,
  mediaType,
}: {
  value: string[];
  onChange: (baseModels: string[]) => void;
  /** Also list the hidden bases, which have images but no models. */
  includeHidden?: boolean;
  /** Only list the bases that make this kind of media. */
  mediaType?: MediaType;
}) {
  const data = useMemo(
    () => getBaseModelSelectData(mediaType, { includeHidden }),
    [includeHidden, mediaType]
  );

  return (
    <MultiSelect
      data={data}
      value={value}
      onChange={onChange}
      placeholder="All Base Models"
      searchable={!isMobileDevice()}
      clearable
      renderOption={renderBaseModelOption}
      comboboxProps={{ withinPortal: false }}
    />
  );
}
