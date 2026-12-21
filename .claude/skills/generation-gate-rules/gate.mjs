/**
 * Generation gate rules: hide generator base models or a model version from everyone except
 * moderators, or disable them with a message during an outage, and remove either again.
 * Run with tsx: it reads the catalogue. See SKILL.md. Writes are dry runs unless --writable.
 */

import { API_URL, createCli, isMain, trpcCall, whoami } from '../mod-actions/lib.mjs';
import * as basemodel2Module from '../../../packages/civitai-shared/src/basemodel2/index.ts';
import * as gatesModule from '../../../src/shared/generation/gates.ts';

// Under tsx the repo's TypeScript loads as CommonJS, whose exports sit on `default`.
const { baseModelsOfEcosystem, getBaseModel } = basemodel2Module.default ?? basemodel2Module;
const { legacyEcosystemsOf, targetBaseModels, UNGATEABLE_BASE_MODELS } =
  gatesModule.default ?? gatesModule;

const OWNED_RULE_PREFIX = 'onboard-';
export const isOwnedRule = (rule) => rule.id.startsWith(OWNED_RULE_PREFIX);

const INCIDENT_RULE_PREFIX = 'incident-';
export const isIncidentRule = (rule) => rule.id.startsWith(INCIDENT_RULE_PREFIX);

export async function readRules() {
  return (await trpcCall('generation.getGateRules', undefined, 'GET')) ?? [];
}

export function describeRule(rule) {
  const targets = [
    rule.baseModels?.length && `base models: ${rule.baseModels.join(', ')}`,
    rule.ecosystems.length && `ecosystems: ${rule.ecosystems.join(', ')}`,
    rule.workflows.length && `workflows: ${rule.workflows.join(', ')}`,
    rule.modelVersionIds.length && `versions: ${rule.modelVersionIds.join(', ')}`,
  ].filter(Boolean);
  return `${rule.id}  "${rule.name}"  ${rule.presentation}, available to ${rule.availableTo}\n    ${
    targets.join(' | ') || '(no targets)'
  }${rule.message ? `\n    message: ${rule.message}` : ''}`;
}

// The other presentation (`experimental`) annotates a usable item and gates nothing.
const GATING_PRESENTATIONS = ['hidden', 'disabled'];

const ruleBaseModels = (rule) =>
  targetBaseModels({ baseModels: rule.baseModels, ecosystems: rule.ecosystems });

/** A rule's targets with these base models taken out, the ecosystem copy rewritten to match. */
export function withoutBaseModels(rule, baseModels) {
  const rest = ruleBaseModels(rule).filter((b) => !baseModels.includes(b));
  return { ...rule, baseModels: rest, ecosystems: legacyEcosystemsOf(rest) };
}

/**
 * The rules that gate a resource from `generation.getResourceDataByIds`, each with the
 * `gate.mjs remove` target flags that would lift it.
 */
export function gatingRulesFor(rules, resource) {
  // A rule on ecosystems alone is lifted by the ecosystem key, which keeps it following the rest;
  // naming one base model in it would freeze it to a fixed list (`withoutTarget`).
  const ecosystem = resource.baseModel && legacyEcosystemsOf([resource.baseModel])[0];
  const baseModelTarget = (rule) =>
    !rule.baseModels?.length && rule.ecosystems.includes(ecosystem)
      ? `--ecosystem ${ecosystem}`
      : `--base-model "${resource.baseModel}"`;
  return rules
    .filter((r) => GATING_PRESENTATIONS.includes(r.presentation))
    .flatMap((rule) => {
      const targets = [
        ...(resource.baseModel && ruleBaseModels(rule).includes(resource.baseModel)
          ? [baseModelTarget(rule)]
          : []),
        ...(rule.modelVersionIds.includes(resource.id) ? [`--version ${resource.id}`] : []),
      ];
      return targets.length ? [{ rule, targets }] : [];
    });
}

/**
 * The target a command's flags name. `only` says a rule gates nothing beyond it, so `enable` may
 * delete the rule whole.
 */
