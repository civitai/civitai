import { QUANT_STUDIO_URL } from '~/shared/constants/quant-studio.constants';

/** Quant Studio's origin; localhost:5177 in dev. */
export const quantStudioUrl = (): string =>
  process.env.NODE_ENV === 'development' ? 'http://localhost:5177' : QUANT_STUDIO_URL;
