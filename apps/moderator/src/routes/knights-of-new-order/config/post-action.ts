import { deserialize } from '$app/forms';

/** Posts to one of this page's actions and reads its result the way `use:enhance` would. */
export async function postAction(action: string, body: FormData) {
  const response = await fetch(`?/${action}`, {
    method: 'POST',
    body,
    headers: { 'x-sveltekit-action': 'true' },
  });
  return deserialize(await response.text());
}
