/**
 * Container headers for the listing cover-video tests. Only the start of a file decides its
 * container (an MP4's `ftyp` box, a WebM's EBML header), and that start is all the server reads
 * to identify one; running time and dimensions come from the video probe, which the tests answer
 * for. Shared so the suites that exercise refusals and the persist→attach seam use the same bytes.
 */

/** An ISO-BMFF file start: a `ftyp` box with major brand `isom` — what every MP4 begins with. */
export function mp4Head() {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'latin1');
  ftyp.write('isom', 8, 'latin1');
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write('isom', 16, 'latin1');
  ftyp.write('avc1', 20, 'latin1');
  return Buffer.concat([ftyp, Buffer.alloc(2000, 7)]);
}

/** An EBML header whose DocType is `webm` — what every WebM begins with. */
export function webmHead() {
  const docType = Buffer.from([0x42, 0x82, 0x84, ...Buffer.from('webm', 'latin1')]);
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f]),
    docType,
    Buffer.alloc(2000, 3),
  ]);
}

/** `head` padded to exactly `size` bytes — a whole object of that size for a store that returns it all. */
export function videoOfSize(head: Buffer, size: number) {
  return Buffer.concat([head, Buffer.alloc(Math.max(0, size - head.length), 1)]);
}

export const MiB = 1024 * 1024;