export function gateTarget(flags) {
  const given = ['base-model', 'ecosystem', 'version'].filter((f) => flags[f]);
  if (given.length !== 1)
    throw new Error('pass exactly one of --base-model, --ecosystem or --version');
  if (flags.version) {
    const id = Number(flags.version);
    if (!Number.isInteger(id) || id <= 0) throw new Error('--version must be a positive integer');
    return {
      kind: 'version',
      covers: (rule) => rule.modelVersionIds.includes(id),
      targets: { baseModels: [], ecosystems: [], modelVersionIds: [id] },
      only: (rule) =>
        ruleBaseModels(rule).length + rule.workflows.length + rule.modelVersionIds.length === 1,
      ruleId: `${OWNED_RULE_PREFIX}mv-${id}`,
      incidentKey: `mv-${id}`,
      label: `version ${id}`,
      value: id,
    };
  }
  let baseModels;
  let ruleKey;
  if (flags.ecosystem) {
    const key = flags.ecosystem;
    baseModels = baseModelsOfEcosystem(key);
    if (!baseModels.length)
      throw new Error(
        `ecosystem ${key} names no base model in the catalogue (case-sensitive; re-render data.ts?)`
      );
    ruleKey = `eco-${key}`;
  } else {
    const key = flags['base-model'];
    if (!getBaseModel(key))
      throw new Error(`no base model "${key}" in the catalogue (re-render data.ts?)`);
    if (UNGATEABLE_BASE_MODELS.has(key))
      throw new Error(
        `${key}'s checkpoints are still filed under their source's label, so a rule on it matches nothing. Gate them with --version.`
      );
    baseModels = [key];
    ruleKey = `bm-${key.replace(/[^A-Za-z0-9.]+/g, '-')}`;
  }
  return {
    kind: 'baseModels',
    covers: (rule) => ruleBaseModels(rule).some((b) => baseModels.includes(b)),
    // An ecosystem target is saved as the ecosystem, which the server expands with its own
    // catalogue on every read, so a base model added to it later is gated too.
    targets: flags.ecosystem
      ? { baseModels: [], ecosystems: [flags.ecosystem], modelVersionIds: [] }
      : { baseModels, ecosystems: legacyEcosystemsOf(baseModels), modelVersionIds: [] },
    only: (rule) =>
      ruleBaseModels(rule).every((b) => baseModels.includes(b)) &&
      !rule.workflows.length &&
      !rule.modelVersionIds.length,
    ruleId: `${OWNED_RULE_PREFIX}${ruleKey}`,
    incidentKey: (flags.ecosystem ?? ruleKey).toLowerCase(),
    label: flags.ecosystem
      ? `ecosystem ${flags.ecosystem} (${baseModels.join(', ')})`
      : `base model ${baseModels[0]}`,
    baseModels,
  };
}

/** Whether rules read from a server show it keeps base model targets: it gives each a list. */
export const serverReadsBaseModels = (rules) => rules.some((r) => Array.isArray(r.baseModels));

/** Whether a server dropped the base model targets of a rule it saved. */
export const widenedOnSave = (rule, saved) =>
  !!rule.baseModels?.length && !saved.baseModels?.length;

/** The rule with this target taken out, as `remove --from-rule` saves it. */
export function withoutTarget(rule, target, flags) {
  if (target.kind === 'version')
    return { ...rule, modelVersionIds: rule.modelVersionIds.filter((v) => v !== target.value) };
  // A rule that lists the ecosystem itself loses the key, so it keeps following the ecosystem.
  if (!rule.baseModels?.length) {
    if (flags.ecosystem && rule.ecosystems.includes(flags.ecosystem))
      return { ...rule, ecosystems: rule.ecosystems.filter((k) => k !== flags.ecosystem) };
    // Its ecosystems would be rewritten as a fixed list of base models, which stops the rule
    // gating base models added to them later.
    throw new Error(
      `rule ${rule.id} targets ecosystems; remove one with --ecosystem, or edit it on /moderator/generation-config`
    );
  }
  return withoutBaseModels(rule, target.baseModels);
}

