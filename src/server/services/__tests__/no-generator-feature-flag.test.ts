import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  diffCounts,
  formatBaseline,
  parse,
  productionSources,
  readSource,
  walk,
  type Counts,
} from './source-ratchet.harness';

/**
 * RATCHET: generator availability (an ecosystem, a workflow, a model version) is switched with a
 * generation gate rule (the `generation-gate-rules` skill, /moderator/generation-config), not a
 * feature flag. A rule is data: it gates a new item without a code change, and the one gate
 * resolution applies it in the picker and on submit, hidden or disabled, with a reason. A flag has
 * to be read and enforced in code at each place it gates. The flag reads that remain are frozen,
 * so the list only shrinks.
 *
 * Known gap: a read that does not name `flags` directly is not counted: an alias
 * (`const f = _ext.flags; f.x`), a destructure (`const { x } = _ext.flags`), or a helper taking the
 * flags under another parameter name.
 */

const GRAPH_GLOBS = ['src/shared/form-graph/generation/**/*.ts'];
const WORKFLOW_CONFIG = 'src/shared/generation/config/workflows.ts';

const BASELINE: Counts = {
  'src/shared/form-graph/generation/image/anima.graph.ts animaControlnet': 1,
  'src/shared/form-graph/generation/image/hub.graph.ts enhancedCompatibilitySdcpp': 1,
  'src/shared/form-graph/generation/image/krea3.graph.ts krea3Ultra': 1,
  'src/shared/form-graph/generation/model3d/polygen.graph.ts meshyV71Generator': 2,
  'src/shared/form-graph/generation/model3d/polygen.graph.ts meshyV7Generator': 2,
  'src/shared/form-graph/generation/shared.ts wildcards': 1,
  'src/shared/generation/config/workflows.ts featureFlag model3dGenerator': 2,
};

const isFlagsObject = (node: ts.Expression): boolean =>
  (ts.isIdentifier(node) && node.text === 'flags') ||
  (ts.isPropertyAccessExpression(node) && node.name.text === 'flags');

function graphFlagReads(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(sf, (n) => {
    if (ts.isPropertyAccessExpression(n) && isFlagsObject(n.expression)) out.push(n.name.text);
    else if (ts.isElementAccessExpression(n) && isFlagsObject(n.expression)) out.push('[computed]');
    else if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      (n.expression.text === 'isFlipt' || n.expression.text === 'isFliptSync')
    )
      out.push('isFlipt');
  });
  return out;
}

function workflowFeatureFlags(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  walk(sf, (n) => {
    if (
      ts.isPropertyAssignment(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === 'featureFlag' &&
      ts.isStringLiteralLike(n.initializer)
    )
      out.push(`featureFlag ${n.initializer.text}`);
    else if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.name) && n.name.text === 'featureFlag')
      out.push('featureFlag [computed]');
  });
  return out;
}

function tally(file: string, names: string[], into: Counts) {
  for (const name of names) {
    const key = `${file} ${name}`;
    into[key] = (into[key] ?? 0) + 1;
  }
}

function measure(): Counts {
  const counts: Counts = {};
  for (const file of productionSources(GRAPH_GLOBS)) {
    const text = readSource(file);
    if (!/flags|isFlipt/.test(text)) continue;
    tally(file, graphFlagReads(parse(file, text)), counts);
  }
  tally(
    WORKFLOW_CONFIG,
    workflowFeatureFlags(parse(WORKFLOW_CONFIG, readSource(WORKFLOW_CONFIG))),
    counts
  );
  return counts;
}

describe('no new feature flag in the generator (ratchet)', () => {
  it('positive control: each counted shape is found', () => {
    const graph = parse(
      'x.ts',
      `const a = _ext.flags?.one; const b = flags.two; const c = ctx.flags[k]; isFlipt(K.X);
       const d = _ext.flagsOther?.no; const e = flagsy.no;`
    );
    expect(graphFlagReads(graph).sort()).toEqual(['[computed]', 'isFlipt', 'one', 'two']);
    const config = parse('y.ts', `const w = [{ featureFlag: 'z' }, { featureFlag: KEY }];`);
    expect(workflowFeatureFlags(config)).toEqual(['featureFlag z', 'featureFlag [computed]']);
  });

  it('finds the generator and its workflow config', () => {
    expect(productionSources(GRAPH_GLOBS).length).toBeGreaterThan(20);
    expect(readSource(WORKFLOW_CONFIG)).toContain('workflowOptions');
  });

  it('adds no feature flag to the generator, and the baseline tracks removals', () => {
    const { grown, shrunk } = diffCounts(measure(), BASELINE);
    expect(
      grown,
      'A feature flag in the generator. Turn an ecosystem, workflow or model version on or off with a ' +
        'generation gate rule (the generation-gate-rules skill), not a flag.'
    ).toEqual([]);
    expect(
      shrunk,
      `Flag reads removed: shrink BASELINE in no-generator-feature-flag.test.ts to\n${formatBaseline(
        measure()
      )}`
    ).toEqual([]);
  });
});
