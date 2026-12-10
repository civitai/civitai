import { getSysRedis } from './redis';
import { within } from './redis-timeout';

/** How long one readiness ping may take before the probe answers not-ready and the next probe retries. */
export const READINESS_PING_TIMEOUT_MS = 500;
/** How long one gate may take: a gate is a database read, slower than a Redis ping. */
export const READINESS_GATE_TIMEOUT_MS = 5_000;

/** The listing check (`csam-report-listing-ready.ts`): the gate reads through "CsamReportListedImage". */
export const CSAM_REPORT_LISTING_GATE = 'csam-report-listing';

export interface Readiness {
  /** True once the system Redis has answered a ping and every gate has passed; it then stays true for the life of the process. */
  check(): Promise<boolean>;
  /** Supplies the probe for a gate named at creation. Until it is supplied, the gate fails. */
  provide(gate: string, probe: () => Promise<boolean>): void;
}

/** One condition that latches: retried until it passes once, then never run again; concurrent checks share a run. */
function latch(run: () => Promise<boolean>) {
  let passed = false;
  let inFlight: Promise<boolean> | undefined;
  return () => {
    if (passed) return Promise.resolve(true);
    inFlight ??= run()
      .then((ok) => (passed = ok))
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}

/**
 * Readiness that latches: not ready until the system Redis has answered one ping and each of `gates` has passed once,
 * then ready for good, so a later Redis or database blip never takes a serving pod out of rotation. A gate's probe
 * comes from `provide` (the server init), so this module never imports the database; a gate never provided fails.
 * A ping that outlives `timeoutMs`, or a gate that outlives `gateTimeoutMs`, is dropped so the next check retries.
 */
export function createReadiness({
  ping,
  timeoutMs = READINESS_PING_TIMEOUT_MS,
  gates = [],
  gateTimeoutMs = READINESS_GATE_TIMEOUT_MS,
}: {
  ping: () => Promise<unknown>;
  timeoutMs?: number;
  gates?: readonly string[];
  gateTimeoutMs?: number;
}): Readiness {
  const answered = (work: () => unknown, ms: number) =>
    within(Promise.resolve().then(work), ms).then(
      (value) => value,
      () => false
    );
  const probes = new Map<string, () => Promise<boolean>>();
  const conditions = [
    latch(() => answered(ping, timeoutMs).then((value) => value !== false)),
    ...gates.map((gate) =>
      latch(async () => {
        const probe = probes.get(gate);
        return probe ? (await answered(probe, gateTimeoutMs)) === true : false;
      })
    ),
  ];

  return {
    async check() {
      const results = await Promise.all(conditions.map((condition) => condition()));
      return results.every(Boolean);
    },
    provide(gate, probe) {
      if (!gates.includes(gate)) throw new Error(`readiness has no gate named ${gate}`);
      probes.set(gate, probe);
    },
  };
}

// Builds the system client on first use. The listing gate is provided by the server init (hooks.server.ts).
export const readiness = createReadiness({
  ping: () => (getSysRedis() as unknown as { ping: () => Promise<unknown> }).ping(),
  gates: [CSAM_REPORT_LISTING_GATE],
});
