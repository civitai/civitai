/**
 * Writes packages/civitai-shared/src/catalogue/explicit/data.ts from basemodel.constants.ts,
 * the two trainers' offers and the generator graphs, through `tablesFromConstants`, and
 * src/shared/generation/config/workflow-base-models.ts from the workflow configs. Run it after
 * merging main whenever the constants, the trainers or the graphs changed, then run the parity
 * tests. Deleted with the constants, after which data.ts is edited by hand.
 *
 * Usage:
 *   pnpm exec tsx scripts/catalogue/render-explicit-catalogue.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { MODEL_CARDS } from '../../apps/training-studio/src/lib/data/trainingModels';
import {
  BM,
  baseModelRecords,
  ecosystems,
} from '../../packages/civitai-shared/src/basemodel.constants';
import { tablesFromConstants } from '../../packages/civitai-shared/src/catalogue/explicit/from-constants';
import { data as written } from '../../packages/civitai-shared/src/catalogue/explicit/data';
import { workflowGroups, workflowOptions } from '../../src/shared/generation/config/workflows';
import { samplingFromGraph } from '../../src/shared/utils/__tests__/graph-sampling';
import { FEW_STEP_BUILDS } from '../../src/shared/form-graph/generation/few-step-builds';
import { trainingModelInfo } from '../../src/utils/training';

const out = path.resolve(__dirname, '../../packages/civitai-shared/src/catalogue/explicit/data.ts');

// Declared defaults are carried by key: a base model the constants lack changes id when main adds one.
const writtenKey = new Map(written.baseModel.map((b) => [b.id, b.key]));
const declared = new Map(
  written.baseModelSupport.flatMap((r) =>
    r.support === 'generation' ? [[writtenKey.get(r.baseModelId)!, r.settings] as const] : []
  )
);
// The constants carry no default LoRA, so each is read back from data.ts by base model key and
// mode; a render would otherwise erase them.
const declaredModeLoras = new Map(
  written.baseModelSamplingMode.flatMap((m) =>
    m.defaultLoraVersionId != null
      ? [[`${writtenKey.get(m.baseModelId)}|${m.mode}`, m.defaultLoraVersionId] as const]
      : []
  )
);
const t = tablesFromConstants(
  [
    ...Object.values(trainingModelInfo).map((v) => ({
      baseModel: v.baseModel as string,
      enabled: !v.disabled,
      ecosystem: v.aiToolkit?.ecosystem,
    })),
    ...MODEL_CARDS.filter((c) => !c.retired).flatMap((c) =>
      c.versions.map((v) => ({
        baseModel: v.baseModel,
        enabled: true,
        ecosystem: v.engine ? undefined : v.ecosystem,
      }))
    ),
  ],
  Object.fromEntries([
    ...baseModelRecords.map((b) => [
      b.name,
      samplingFromGraph(b.name, declared.get(b.name)?.defaultVersionId ?? undefined),
    ]),
    ...FEW_STEP_BUILDS.map((f) => [f.name, samplingFromGraph(f.source, f.versionIds[0])]),
  ]),
  declared,
  FEW_STEP_BUILDS
);

// Base models keep today's BM constant names; a build made for a turbo sampling mode is named after
// its base, and the other few-step builds get a name from their key.
const bmKey = new Map<number, string>(Object.entries(BM).map(([k, v]) => [v, k]));
for (const m of t.baseModelSamplingMode)
  if (!bmKey.has(m.buildId)) bmKey.set(m.buildId, `${bmKey.get(m.baseModelId)}Turbo`);
for (const b of t.baseModel)
  if (!bmKey.has(b.id)) bmKey.set(b.id, b.key.replace(/[^A-Za-z0-9]/g, ''));

// Rows are grouped under today's ecosystem, for review; new base models sit with their source.
const ecosystemOf = new Map<number, number>(baseModelRecords.map((b) => [b.id, b.ecosystemId]));
for (const m of t.baseModelSamplingMode)
  ecosystemOf.set(m.buildId, ecosystemOf.get(m.baseModelId)!);
for (const f of FEW_STEP_BUILDS) {
  const id = t.baseModel.find((b) => b.key === f.name)!.id;
  ecosystemOf.set(id, baseModelRecords.find((b) => b.name === f.source)!.ecosystemId);
}
const name = new Map(t.baseModel.map((b) => [b.id, b.name ?? b.key]));
const ecosystemName = (id: number) =>
  ecosystems.find((e) => e.id === id)?.displayName ?? String(id);

class Ref {
  constructor(public text: string) {}
}
const B = (id: number) => new Ref(`BM.${bmKey.get(id)}`);
const lit = (v: unknown): string => {
  if (v instanceof Ref) return v.text;
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return `[${v.map(lit).join(', ')}]`;
  return `{ ${Object.entries(v as Record<string, unknown>)
    .map(([k, x]) => `${k}: ${lit(x)}`)
    .join(', ')} }`;
};
const rows = (list: unknown[]) => list.map((r) => `    ${lit(r)},`).join('\n');
const byEcosystem = <T>(list: T[], idOf: (r: T) => number, shape: (r: T) => unknown) =>
  [...new Set(t.baseModel.map((b) => ecosystemOf.get(b.id)!))]
    .map(
      (ecosystemId) =>
        `    // ---- ${ecosystemName(ecosystemId)} ----\n${rows(
          list.filter((r) => ecosystemOf.get(idOf(r)) === ecosystemId).map(shape)
        )}`
    )
    .join('\n');

const baseModelBlock = byEcosystem(
  t.baseModel,
  (b) => b.id,
  (b) => ({
    id: B(b.id),
    key: b.key,
    ...(b.name !== undefined && { name: b.name }),
    air: b.air,
    mediaTypes: b.mediaTypes,
    licenceId: b.licenceId,
    surfaceId: b.surfaceId,
    ...(b.legacyEcosystemKey !== undefined && { legacyEcosystemKey: b.legacyEcosystemKey }),
    settings: b.settings,
    ...(b.matureRestricted !== undefined && { matureRestricted: b.matureRestricted }),
    hidden: b.hidden,
    disabled: b.disabled,
  })
);
const supportBlock = byEcosystem(
  t.baseModelSupport,
  (r) => r.baseModelId,
  (r) => ({
    baseModelId: B(r.baseModelId),
    support: r.support,
    enabled: r.enabled,
    modelTypes: r.modelTypes,
    settings: r.settings,
  })
);
const fitBlock = [...new Set(t.fit.map((f) => f.fromBaseModelId))]
  .sort((a, b) => a - b)
  .map(
    (id) =>
      `    // ---- add-ons made for ${name.get(id)} ----\n${rows(
        t.fit
          .filter((f) => f.fromBaseModelId === id)
          .map((f) => ({
            fromBaseModelId: B(f.fromBaseModelId),
            toBaseModelId: B(f.toBaseModelId),
            modelType: f.modelType,
            level: f.level,
            note: f.note,
          }))
      )}`
  )
  .join('\n');

const file = `/**
 * The catalogue's rows (shape and rules in model.ts). Written from basemodel.constants.ts by
 * scripts/catalogue/render-explicit-catalogue.ts, through from-constants.ts in this folder; do
 * not edit by hand while the constants exist, except a generation row's defaultFor, and its
 * defaultVersionId where the base model shares its ecosystem: a re-render keeps those.
 * packages/civitai-shared/src/__tests__/basemodel2.test.ts checks it answers what the constants
 * answer.
 *
 * Base models of one of today's ecosystems have full fit rows both ways; each cross-ecosystem
 * rule is a row from every label of its source to every label of its target. Rows noted "via
 * the root fallback today" come from rules aimed at a parent ecosystem, which today also reach
 * its children. A row nothing can read (a disabled base model, a type the source does not
 * generate, a target that does not generate) is left out.
 *
 * The few-step builds the constants do not have are new base models, not parity: the source's
 * add-ons work on them with some loss; nothing is offered back. A real "<source> Turbo" base model
 * keeps the rows it already has.
 *
 * To add a base model that shares a family's add-ons, use addLike in authoring.ts rather than
 * writing rows by hand; the family-drift test fails if a sibling's rows differ.
 */
