import { Prisma, type PrismaClient } from '@prisma/client';

export const LORA_TYPES = ['LORA', 'LoCon', 'DoRA'];

export type EcosystemSeoStats = {
  modelCount: number;
  loraCount: number;
  generationCount: number;
};

export async function getEcosystemStats(
  db: Pick<PrismaClient, '$queryRaw'>,
  baseModels: string[]
): Promise<EcosystemSeoStats> {
  if (baseModels.length === 0) return { modelCount: 0, loraCount: 0, generationCount: 0 };
  const baseModelIn = Prisma.join(baseModels);
  const rows = await db.$queryRaw<
    { model_count: bigint; lora_count: bigint; generation_count: bigint }[]
  >(Prisma.sql`
    WITH eco_versions AS (
      SELECT mv.id, m.id AS model_id, m.type::text AS type, m.nsfw
      FROM "Model" m
      JOIN "ModelVersion" mv ON mv."modelId" = m.id
      WHERE mv."baseModel" IN (${baseModelIn})
        AND m.status = 'Published'
    )
    SELECT
      count(DISTINCT ev.model_id) FILTER (WHERE NOT ev.nsfw)::bigint AS model_count,
      count(DISTINCT ev.model_id)
        FILTER (WHERE NOT ev.nsfw AND ev.type IN (${Prisma.join(
          LORA_TYPES
        )}))::bigint AS lora_count,
      COALESCE(sum(vm."generationCount") FILTER (WHERE ev.type = 'Checkpoint'), 0)::bigint
        AS generation_count
    FROM eco_versions ev
    LEFT JOIN "ModelVersionMetric" vm ON vm."modelVersionId" = ev.id
  `);
  const row = rows[0];
  // Every generation runs on exactly one checkpoint, so summing the ecosystem's checkpoint
  // versions counts each once. Model-level metrics would pull in other ecosystems' versions, and
  // LoRA versions would count the same generation again. NSFW checkpoints and unpublished versions
  // of published models still count: the generations happened, and no content is shown.
  let generationCount = Number(row?.generation_count ?? 0);
  // Engine/API ecosystems (Kling, Grok, Seedance, …) accrue no generation metric: generations run
  // through the hosted engine, not a community checkpoint. Fall back to media made on-site with
  // the ecosystem so the stat reflects real usage instead of 0.
  if (generationCount === 0) {
    const mediaRows = await db.$queryRaw<{ media_count: bigint }[]>(Prisma.sql`
      SELECT count(DISTINCT ir."imageId")::bigint AS media_count
      FROM "ImageResourceNew" ir
      JOIN "ModelVersion" mv ON mv.id = ir."modelVersionId"
      WHERE mv."baseModel" IN (${baseModelIn})
    `);
    generationCount = Number(mediaRows[0]?.media_count ?? 0);
  }
  return {
    modelCount: Number(row?.model_count ?? 0),
    loraCount: Number(row?.lora_count ?? 0),
    generationCount,
  };
}
