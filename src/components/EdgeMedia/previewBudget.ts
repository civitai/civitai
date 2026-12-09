// How many silent feed previews may play at once. Each playing preview holds a file fetch and a
// decoder; zoomed far out every card is in view and enough of them crash the tab. A flat cap would
// tax every device for the few that struggle, so the ceiling starts high and drops only for a
// device that shows trouble. A tab that crashes cannot report it, so a probe left in sessionStorage
// (cleared on a clean unload) tells the next load that the last one died.

export const DEFAULT_PREVIEW_CEILING = 24;
export const MIN_PREVIEW_CEILING = 4;
/** Above this many playing previews the crash probe is armed. */
export const PROBE_ARM_ABOVE = 8;
const LOW_END_CEILING = 8;
const STEP = 4;
const PROBE_STABLE_MS = 10_000;
const RECOVER_AFTER_MS = 24 * 60 * 60 * 1000;
const TROUBLE_COOLDOWN_MS = 10_000;
const CEILING_KEY = 'edgevideo-preview-ceiling';
const PROBE_KEY = 'edgevideo-preview-probe';

export type CeilingReason = 'hint' | 'probe' | 'trouble' | 'recover';

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

type Entry = { ratio: number; seq: number; grant: () => void; revoke: () => void };

export type PreviewBudgetDeps = {
  local?: KeyValueStore | null;
  session?: KeyValueStore | null;
  hints?: { cores?: number; memoryGb?: number };
  now?: () => number;
  log?: (message: string) => void;
};

// Storage can throw (private windows, blocked site data); the budget then runs on its defaults.
function safely<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

export class PreviewBudget {
  ceiling = DEFAULT_PREVIEW_CEILING;
  private readonly local: KeyValueStore | null;
  private readonly session: KeyValueStore | null;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly hintCeiling: number;
  // Map order is start order, so the last entry is the newest.
  private playing = new Map<symbol, Entry>();
  private waiting = new Map<symbol, Entry>();
  private seq = 0;
  private probeArmed = false;
  private probeSafeAbove = PROBE_ARM_ABOVE;
  private probeTimer: ReturnType<typeof setTimeout> | undefined;
  private lastTrouble = -Infinity;

  constructor(deps: PreviewBudgetDeps = {}) {
    this.local = deps.local ?? null;
    this.session = deps.session ?? null;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
    const { cores, memoryGb } = deps.hints ?? {};
    const lowEnd = (cores !== undefined && cores <= 4) || (memoryGb !== undefined && memoryGb <= 4);
    this.hintCeiling = lowEnd ? LOW_END_CEILING : DEFAULT_PREVIEW_CEILING;
    this.init();
  }

  private readStored(): { ceiling: number; updatedAt: number } | null {
    const raw = safely(() => this.local?.getItem(CEILING_KEY));
    if (!raw) return null;
    const parsed = safely(() => JSON.parse(raw)) as { ceiling?: unknown; updatedAt?: unknown };
    if (typeof parsed?.ceiling !== 'number' || typeof parsed.updatedAt !== 'number') return null;
    return { ceiling: parsed.ceiling, updatedAt: parsed.updatedAt };
  }

  private init() {
    const stored = this.readStored();
    const base = Math.max(
      MIN_PREVIEW_CEILING,
      Math.min(this.hintCeiling, stored?.ceiling ?? this.hintCeiling)
    );
    const probeLeft = safely(() => this.session?.getItem(PROBE_KEY)) != null;
    safely(() => this.session?.removeItem(PROBE_KEY));

    let next = base;
    let reason: CeilingReason | undefined;
    if (probeLeft) {
      next = Math.max(MIN_PREVIEW_CEILING, Math.floor(base / 2));
      reason = 'probe';
    } else if (
      stored &&
      stored.ceiling < this.hintCeiling &&
      this.now() - stored.updatedAt >= RECOVER_AFTER_MS
    ) {
      next = Math.min(this.hintCeiling, base + STEP);
      reason = 'recover';
    } else if (!stored && base !== DEFAULT_PREVIEW_CEILING) {
      this.ceiling = base;
      this.log(`ceiling ${DEFAULT_PREVIEW_CEILING} → ${base} (hint)`);
      return;
    }
    this.ceiling = base;
    if (reason) this.setCeiling(next, reason);
  }

