import { describe, expect, it } from 'vitest';
import { baseModelProblems, supportProblems, tableProblems } from '../model';
import { data } from '../data';

// The data rules data.ts is held to by hand once the constants it is rendered from are gone.
// Nothing here reads the constants.
const byName = (name: string) => data.baseModel.find((b) => b.key === name)!;

describe('data rules', () => {
  it('support rows pass the rules the database cannot hold', () => {
    expect(supportProblems(data)).toEqual([]);
    const grok = byName('Grok').id;
    const broken = {
      ...data,
      baseModelSupport: data.baseModelSupport.map((r) =>
        r.baseModelId === grok && r.support === 'generation'
          ? { ...r, settings: { ...r.settings, defaultVersionId: null } }
          : r
      ),
    };
    expect(supportProblems(broken)).toEqual([
      'Grok is locked but names no default',
      'Grok opens on Grok, which names no default checkpoint',
    ]);
  });

  it('base model rows pass the rules the database cannot hold', () => {
    expect(baseModelProblems(data)).toEqual([]);
    const sd15 = byName('SD 1.5');
    const broken = {
      ...data,
      baseModel: [
        ...data.baseModel.map((b) =>
          b.id === sd15.id ? { ...b, name: b.key, settings: { ...b.settings, steps: 20 } } : b
        ),
        { ...sd15, id: 9999 },
      ],
    };
    expect(baseModelProblems(broken)).toEqual([
      'SD 1.5 repeats its key as its name',
      'SD 1.5 has malformed settings',
      'two base models keyed SD 1.5',
    ]);
  });

  it('every id a row names exists, and keyed rows are unique', () => {
    expect(tableProblems(data)).toEqual([]);
    const anima = byName('Anima');
    const [fit] = data.fit;
    const [samplingMode] = data.samplingMode;
    const [surface] = data.surface;
    const broken = {
      ...data,
      baseModel: data.baseModel.map((b) => (b.id === anima.id ? { ...b, licenceId: 9999 } : b)),
      fit: [...data.fit, fit],
      samplingMode: [...data.samplingMode, { ...samplingMode, id: 9999 }],
      surface: [...data.surface, { ...surface, id: 9999, defaultBaseModelId: 8888 }],
    };
    expect(tableProblems(broken)).toEqual(
      expect.arrayContaining([
        'Anima names licence 9999, which does not exist',
        expect.stringMatching(/^two fit rows for /),
        expect.stringMatching(/^two sampling mode rows for turbo on /),
        `two surfaces keyed ${surface.key}`,
        `surface ${surface.key} names base model 8888, which does not exist`,
      ])
    );
  });

  it('every fit row can be read', () => {
    const sdxlTurbo = byName('SDXL Turbo');
    expect(sdxlTurbo.disabled).toBe(true);
    const broken = {
      ...data,
      fit: [
        ...data.fit,
        {
          fromBaseModelId: byName('Illustrious').id,
          toBaseModelId: sdxlTurbo.id,
          modelType: 'LORA' as const,
          level: 'partial' as const,
          note: null,
        },
      ],
    };
    expect(tableProblems(broken)).toEqual([
      'the fit row Illustrious > SDXL Turbo for LORA is never read: a base model is disabled',
    ]);
  });

  it("a sampling mode's base model has a fit row to the one its sliders come from", () => {
    const anima = byName('Anima').id;
    const animaTurbo = byName('Anima Turbo').id;
    const broken = {
      ...data,
      fit: data.fit.filter((f) => !(f.fromBaseModelId === anima && f.toBaseModelId === animaTurbo)),
    };
    expect(tableProblems(broken)).toEqual([
      'turbo on Anima samples as Anima Turbo, but no fit row offers its add-ons there',
    ]);
  });
});