if (isMain(import.meta.url)) {
  const { flags, writable, required, fail, dryRun, dispatch } = createCli(['writable', 'json']);

  const readTarget = () => {
    try {
      return gateTarget(flags);
    } catch (e) {
      fail(e.message);
    }
  };

  // Decided before writing, from the rules already read: a server that reads base model targets
  // gives every rule a `baseModels` list. With no rules the read can't tell, so that refuses too.
  const refuseUnreadBaseModels = (target, rules) => {
    if (target.kind !== 'baseModels' || flags.ecosystem) return;
    if (!serverReadsBaseModels(rules))
      fail(
        'the live release does not read base model targets, so this rule would gate whole ecosystems. ' +
          'Use --ecosystem or --version until a release that reads base models is live.'
      );
  };

  const readBack = async (rule) => {
    const saved = (await readRules()).find((r) => r.id === rule.id);
    if (!saved) fail(`saved ${rule.id} but it is not in the rules read back`);
    return saved;
  };
  // A release that predates base model targets drops `baseModels` on save, so the rule would gate
  // every base model in its ecosystems. Undo a new rule it widened.
  const readBackUnwidened = async (rule, { isNew }) => {
    const saved = await readBack(rule);
    if (widenedOnSave(rule, saved)) {
      if (isNew) await trpcCall('generation.deleteGateRule', { id: rule.id });
      fail(
        `the live release dropped the base model targets, so ${rule.id} would gate whole ecosystems` +
          (isNew ? '; deleted it again' : '') +
          '. Use --ecosystem or --version until a release that reads base models is live.'
      );
    }
    return saved;
  };

  const list = async () => {
    const rules = await readRules();
    if (flags.json) return console.log(JSON.stringify(rules, null, 2));
    if (!rules.length) return console.log('No gate rules.');
    for (const rule of rules) console.log(describeRule(rule));
  };

  const add = async () => {
    const target = readTarget();
    const rules = await readRules();
    refuseUnreadBaseModels(target, rules);

    const others = rules.filter((r) => r.id !== target.ruleId && target.covers(r));
    for (const r of others)
      console.log(`Note: ${target.label} is already in rule ${r.id} ("${r.name}").`);

    const existing = rules.find((r) => r.id === target.ruleId);
    if (existing) {
      console.log(`Rule ${target.ruleId} already exists — nothing to do:`);
      return console.log(describeRule(existing));
    }

    const rule = {
      id: target.ruleId,
      name: `Onboarding: ${target.label}`,
      availableTo: 'moderators',
      presentation: 'hidden',
      message: flags.message ?? null,
      ...target.targets,
      workflows: [],
    };

    if (!writable) return dryRun('generation.saveGateRule', rule);
    await trpcCall('generation.saveGateRule', rule);
    console.log(`Added rule:\n${describeRule(await readBackUnwidened(rule, { isNew: true }))}`);
  };

  const remove = async () => {
    const target = readTarget();
    const fromRule = flags['from-rule'];
    const rules = await readRules();

    if (fromRule) {
      const rule = rules.find((r) => r.id === fromRule);
      if (!rule) fail(`no rule with id ${fromRule}`);
      if (!target.covers(rule)) fail(`${target.label} is not in rule ${fromRule}`);
      let updated;
      try {
        updated = withoutTarget(rule, target, flags);
      } catch (e) {
        fail(e.message);
      }
      if (!writable) return dryRun('generation.saveGateRule', updated);
      await trpcCall('generation.saveGateRule', updated);
      const saved = await readBack(updated);
      if (target.covers(saved))
        fail(`rule ${fromRule} still gates ${target.label} as saved:\n${describeRule(saved)}`);
      return console.log(`Removed ${target.label} from rule ${fromRule}.`);
    }

    if (!rules.some((r) => r.id === target.ruleId)) {
      const others = rules.filter(target.covers);
      if (!others.length) return console.log(`No rule gates ${target.label}.`);
      console.log(`No rule of this skill's for ${target.label}, but these rules gate it:`);
      for (const r of others) console.log(describeRule(r));
      return console.log('Re-run with --from-rule <id> to remove it from one of them.');
    }

    if (!writable) {
      console.log(`[dry run] generation.deleteGateRule → ${API_URL}`);
      console.log(`Would delete rule ${target.ruleId} (${target.label}).`);
      return console.log('Re-run with --writable to apply.');
    }
    await trpcCall('generation.deleteGateRule', { id: target.ruleId });
    console.log(`Removed ${target.label} (deleted rule ${target.ruleId}).`);
  };

  // One incident rule per target per UTC day, so a second disable the same day rewrites it.
  const disable = async () => {
    const target = readTarget();
    const message = required('message');
    const ruleId = `${INCIDENT_RULE_PREFIX}${target.incidentKey}-${new Date()
      .toISOString()
      .slice(0, 10)}`;
    const rules = await readRules();
    refuseUnreadBaseModels(target, rules);

    const open = rules.filter((r) => isIncidentRule(r) && r.id !== ruleId && target.covers(r));
    for (const r of open) console.log(`Note: ${target.label} is already disabled by ${r.id}.`);

    const rule = {
      id: ruleId,
      name: `Incident: ${target.label}`,
      availableTo: 'moderators',
      presentation: 'disabled',
      message,
      ...target.targets,
      workflows: [],
    };

    if (!writable) return dryRun('generation.saveGateRule', rule);
    const isNew = !rules.some((r) => r.id === ruleId);
    await trpcCall('generation.saveGateRule', rule);
    console.log(`Disabled:\n${describeRule(await readBackUnwidened(rule, { isNew }))}`);
  };

  const enable = async () => {
    const target = readTarget();
    const rules = await readRules();
    const incidents = rules.filter((r) => isIncidentRule(r) && target.covers(r));
    if (!incidents.length) return console.log(`No incident rule disables ${target.label}.`);

    const shared = incidents.filter((r) => !target.only(r));
    if (shared.length)
      fail(`${shared.map((r) => r.id).join(', ')} cover more than ${target.label}; edit by hand`);

    if (!writable) {
      console.log(`[dry run] generation.deleteGateRule → ${API_URL}`);
      for (const r of incidents) console.log(`Would delete:\n${describeRule(r)}`);
      return console.log('Re-run with --writable to apply.');
    }
    for (const r of incidents) await trpcCall('generation.deleteGateRule', { id: r.id });
    const left = (await readRules()).filter((r) => incidents.some((i) => i.id === r.id));
    if (left.length) fail(`still present after delete: ${left.map((r) => r.id).join(', ')}`);
    console.log(`Enabled ${target.label} (deleted ${incidents.map((r) => r.id).join(', ')}).`);
  };

  const HELP = `Usage: pnpm exec tsx .claude/skills/generation-gate-rules/gate.mjs <command> [flags]

  Target: --base-model <key> | --ecosystem <key> (its base models) | --version <id>

  whoami
  list     [--json]
  add      <target> [--message <m>] [--writable]
           (always "available to moderators, hidden")
  remove   <target> [--from-rule <id>] [--writable]
  disable  <target> --message <m> [--writable]
           (outage: "available to moderators, disabled", shown with the message)
  enable   <target> [--writable]
           (deletes the incident rules that disable the target)`;

  dispatch({ whoami, list, add, remove, disable, enable }, HELP);
}
