import { describe, it, expect } from 'vitest';
import {
  classifyImageScanFailure,
  effectiveScanFailureClass,
  getImageScanRetryLimit,
  SCAN_NO_RESULT_REASON,
  ImageScanFailureClass,
  IMAGE_SCAN_TRANSIENT_RETRY_LIMIT,
  IMAGE_SCAN_UNKNOWN_RETRY_LIMIT,
  IMAGE_SCAN_PERMANENT_RETRY_LIMIT,
  isStalledScanSpent,
} from '~/server/services/image-scan-failure';
import { scanFailureReason } from '~/server/services/image-scan-failures.service';

describe('classifyImageScanFailure', () => {
  it('classifies container-create churn as transient', () => {
    expect(
      classifyImageScanFailure({
        reason: 'Failed to create container. Giving up after 10 attempts',
        failureType: 'workflow-failed',
        failedSteps: ['tags'],
      })
    ).toBe(ImageScanFailureClass.Transient);
  });

  it('classifies a worker 5xx as transient', () => {
    expect(
      classifyImageScanFailure({
        reason: 'Response status code does not indicate success: 500 (Internal Server Error).',
        failureType: 'workflow-failed',
        failedSteps: ['tags'],
      })
    ).toBe(ImageScanFailureClass.Transient);
  });

  it('classifies workflow expiry as transient regardless of reason', () => {
    expect(
      classifyImageScanFailure({ failureType: 'expired', reason: null, failedSteps: [] })
    ).toBe(ImageScanFailureClass.Transient);
  });

  it('classifies a PrepareManagedContainer middleware failure as transient', () => {
    expect(
      classifyImageScanFailure({
        reason: 'something went wrong',
        middleware: 'PrepareManagedContainer',
        failureType: 'workflow-failed',
      })
    ).toBe(ImageScanFailureClass.Transient);
  });

  it('classifies a download/decode failure as permanent', () => {
    expect(
      classifyImageScanFailure({
        reason: 'Failed to download the media from the provided url',
        failureType: 'workflow-failed',
        failedSteps: ['rating'],
      })
    ).toBe(ImageScanFailureClass.Permanent);
    expect(
      classifyImageScanFailure({
        reason: 'Unable to decode image: unsupported format',
        failureType: 'workflow-failed',
      })
    ).toBe(ImageScanFailureClass.Permanent);
  });

  it('prefers transient when a 5xx occurs during a download (avoids permanent mislabel)', () => {
    expect(
      classifyImageScanFailure({
        reason: 'Failed to download: 500 Internal Server Error',
        failureType: 'workflow-failed',
      })
    ).toBe(ImageScanFailureClass.Transient);
  });

  it('falls back to unknown for an unrecognized reason', () => {
    expect(
      classifyImageScanFailure({
        reason: 'some brand new error nobody has seen before',
        failureType: 'workflow-failed',
        failedSteps: ['tags'],
      })
    ).toBe(ImageScanFailureClass.Unknown);
  });

  it('falls back to unknown when no reason/steps are available', () => {
    expect(
      classifyImageScanFailure({ reason: null, failureType: 'workflow-failed', failedSteps: [] })
    ).toBe(ImageScanFailureClass.Unknown);
  });

  it('is case-insensitive', () => {
    expect(
      classifyImageScanFailure({
        reason: 'FAILED TO CREATE CONTAINER',
        failureType: 'workflow-failed',
      })
    ).toBe(ImageScanFailureClass.Transient);
  });

  // The cron re-reads a stored Unknown through its reason, so the reason must keep reading Unknown.
  it('reads the reason recorded when the queue gives up as unknown', () => {
    expect(effectiveScanFailureClass(ImageScanFailureClass.Unknown, SCAN_NO_RESULT_REASON)).toBe(
      ImageScanFailureClass.Unknown
    );
  });
});