  private setCeiling(next: number, reason: CeilingReason) {
    if (next === this.ceiling) return;
    this.log(`ceiling ${this.ceiling} → ${next} (${reason})`);
    this.ceiling = next;
    safely(() =>
      this.local?.setItem(CEILING_KEY, JSON.stringify({ ceiling: next, updatedAt: this.now() }))
    );
    this.enforce();
  }

  /** A device sign of struggling (decode error, starved playback, dropped frames): step down. */
  reportTrouble() {
    const t = this.now();
    if (t - this.lastTrouble < TROUBLE_COOLDOWN_MS) return;
    this.lastTrouble = t;
    this.setCeiling(Math.max(MIN_PREVIEW_CEILING, this.ceiling - STEP), 'trouble');
  }

  /**
   * Ask for one of the autoplay slots. `grant` runs when a slot is held (possibly at once);
   * `revoke` runs when the ceiling drops under a playing preview, which then waits for a slot
   * again. The returned function gives the slot, or the place in line, back.
   */
  request(ratio: number, grant: () => void, revoke: () => void): () => void {
    const id = Symbol('preview');
    this.waiting.set(id, { ratio, seq: this.seq++, grant, revoke });
    this.drain();
    return () => {
      this.waiting.delete(id);
      if (this.playing.delete(id)) this.drain();
      this.updateProbe();
    };
  }

  private drain() {
    while (this.playing.size < this.ceiling && this.waiting.size > 0) {
      // Most visible first; ties go to whoever has waited longest.
      let bestId: symbol | undefined;
      let best: Entry | undefined;
      for (const [id, w] of this.waiting) {
        if (!best || w.ratio > best.ratio || (w.ratio === best.ratio && w.seq < best.seq)) {
          bestId = id;
          best = w;
        }
      }
      this.waiting.delete(bestId!);
      this.playing.set(bestId!, best!);
      best!.grant();
    }
    this.updateProbe();
  }

  private enforce() {
    while (this.playing.size > this.ceiling) {
      const [id, entry] = [...this.playing].pop()!;
      this.playing.delete(id);
      this.waiting.set(id, { ...entry, seq: this.seq++ });
      entry.revoke();
    }
    this.drain();
  }

  private disarmProbe() {
    clearTimeout(this.probeTimer);
    if (!this.probeArmed) return;
    this.probeArmed = false;
    safely(() => this.session?.removeItem(PROBE_KEY));
  }

  private updateProbe() {
    const count = this.playing.size;
    if (count <= PROBE_ARM_ABOVE) {
      this.probeSafeAbove = PROBE_ARM_ABOVE;
      this.disarmProbe();
      return;
    }
    if (count <= this.probeSafeAbove && !this.probeArmed) return;
    // Armed (or arming) at this count: the probe stays until the count has held for a while.
    this.probeArmed = true;
    safely(() => this.session?.setItem(PROBE_KEY, JSON.stringify({ count, at: this.now() })));
    clearTimeout(this.probeTimer);
    this.probeTimer = setTimeout(() => {
      this.probeSafeAbove = this.playing.size;
      this.disarmProbe();
    }, PROBE_STABLE_MS);
  }

  /** The page is leaving or hidden cleanly: not a crash. */
  pageHidden() {
    this.probeSafeAbove = PROBE_ARM_ABOVE;
    this.disarmProbe();
  }

  pageShown() {
    this.updateProbe();
  }

  /** Tests only: forget every slot, timer and stored value, and start from `ceiling`. */
  resetForTest(ceiling = DEFAULT_PREVIEW_CEILING) {
    clearTimeout(this.probeTimer);
    this.playing.clear();
    this.waiting.clear();
    this.probeArmed = false;
    this.probeSafeAbove = PROBE_ARM_ABOVE;
    this.lastTrouble = -Infinity;
    safely(() => this.local?.removeItem(CEILING_KEY));
    safely(() => this.session?.removeItem(PROBE_KEY));
    this.ceiling = ceiling;
  }
}

const inBrowser = typeof window !== 'undefined';

export const previewBudget = new PreviewBudget({
  local: inBrowser ? safely(() => window.localStorage) : null,
  session: inBrowser ? safely(() => window.sessionStorage) : null,
  hints: inBrowser
    ? {
        cores: navigator.hardwareConcurrency,
        memoryGb: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      }
    : undefined,
  log: (message) => {
    if (process.env.NODE_ENV !== 'production') console.info(`[preview-budget] ${message}`);
  },
});

if (inBrowser) {
  window.addEventListener('pagehide', () => previewBudget.pageHidden());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') previewBudget.pageHidden();
    else previewBudget.pageShown();
  });
}
