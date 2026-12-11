import type { QuantLocation } from '$lib/host';

/** What a page embedding <civitai-quant-studio> sets as the element's `host` property. */
export interface QuantStudioElementHost {
  /** The Studio server's routes (`/api/source`, `/api/quote`, `/api/quants…`), reached as this user.
   *  On civitai.com the host forwards them to the Studio server with the user's session. */
  studioServer(path: string, init?: RequestInit): Promise<Response>;
  config: {
    /** The main app's origin, for model page links. */
    civitaiUrl: string;
    /** Whether Share shows: the `quantStudioShare` flag for this user. */
    shareEnabled: boolean;
  };
  hrefFor(location: QuantLocation): string;
  navigate(location: QuantLocation): void;
}
