import { deserialize } from '$app/forms';

/** Posts to a form action (`?/name`, or another page's `/path?/name`) and reads its result the way `use:enhance` would. */
export async function postAction(action: string, body: FormData) {
  const response = await fetch(action, {
    method: 'POST',
    body,
    headers: { 'x-sveltekit-action': 'true' },
  });
  return deserialize(await response.text());
}

/** The message a refused action carries, or `fallback` when it carries none. */
export const actionError = (data: Record<string, unknown> | undefined, fallback: string) =>
  String(data?.error ?? fallback);
