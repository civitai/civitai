import { data } from '../catalogue/explicit/data';
import { CatalogueReader, type BaseModelRow } from '../catalogue/explicit/model';

export { data };
export const catalogue = new CatalogueReader(data);

/** Replaces `baseModelByName.get`. */
export function getBaseModel(key: string | null | undefined): BaseModelRow | undefined {
  return key ? catalogue.baseModelByKey(key) : undefined;
}
