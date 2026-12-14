import { dbRead } from '~/server/db/client';

/**
 * The files named by linked components, keyed by id. Only the basic metadata a download link needs:
 * a linked file belongs to another model, and its raw metadata carries that owner's training results.
 * A file is read only when it is on the version its link points at.
 */
export async function getLinkedFileData(links: { fileId: number; modelVersionId: number }[]) {
  const byId = new Map<
    number,
    { name: string; sizeKB: number; type: string; metadata: BasicFileMetadata | null }
  >();
  if (links.length === 0) return byId;
  const linked = new Set(links.map((l) => `${l.fileId}:${l.modelVersionId}`));
  const files = await dbRead.modelFile.findMany({
    where: { id: { in: [...new Set(links.map((l) => l.fileId))] }, deletedAt: null },
    select: {
      id: true,
      modelVersionId: true,
      name: true,
      sizeKB: true,
      type: true,
      metadata: true,
    },
  });
  for (const f of files) {
    if (!linked.has(`${f.id}:${f.modelVersionId}`)) continue;
    byId.set(f.id, {
      name: f.name,
      sizeKB: f.sizeKB,
      type: f.type,
      metadata: basicMetadata(f.metadata),
    });
  }
  return byId;
}

// Keeps quantType and isRequired, which reduceToBasicFileMetadata drops: a linked GGUF file needs
// them to be told apart from its siblings.
function basicMetadata(metadata: unknown): BasicFileMetadata | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const { format, size, fp, quantType, isRequired } = metadata as BasicFileMetadata;
  return { format, size, fp, quantType, isRequired };
}
