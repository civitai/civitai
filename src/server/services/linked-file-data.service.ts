import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import { mayDownloadModelVersion } from '~/server/services/file.service';
import { linkedTargetListableSql } from '~/server/services/linked-component-sql';

type Viewer = { id?: number; isModerator?: boolean | null } | undefined;

/**
 * The linked versions `viewer` may see as components: those a signed-out visitor could download
 * (what listings show), and those this viewer may download.
 */
async function viewableLinkedVersionIds(versionIds: number[], viewer: Viewer) {
  if (versionIds.length === 0) return new Set<number>();
  const listable = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT v.id FROM unnest(${versionIds}::int[]) AS v(id)
    WHERE ${linkedTargetListableSql(Prisma.sql`v.id`)}
  `;
  const viewable = new Set(listable.map((v) => v.id));
  if (!viewer?.id) return viewable;
  const rest = versionIds.filter((id) => !viewable.has(id));
  const downloadable = await Promise.all(rest.map((id) => mayDownloadModelVersion(id, viewer)));
  rest.forEach((id, i) => downloadable[i] && viewable.add(id));
  return viewable;
}

/**
 * The files named by linked components, keyed by id. Only the basic metadata a download link needs:
 * a linked file belongs to another model, and its raw metadata carries that owner's training results.
 * A file is read only when it is on the version its link points at, and that version is viewable
 * (`viewableLinkedVersionIds`). A component whose file is not here is left out.
 */
export async function getLinkedFileData(
  allLinks: { fileId: number; modelVersionId: number }[],
  viewer: Viewer
) {
  const byId = new Map<
    number,
    { name: string; sizeKB: number; type: string; metadata: BasicFileMetadata | null }
  >();
  const viewable = await viewableLinkedVersionIds(
    [...new Set(allLinks.map((l) => l.modelVersionId))],
    viewer
  );
  const links = allLinks.filter((l) => viewable.has(l.modelVersionId));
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
