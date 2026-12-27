import { describe, expect, it } from 'vitest';
import { baseModelKeys, isSupported } from '@civitai/shared/basemodel2';
import { isWorkflowAvailableFor } from '~/shared/generation/config/workflow-availability';
import { workflowConfigs } from '~/shared/generation/config/workflows';
import { probeField, PROBE_CTX } from '~/shared/generation/field-probe';
import { listedVersionIds } from '~/shared/generation/sampler-options';

/**
 * Every sampler PRESET the generator shows (the Fast / Popular / Quality buttons beside the
 * sampler select) must name a sampler in that same control's option list.
 *
 * Why it matters: the button writes the preset's value into the form, and `selectDef` silently
 * corrects an out-of-set value to the family default. A preset naming a sampler the family does
 * not offer therefore never selects anything: it lands on the default, and the button never
 * shows as active. No error says so anywhere. ZImage shipped exactly that, with the SD presets
 * ('Euler a' / 'DPM++ 2M Karras') on a control offering only 'euler' and 'heun'.
 *
 * Both sides are read from the REAL graph, from one probe: every generating base model, every
 * workflow key `isWorkflowAvailableFor` allows for it (hidden ones and the hires-fix / face-fix routes
 * included), and every checkpoint version the model picker lists on that route. No option list is
 * copied here, so a bad preset added later fails the first test without editing this file.
 *
 * A probe the hub re-routes is UNDETERMINED and is skipped: it describes no control.
 */

type SamplerMeta = {
  options?: { value: string }[];
  presets?: { label: string; value: string }[];
};

type Control = { where: string; baseModel: string; workflow: string; meta: SamplerMeta };

/** Every sampler control the generator can show, with where it was read. */
function samplerControls(): Control[] {
  const controls: Control[] = [];
  for (const baseModel of baseModelKeys.filter((key) => isSupported(key, 'generation'))) {
    for (const workflow of Object.keys(workflowConfigs)) {
      if (!isWorkflowAvailableFor(workflow, baseModel)) continue;
      const pins: { where: string; model?: { id: number } }[] = [
        { where: `${baseModel} ${workflow}` },
        ...listedVersionIds(baseModel, workflow).map((v) => ({
          where: `${baseModel} ${workflow} version ${v}`,
          model: { id: v },
        })),
      ];
      for (const pin of pins) {
        const probe = probeField(
          'sampler',
          { workflow, baseModel, ...(pin.model ? { model: pin.model } : {}) },
          PROBE_CTX
        );
        if (probe.kind === 'present') {
          controls.push({
            where: pin.where,
            baseModel,
            workflow,
            meta: (probe.meta ?? {}) as SamplerMeta,
          });
        }
      }
    }
  }
  return controls;
}

describe('no-unoffered-sampler-preset', () => {
  const controls = samplerControls();
  const withPresets = controls.filter((c) => (c.meta.presets ?? []).length > 0);

  it('every sampler preset is one of its own control’s options', () => {
    // Keyed by base model, route and preset, first pin wins: the family pin comes before its
    // versions, so a bad preset is reported once, under the version only when it is that
    // version's own.
    const bad = new Map<string, string>();
    for (const { where, baseModel, workflow, meta } of controls) {
      const options = (meta.options ?? []).map((o) => o.value);
      for (const preset of meta.presets ?? []) {
        const key = `${baseModel} ${workflow} ${preset.label}=${preset.value}`;
        if (options.includes(preset.value) || bad.has(key)) continue;
        bad.set(
          key,
          `${where}: preset "${preset.label}" names "${preset.value}", not in [${options.join(
            ', '
          )}]`
        );
      }
    }
    expect([...bad.values()]).toEqual([]);
  });

  it('positive control: the sweep reaches every base model that shows presets', () => {
    // Hand-written from the graph files. If the probe stopped returning presets, or stopped
    // reaching these base models, the check above would pass over nothing. One that gains or
    // loses presets has to be added here on purpose.
    expect([...new Set(withPresets.map((c) => c.baseModel))].sort()).toEqual(
      [
        'Anima',
        'Anima Turbo',
        'Chroma',
        'Illustrious',
        'NoobAI',
        'Pony',
        'SD 1.4',
        'SD 1.5',
        'SD 1.5 Hyper',
        'SD 1.5 LCM',
        'SDXL 0.9',
        'SDXL 1.0',
        'SDXL 1.0 LCM',
        'SDXL Hyper',
        'SDXL Lightning',
        'ZImageBase',
      ].sort()
    );
  });

  it('positive control: the sweep reaches routes beyond the plain txt2img/img2img pair', () => {
    // SD's hires-fix and face-fix routes carry the same sampler control. A sweep narrowed back to
    // a fixed workflow list would stop seeing them.
    const sdxlRoutes = new Set(
      withPresets.filter((c) => c.baseModel === 'SDXL 1.0').map((c) => c.workflow)
    );
    expect(sdxlRoutes).toContain('txt2img:hires-fix');
    expect(sdxlRoutes).toContain('img2img:face-fix');
  });
});
