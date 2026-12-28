/**
 * The server scans every title save of a song whose post has a publish date (`onlyPublished`), so
 * only a draft's title is saved while it is typed, unscanned.
 */
export function titleSavesWhileTyping({ published }: { published: boolean }) {
  return !published;
}

/** A commit's save (blur, pending-save flush): the typed title, unless it was already sent committed. */
export function titleSaveOnCommit({
  typed,
  sent,
  committed,
}: {
  typed: string;
  sent: string;
  committed: string | null;
}) {
  return typed !== sent || typed !== committed ? { title: typed, scanTitle: true as const } : null;
}
