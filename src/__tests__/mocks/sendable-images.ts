/**
 * The rows the primary returns for the may-leave-site image read (`loadComparisonImages`), or
 * undefined for any other raw query. Every asked id is sendable except `withheld`.
 */
export function sendableImageRows(
  query: unknown,
  values: unknown[],
  withheld: ReadonlySet<number> = new Set()
) {
  if (!Array.isArray(query) || !(query as string[]).join('').includes('AS "imageId", i.url'))
    return undefined;
  const ids = (values[0] as { values: number[] }).values;
  return ids
    .filter((id) => !withheld.has(id))
    .map((imageId) => ({ imageId, url: `image-${imageId}`, nsfwLevel: 1 }));
}

/**
 * Answers a mocked `$queryRaw` for the may-leave-site image read, and every other query with
 * `otherwise` (default: no rows). Queued `mockResolvedValueOnce` answers still come first.
 */
export function answerSendableImages(
  queryRaw: { mockImplementation: (fn: (...args: never[]) => unknown) => unknown },
  {
    withheld = [],
    otherwise = async () => [],
  }: {
    withheld?: number[];
    otherwise?: (query: unknown, ...values: unknown[]) => Promise<unknown>;
  } = {}
) {
  const blocked = new Set(withheld);
  queryRaw.mockImplementation(
    (async (query: unknown, ...values: unknown[]) =>
      sendableImageRows(query, values, blocked) ?? otherwise(query, ...values)) as never
  );
}
