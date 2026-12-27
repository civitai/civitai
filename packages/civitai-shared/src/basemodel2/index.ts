/**
 * Reads the explicit catalogue (catalogue/explicit/data.ts; shape in model.ts, decisions in
 * docs/basemodel-catalogue-design.md), one file per area, keyed by base model key (the string a
 * version carries in `baseModel`), never by ecosystem key.
 */
export type {
  BaseModelRow,
  GenerationSupportSettings,
  ResolvedGenerationSettings,
  LicenceRow,
  LicenceTextPart,
  OutputType,
  Range,
  Sampling,
  SamplingMode,
  SupportType,
  TrainingSupportSettings,
} from '../catalogue/explicit/model';
export { catalogue, getBaseModel, isKnownBaseModel } from './catalogue';
export { samplingModes } from '../catalogue/explicit/model';
export { BM } from '../catalogue/explicit/data';
export * from './base-models';
export * from './generation';
export * from './training';
export * from './auctions';
export * from './surfaces';
