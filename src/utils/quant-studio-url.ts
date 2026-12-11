import { QUANT_STUDIO_URL } from '~/shared/constants/quant-studio.constants';

/** Quant Studio's origin: the embed page loads the element from it, and the server forwards the
 *  element's calls to it. */
export const quantStudioUrl = (): string =>
  process.env.NODE_ENV === 'development' ? 'http://localhost:5177' : QUANT_STUDIO_URL;