import type { Tables } from './model';

export const BM = {
${t.baseModel
  .slice()
  .sort((a, b) => a.id - b.id)
  .map((b) => `  ${bmKey.get(b.id)}: ${b.id},`)
  .join('\n')}
} as const;

export const data: Tables = {
  baseModel: [
${baseModelBlock}
  ],

  licence: [
${rows(t.licence)}
  ],

  baseModelSupport: [
${supportBlock}
  ],

  fit: [
${fitBlock}
  ],

  baseModelSamplingMode: [
${rows(
  t.baseModelSamplingMode.map((m) => {
    const defaultLora = declaredModeLoras.get(
      `${t.baseModel.find((b) => b.id === m.baseModelId)?.key}|${m.mode}`
    );
    return {
      baseModelId: B(m.baseModelId),
      mode: m.mode,
      buildId: B(m.buildId),
      ...(defaultLora != null && { defaultLoraVersionId: defaultLora }),
    };
  })
)}
  ],

  surface: [
${rows(
  t.surface.map((x) => ({
    id: x.id,
    key: x.key,
    name: x.name,
    defaultBaseModelId: x.defaultBaseModelId === null ? null : B(x.defaultBaseModelId),
    sortOrder: x.sortOrder,
    parentId: x.parentId,
    description: x.description,
  }))
)}
  ],

  version: [],
};
`;
fs.writeFileSync(out, file);
console.log(
  'base models',
  t.baseModel.length,
  '| fit',
  t.fit.length,
  '| surfaces',
  t.surface.length
);

const generates = new Set(
  t.baseModelSupport
    .filter((r) => r.support === 'generation' && r.enabled)
    .map((r) => r.baseModelId)
    .filter((id) => !t.baseModel.find((b) => b.id === id)?.disabled)
);
const baseModelsOf = (ecosystemIds: number[]) =>
  ecosystemIds.flatMap((e) =>
    t.baseModel.filter((b) => ecosystemOf.get(b.id) === e && generates.has(b.id)).map((b) => b.id)
  );
const idList = (ids: number[]) => `[${ids.map((id) => `BM.${bmKey.get(id)}`).join(', ')}]`;
// Today a group override shows these workflows on its ecosystems whatever their own lists say
// (Wan: the graph picks the T2V or I2V backend from the mode). Here those base models are on
// each workflow's list instead, after its own, so the list's first is unchanged.
const listOf = new Map(
  workflowOptions
    .filter((o) => o.ecosystemIds.length)
    .map((o) => [o.id, baseModelsOf(o.ecosystemIds)])
);
for (const o of workflowGroups.flatMap((g) => g.overrides ?? []))
  for (const w of o.workflows) {
    const list = listOf.get(w);
    if (!list) throw new Error(`override names ${w}, which has no list`);
    for (const id of baseModelsOf(o.ecosystemIds)) if (!list.includes(id)) list.push(id);
  }
const workflowFile = `/**
 * The base models that offer each workflow, by workflow option id; a standalone workflow
 * (upscale, background removal, …) is absent and offered everywhere. Written by
 * scripts/catalogue/render-explicit-catalogue.ts from workflows.ts while that file is keyed by
 * ecosystem; read through workflow-availability.ts.
 */
import { BM } from '@civitai/shared/basemodel2';

export const workflowBaseModelIds: Record<string, readonly number[]> = {
${[...listOf].map(([id, ids]) => `  ${JSON.stringify(id)}: ${idList(ids)},`).join('\n')}
};
`;
fs.writeFileSync(
  path.resolve(__dirname, '../../src/shared/generation/config/workflow-base-models.ts'),
  workflowFile
);
