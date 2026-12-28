import { describe, expect, it } from 'vitest';
import {
  allowsOnSiteGeneration,
  usageControlCopy,
} from '~/components/Resource/Forms/usage-control';
import { CommercialUse, ModelUsageControl } from '~/shared/utils/prisma/enums';

describe('Usage Control copy', () => {
  it('reads the on-site generation permission off the model', () => {
    expect(allowsOnSiteGeneration([CommercialUse.Image, CommercialUse.RentCivit])).toBe(true);
    expect(allowsOnSiteGeneration([CommercialUse.Image])).toBe(false);
    expect(allowsOnSiteGeneration([])).toBe(false);
    expect(allowsOnSiteGeneration(undefined)).toBe(true);
  });

  it('with the permission on, offers download and generation as before', () => {
    const copy = usageControlCopy(true, ModelUsageControl.Generation);
    expect(copy.labels[ModelUsageControl.Download]).toBe('Download & On-Site Generation');
    expect(copy.generationDisabled).toBe(false);
    expect(copy.error).toBeUndefined();
    expect(copy.offNotice).toBeUndefined();
  });

  it('with the permission off, no option claims on-site generation and Generation Only is disabled', () => {
    const copy = usageControlCopy(false, ModelUsageControl.Download);
    expect(copy.labels[ModelUsageControl.Download]).toBe('Download Only');
    expect(copy.labels[ModelUsageControl.Download]).not.toMatch(/generation/i);
    expect(copy.downloadSummary).not.toMatch(/download & generate/i);
    expect(copy.generationDisabled).toBe(true);
    expect(copy.offNotice).toContain('"Use on Civitai generation service"');
    expect(copy.error).toBeUndefined();
  });

  it('flags a saved Generation Only version whose model has the permission off', () => {
    expect(usageControlCopy(false, ModelUsageControl.Generation).error).toContain(
      '"Use on Civitai generation service" is unchecked'
    );
  });
});
