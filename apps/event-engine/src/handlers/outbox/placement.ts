import { createOutboxHandler } from '../base';

export const PLACEMENT_COUNTED = 'placement.counted';

export type PlacementCountedDetails = {
  placerId: number;
  amount: number;
  /** When the site stamped the group counted: the metric's timestamp, so CDC and the poller agree. */
  at: string;
  placementIds: number[];
};

function parseDetails(details: unknown): PlacementCountedDetails | null {
  // CDC delivers a jsonb column as its JSON text; the poller reads it through pg as an object.
  let value = details;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const { placerId, amount, at } = value as Partial<PlacementCountedDetails>;
  if (!Number.isInteger(placerId) || (placerId as number) <= 0) return null;
  if (typeof amount !== 'number' || !(amount > 0)) return null;
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  return value as PlacementCountedDetails;
}

/**
## Metrics driven by Outbox `Image`/`placement.counted` rows:
- ImageMetric.tippedAmount (create)

A paid placement counts toward the Buzz counter on the image it sits on. The site's placement sweep
writes one row per (image, placer) group, in the same transaction that stamps the placements counted.
*/
export const placementCountedHandler = createOutboxHandler<PlacementCountedDetails>({
  entityTypes: ['Image'],
  events: [PLACEMENT_COUNTED],
  processor: async ({ entityId, details, actions }) => {
    const parsed = parseDetails(details);
    // The site stamped these placements counted when it wrote the row, so draining it would lose their
    // Buzz for good. A TypeError is skipped on the live path without draining the row, and the outbox
    // poller retries it and parks it past its attempt cap, where it can be fixed and re-driven.
    if (!parsed) throw new TypeError(`Invalid placement.counted payload for image ${entityId}`);

    // Stamped with the site's `at` rather than the delivery time: the poller re-drives a row CDC was
    // slow on with `now()`, and only a shared timestamp lets both deliveries collapse on the dedupe key.
    actions
      .forMetric('Image', entityId, new Date(parsed.at))
      .as(parsed.placerId)
      .add('tippedAmount', parsed.amount);
  },
  metrics: {
    Image: ['tippedAmount'],
  },
});
