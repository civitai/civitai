import { describe, expect, it } from 'vitest';
import { apprenticeSettings } from './config';

describe('apprenticeSettings', () => {
  it('keeps smites on when nothing is stored', () => {
    expect(apprenticeSettings()).toEqual({ smites: true });
  });

  it('follows the stored switch either way', () => {
    expect(apprenticeSettings({ apprenticeSmites: false })).toEqual({ smites: false });
    expect(apprenticeSettings({ apprenticeSmites: true })).toEqual({ smites: true });
  });
});