describe('getImageScanRetryLimit', () => {
  it('maps each class to its ceiling', () => {
    expect(getImageScanRetryLimit(ImageScanFailureClass.Transient)).toBe(
      IMAGE_SCAN_TRANSIENT_RETRY_LIMIT
    );
    expect(getImageScanRetryLimit(ImageScanFailureClass.Permanent)).toBe(
      IMAGE_SCAN_PERMANENT_RETRY_LIMIT
    );
    expect(getImageScanRetryLimit(ImageScanFailureClass.Unknown)).toBe(
      IMAGE_SCAN_UNKNOWN_RETRY_LIMIT
    );
  });

  it('defaults to the conservative unknown cap for null/unrecognized classes', () => {
    expect(getImageScanRetryLimit(null)).toBe(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
    expect(getImageScanRetryLimit(undefined)).toBe(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
    expect(getImageScanRetryLimit('bogus')).toBe(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
  });

  it('keeps transient strictly above the historical unknown cap and permanent minimal', () => {
    expect(IMAGE_SCAN_TRANSIENT_RETRY_LIMIT).toBeGreaterThan(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
    expect(IMAGE_SCAN_PERMANENT_RETRY_LIMIT).toBeLessThan(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
  });
});

// A video's frame job that ran out of orchestrator retries (5-minute lease expiry, six times).
describe('a stalled video frame scan', () => {
  const STALLED_REASON = 'Retry attempt exceeded';
  const classify = (failedSteps: string[] | null, reason = STALLED_REASON) =>
    classifyImageScanFailure({ reason, failureType: 'workflow-failed', failedSteps });

  it('classifies each frame step alone as stalled', () => {
    expect(classify(['videoFrames'])).toBe(ImageScanFailureClass.Stalled);
    expect(classify(['videoFramesSpread'])).toBe(ImageScanFailureClass.Stalled);
    expect(classify(['videoFramesCoverage'])).toBe(ImageScanFailureClass.Stalled);
    expect(classify(['videoFrames', 'videoFramesSpread'])).toBe(ImageScanFailureClass.Stalled);
  });

  it('keeps the same reason on a non-frame step unknown, under the unknown cap', () => {
    for (const steps of [['tags'], ['rating']]) {
      expect(classify(steps)).toBe(ImageScanFailureClass.Unknown);
      expect(getImageScanRetryLimit(classify(steps))).toBe(IMAGE_SCAN_UNKNOWN_RETRY_LIMIT);
    }
  });

  it('is not stalled when a non-frame step failed too, or no step is named', () => {
    expect(classify(['videoFrames', 'tags'])).toBe(ImageScanFailureClass.Unknown);
    expect(classify([])).toBe(ImageScanFailureClass.Unknown);
    expect(classify(null)).toBe(ImageScanFailureClass.Unknown);
  });

  it('lets a transient marker win', () => {
    expect(classify(['videoFrames'], 'Retry attempt exceeded: request timed out')).toBe(
      ImageScanFailureClass.Transient
    );
  });

  // The cron re-reads a stored row through its reason alone, with no failed steps.
  it('never reads a stored unknown as stalled', () => {
    expect(effectiveScanFailureClass(ImageScanFailureClass.Unknown, STALLED_REASON)).toBe(
      ImageScanFailureClass.Unknown
    );
  });

  it('is spent only once its previous attempt stalled too', () => {
    const stalled = ImageScanFailureClass.Stalled;
    expect(
      isStalledScanSpent({ failureClass: stalled, priorFailureClass: null, retryCount: 1 })
    ).toBe(false);
    expect(
      isStalledScanSpent({ failureClass: stalled, priorFailureClass: 'unknown', retryCount: 5 })
    ).toBe(false);
    expect(
      isStalledScanSpent({ failureClass: stalled, priorFailureClass: stalled, retryCount: 2 })
    ).toBe(true);
    expect(
      isStalledScanSpent({
        failureClass: stalled,
        priorFailureClass: null,
        retryCount: IMAGE_SCAN_UNKNOWN_RETRY_LIMIT,
      })
    ).toBe(true);
    expect(
      isStalledScanSpent({ failureClass: 'unknown', priorFailureClass: stalled, retryCount: 2 })
    ).toBe(false);
  });

  it('tells the owner it stalled only once the extra attempt is spent', () => {
    const stalled = { failureClass: ImageScanFailureClass.Stalled, reason: STALLED_REASON };
    expect(scanFailureReason({ retryCount: 1, error: stalled })).toBe('unknown');
    // Re-sent: the first failure moved to lastFailure while the second attempt is in flight.
    expect(scanFailureReason({ retryCount: 1, lastFailure: stalled })).toBe('unknown');
    expect(scanFailureReason({ retryCount: 2, error: stalled, lastFailure: stalled })).toBe(
      'stalled'
    );
  });
});
