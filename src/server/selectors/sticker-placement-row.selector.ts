import type { Prisma } from '@prisma/client';

/** A sticker placement row as the listing reads it, and as a hung ornament is pushed live. */
export const stickerPlacementRowSelect = {
  id: true,
  targetId: true,
  placerId: true,
  ownerId: true,
  status: true,
  amount: true,
  // Beside `amount` rather than derived from it. Zero is what a free row
  // carries, but it is not what makes it free — and the owner controls the
  // copy that depends on the answer, so an inference is a wrong sentence
  // about money rather than a missing one.
  free: true,
  data: true,
  createdAt: true,
} satisfies Prisma.PlacementSelect;

export type StickerPlacementRow = Prisma.PlacementGetPayload<{
  select: typeof stickerPlacementRowSelect;
}>;
