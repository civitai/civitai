import { isAppBlockId } from '@civitai/app-assistant';

// App keys live in `@civitai/app-assistant`, which the server runner imports too.
export { appKeyBase, isAppBlockId, newAppKey } from '@civitai/app-assistant';

/** An app slug from the page's address (`?fork=`, `?work=`), when it is one. */
export function appSlugFromQuery(value: unknown): string | null {
  return typeof value === 'string' && isAppBlockId(value) ? value : null;
}
