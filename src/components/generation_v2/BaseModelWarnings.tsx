import { useMemo } from 'react';
import { DismissibleAlert } from '~/components/DismissibleAlert/DismissibleAlert';
import { BaseModelWarningPoints } from '~/components/Model/BaseModelWarningAlert/BaseModelWarningAlert';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import {
  surfaceWarnings,
  getBaseModelWarning,
} from '~/shared/constants/base-model-warnings.constants';

export function SelectionBaseModelWarnings({ baseModel }: { baseModel?: string }) {
  const warnings = useMemo(() => {
    if (!baseModel) return [];
    const surface = getSurfaceKeyFor(baseModel);
    const surfaceWarning = surface ? surfaceWarnings[surface] : undefined;
    if (surface && surfaceWarning) return [{ baseModel: surface, warning: surfaceWarning }];
    const warning = getBaseModelWarning(baseModel);
    return warning ? [{ baseModel, warning }] : [];
  }, [baseModel]);

  if (!warnings.length) return null;

  return (
    <>
      {warnings.map(({ baseModel, warning }) => (
        <DismissibleAlert
          key={baseModel}
          id={`base-model-warning-${baseModel}`}
          color="red"
          size="sm"
          title={warning.title}
        >
          <BaseModelWarningPoints points={warning.points} />
        </DismissibleAlert>
      ))}
    </>
  );
}
