/**
 * A deeply reactive copy of `value`. A writable `$derived` holds its value as-is, so a draft edited
 * in place (`draft.x = …`) must be seeded through this to stay reactive.
 */
export function editable<T>(value: T): T {
  const state = $state(value);
  return state;
}
