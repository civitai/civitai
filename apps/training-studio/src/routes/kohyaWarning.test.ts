import { describe, expect, it } from 'vitest';
import { cardByType, KOHYA_FLAG_KEY, KOHYA_WARNING_FLAG_KEY } from '$lib/data/trainingModels';
import { kohyaWarning, newRun, withEngine, type Run } from './trainingFlow';

const FULL =
  'Kohya trainings are failing more often than usual right now. Failed runs are refunded. AI Toolkit trainings are running normally.';
const WITHOUT_ALTERNATIVE =
  'Kohya trainings are failing more often than usual right now. Failed runs are refunded.';

const ON = new Set([KOHYA_FLAG_KEY, KOHYA_WARNING_FLAG_KEY, 'noobai-training']);
const OFF = new Set([KOHYA_FLAG_KEY, 'noobai-training']);

const run = (type: string, engine: string, flags = ON, versionKey?: string): Run => {
  const card = cardByType(type);
  if (!card) throw new Error(`no ${type} card`);
  const base = newRun(card, flags);
  const picked = versionKey ? { ...base, versionKey } : base;
  return withEngine(picked, engine, flags);
};

describe('kohyaWarning', () => {
  it('says all three sentences for Flux.1 and SDXL on Kohya', () => {
    expect(kohyaWarning([run('flux', 'kohya')], ON)).toBe(FULL);
    expect(kohyaWarning([run('sdxl', 'kohya')], ON)).toBe(FULL);
  });

  it('shows nothing for AI Toolkit runs', () => {
    expect(kohyaWarning([run('flux', 'ai-toolkit')], ON)).toBeNull();
    expect(kohyaWarning([run('sdxl', 'ai-toolkit')], ON)).toBeNull();
  });

  it('shows nothing, even for a Kohya run, while the flag is off', () => {
    expect(kohyaWarning([run('sdxl', 'kohya')], OFF)).toBeNull();
  });

  it('shows it again for a Kohya run that was restored (Back, a reopened draft)', () => {
    const restored: Run = JSON.parse(JSON.stringify(run('flux', 'kohya')));
    expect(kohyaWarning([restored], ON)).toBe(FULL);
  });

  it('leaves out the AI Toolkit sentence for NoobAI V-Pred', () => {
    expect(kohyaWarning([run('noobai', 'kohya', ON, 'noobai_vpred')], ON)).toBe(
      WITHOUT_ALTERNATIVE
    );
  });

  it('keeps the AI Toolkit sentence when a V-Pred run shares a flow with another Kohya model', () => {
    const runs = [run('noobai', 'kohya', ON, 'noobai_vpred'), run('flux', 'kohya')];
    expect(kohyaWarning(runs, ON)).toBe(FULL);
  });

  it('says it once for several Kohya runs', () => {
    expect(kohyaWarning([run('flux', 'kohya'), run('sdxl', 'kohya')], ON)).toBe(FULL);
  });

  it('shows it when one of several runs is on Kohya', () => {
    expect(kohyaWarning([run('flux', 'ai-toolkit'), run('sdxl', 'kohya')], ON)).toBe(FULL);
  });
});
