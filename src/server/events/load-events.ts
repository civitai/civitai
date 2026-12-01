import type { events as Events } from '~/server/events/registered-events';
import { logToAxiom } from '~/server/logging/client';

/**
 * The registered events, loaded lazily to keep their imports off hot paths (the shop, the feeds)
 * until an event is in hand. One shared promise, cleared on failure so a bad load is retried.
 */
let eventsPromise: Promise<typeof Events> | undefined;
export function loadEvents(): Promise<typeof Events> {
  eventsPromise ??= import('~/server/events/registered-events')
    .then((m) => m.events)
    .catch((error) => {
      eventsPromise = undefined;
      logToAxiom({ level: 'error', message: 'events: lazy load failed', data: { error } });
      throw error;
    });
  return eventsPromise;
}
