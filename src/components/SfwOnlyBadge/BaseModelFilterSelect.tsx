import { MultiSelect } from '@mantine/core';
import { renderBaseModelOption } from '~/components/SfwOnlyBadge/SfwOnlyBadge';
import { isMobileDevice } from '~/hooks/useIsMobile';
import { useMemo } from 'react';
import type { BaseModel } from '~/shared/constants/basemodel.constants';
import {
  baseModelByName,
  baseModelSelectData,
  imageBaseModelSelectData,
} from '~/shared/constants/basemodel.constants';
import type { MediaType } from '~/shared/utils/prisma/enums';

const makesMedia = (name: string, mediaType: MediaType) => {
  const type = baseModelByName.get(name)?.type;
  return Array.isArray(type) ? type.includes(mediaType) : type === mediaType;
};

// The base model filter shared by the Models and Images filter dropdowns.
export function BaseModelFilterSelect({
  value,
  onChange,
  includeHidden,
  mediaType,
}: {
  value: string[];
  onChange: (baseModels: BaseModel[]) => void;
  /** Also list the hidden bases, which have images but no models. */
  includeHidden?: boolean;
  /** Only list the bases that make this kind of media. */
  mediaType?: MediaType;
}) {
  const data = useMemo(() => {
    const all = includeHidden ? imageBaseModelSelectData : baseModelSelectData;
    if (!mediaType) return all;
    return all
      .map(({ group, items }) => ({
        group,
        items: items.filter((item) => makesMedia(item.value, mediaType)),
      }))
      .filter(({ items }) => items.length);
  }, [includeHidden, mediaType]);

  return (
    <MultiSelect
      data={data}
      value={value}
      onChange={(baseModels) => onChange(baseModels as BaseModel[])}
      placeholder="All Base Models"
      searchable={!isMobileDevice()}
      clearable
      renderOption={renderBaseModelOption}
      comboboxProps={{ withinPortal: false }}
    />
  );
}
