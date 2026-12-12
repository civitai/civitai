import type { ModelLicenseTermKey } from '~/shared/constants/model-license-terms.constants';
import { MODEL_LICENSE_TERMS } from '~/shared/constants/model-license-terms.constants';
import type { FilterClause } from '~/shared/utils/meili-filter';
import { and, eq } from '~/shared/utils/meili-filter';

/** Where the models search index stores each term's permission. */
export const licenseFilterField = (field: (typeof MODEL_LICENSE_TERMS)[number]['field']) =>
  `permissions.${field}`;

/**
 * A model matches when it allows EVERY checked term. `permissions` is a single object per model
 * (not an array), so ANDing equalities cannot mix two documents' values the way `versions[]` can.
 */
export function modelLicenseFilterClause(
  checked: ReadonlyArray<ModelLicenseTermKey>
): FilterClause | null {
  return and(
    ...MODEL_LICENSE_TERMS.filter((term) => checked.includes(term.key)).map((term) =>
      eq(licenseFilterField(term.field), term.value)
    )
  );
}
