import { logger } from "../utils/logger";
import { SignalsService } from "../common/services/signals";
import { EntityType } from "../common/types/metric-types";
import { CacheUpdate } from "../types/events";
import { config } from "../config";
import { cacheKeys } from "@/common/utils/cache-keys";
import { signalsMetrics } from "@/metrics";

const FAILURE_LOG_WINDOW_MS = 10_000;
const DEFAULT_MAX_IN_FLIGHT = 128;

/**
 * Manages metric signal broadcasting for real-time updates
 */
export class MetricSignals {
  private signalsService: SignalsService;
  private inFlight = 0;
  private failuresSinceLog = 0;
  private lastFailureLogAt = 0;
  private readonly maxInFlight: number;

  constructor(maxInFlight: number = config.signals?.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT) {
    // A blank or malformed env value parses to NaN, and `inFlight >= NaN` never holds: the cap would be off.
    this.maxInFlight =
      Number.isInteger(maxInFlight) && maxInFlight > 0 ? maxInFlight : DEFAULT_MAX_IN_FLIGHT;
    this.signalsService = new SignalsService(
      config.signals?.apiUrl,
      config.signals?.enabled !== false,
    );
  }

  /**
   * sendDelta for callers that do not await it. Unbounded, a backlog catch-up piles up open
   * requests that starve the event loop until the liveness probe fails. Over maxInFlight the delta
   * is skipped and counted: it is a live hint the next fetch replaces.
   */
  sendDeltaDetached(update: CacheUpdate): void {
    if (this.inFlight >= this.maxInFlight) {
      signalsMetrics.signalsSkipped.inc();
      return;
    }
    this.inFlight++;
    this.sendDelta(update)
      .catch(() => undefined)
      .finally(() => {
        this.inFlight--;
      });
  }

  /**
   * Send metric delta matching CacheUpdate interface
   */
  async sendDelta(update: CacheUpdate): Promise<void> {
    if (!this.signalsService.isEnabled()) return;

    // Skip if no actual change
    if (!update.metricValue || update.metricValue === 0) return;
    const topic = cacheKeys.metric(
      update.entityType as EntityType,
      update.entityId,
    );
    try {
      await this.signalsService.sendSignal(topic, "metric:update", {
        entityType: update.entityType,
        entityId: update.entityId,
        // Echo-suppression: the client ignores deltas it originated, since its
        // optimistic update already accounts for them. Only include when known.
        ...(update.userId != null ? { userId: update.userId } : {}),
        [update.metricType]: update.metricValue,
      });
      signalsMetrics.signalsSent.inc();
      logger.debug(
        `Sent delta signal for ${update.entityType}:${update.entityId} - ${update.metricType}: ${update.metricValue}`,
      );
    } catch (err) {
      signalsMetrics.signalsFailed.inc();
      if ((err as { name?: unknown } | null)?.name === 'TimeoutError') signalsMetrics.signalsTimedOut.inc();
      this.logFailure(err, update);
      // Don't throw - signals shouldn't break processing
    }
  }

  /** One line per window: when the endpoint is down every send fails, and a line each floods the log. */
  private logFailure(err: unknown, update: CacheUpdate): void {
    this.failuresSinceLog++;
    const now = Date.now();
    if (now - this.lastFailureLogAt < FAILURE_LOG_WINDOW_MS) return;
    logger.error(
      { err, failures: this.failuresSinceLog, windowMs: FAILURE_LOG_WINDOW_MS },
      `Failed to send ${this.failuresSinceLog} delta signal(s); latest ${update.entityType}:${update.entityId}`,
    );
    this.failuresSinceLog = 0;
    this.lastFailureLogAt = now;
  }

  /**
   * Get service statistics
   */
  getStats() {
    return {
      isEnabled: this.signalsService.isEnabled(),
    };
  }
}

// Singleton instance
export const metricSignals = new MetricSignals();
