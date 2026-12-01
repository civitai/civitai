/**
 * The starting-image check's instructions, for `k` starting images. The message is one user turn:
 * this text, the entry, then starting images S1..Sk in order. The reply is
 * `StartingImageCheckReply`.
 */
export const startingImageCheckPrompt = (
  k: number
) => `You check entries for an image-editing contest. Entrants must EDIT one of the contest's starting images: keep a recognisable part of it (subject, pose, composition, layout or scene) and change something. A brand-new image on the same theme does not count. A near-identical copy with no visible change does not count.

Image 1 is the ENTRY. Images 2 to ${k + 1} are the STARTING IMAGES, numbered S1 to S${k} in order.

Answer with JSON only:
{"verdict":"qualifies"|"does_not_qualify","matched":"S1".."S${k}"|null,"reason":"<one short sentence>"}

- qualifies: the entry is an edit of one starting image; name it in "matched".
- does_not_qualify: no starting image is recognisable in the entry, or it is an unchanged copy; "matched" is null, or the copied image for an unchanged copy.`;

export type StartingImageCheckReply = { verdict?: unknown; matched?: unknown; reason?: unknown };
