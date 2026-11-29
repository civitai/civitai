/** Whether a mocked `$queryRaw` call is the may-leave-site id read (`getImageIdsThatMayLeaveSite`). */
export function isSendableImageRead(query: unknown) {
  const strings = (query as { strings?: string[] } | undefined)?.strings;
  return !Array.isArray(query) && !!strings?.join('').includes('SELECT i.id FROM "Image" i');
}

/**
 * The rows the primary returns for the may-leave-site id read, or undefined for any other raw
 * query. Every asked id is sendable except `withheld`.
 */
export function sendableImageRows(query: unknown, withheld: ReadonlySet<number> = new Set()) {
  if (!isSendableImageRead(query)) return undefined;
  const ids = (query as { values: [number[]] }).values[0];
  return ids.filter((id) => !withheld.has(id)).map((id) => ({ id }));
}

/**
 * Answers a mocked `$queryRaw` for the may-leave-site id read, and every other query with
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
      sendableImageRows(query, blocked) ?? otherwise(query, ...values)) as never
  );
}
