import { deserialize } from '$app/forms';

/** Posts to one of this page's actions and reads its result the way `use:enhance` would. */
async function postAction(action: string, body: FormData) {
  const response = await fetch(`?/${action}`, {
    method: 'POST',
    body,
    headers: { 'x-sveltekit-action': 'true' },
  });
  return deserialize(await response.text());
}

/** Posts to an action: null when it saved, otherwise why `noun` (e.g. "vote limits") was not saved, in the user's words. */
export async function postForResult(
  action: string,
  body: FormData,
  noun: string
): Promise<string | null> {
  try {
    const result = await postAction(action, body);
    if (result.type === 'success') return null;
    if (result.type === 'failure')
      return String(result.data?.error ?? `The ${noun} could not be saved. Try again.`);
    return `The ${noun} could not be saved. Nothing was changed; try again.`;
  } catch {
    return `The ${noun} could not be saved. Check your connection and try again.`;
  }
}
