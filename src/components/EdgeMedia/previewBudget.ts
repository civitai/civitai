// A tab that crashes cannot report it, so a probe left in sessionStorage (cleared on a clean
// unload) tells the next load that the last one died and the ceiling halves. That halved value
// also caps recovery, which lifts one step a day. Trouble lowers the ceiling under the cap, and a
// visible stable minute steps it back up within the session.

export const DEFAULT_PREVIEW_CEILING = 24;
export const MIN_PREVIEW_CEILING = 4;
export const PROBE_ARM_ABOVE = 8;
const LOW_END_CEILING = 8;
const STEP = 4;
const PROBE_STABLE_MS = 10_000;
const RECOVER_AFTER_MS = 24 * 60 * 60 * 1000;
const RECOVER_STABLE_MS = 60_000;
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
  private cap: number;
  private capAt: number;
  private hidden = false;
  private recoverTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: PreviewBudgetDeps = {}) {
    this.local = deps.local ?? null;
    this.session = deps.session ?? null;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
    const { cores, memoryGb } = deps.hints ?? {};
    const lowEnd = (cores !== undefined && cores <= 4) || (memoryGb !== undefined && memoryGb <= 4);
    this.hintCeiling = lowEnd ? LOW_END_CEILING : DEFAULT_PREVIEW_CEILING;
    this.cap = this.hintCeiling;
    this.capAt = this.now();
    this.init();
  }

  private readStored(): {
    ceiling: number;
    updatedAt: number;
    cap?: number;
    capAt?: number;
  } | null {
    const raw = safely(() => this.local?.getItem(CEILING_KEY));
    if (!raw) return null;
    const parsed = safely(() => JSON.parse(raw)) as {
      ceiling?: unknown;
      updatedAt?: unknown;
      cap?: unknown;
      capAt?: unknown;
    };
    if (typeof parsed?.ceiling !== 'number' || typeof parsed.updatedAt !== 'number') return null;
    // A value saved without a cap (as every value was before the cap existed) is uncapped.
    const capped = typeof parsed.cap === 'number' && typeof parsed.capAt === 'number';
    return {
      ceiling: parsed.ceiling,
      updatedAt: parsed.updatedAt,
      ...(capped ? { cap: parsed.cap as number, capAt: parsed.capAt as number } : {}),
    };
  }

  private init() {
    const stored = this.readStored();
    const clamp = (n: number) => Math.max(MIN_PREVIEW_CEILING, Math.min(this.hintCeiling, n));
    let capChanged = false;
    if (stored?.cap !== undefined && stored.capAt !== undefined) {
      this.cap = clamp(stored.cap);
      this.capAt = stored.capAt;
      if (this.cap < this.hintCeiling && this.now() - this.capAt >= RECOVER_AFTER_MS) {
        this.cap = clamp(this.cap + STEP);
        this.capAt = this.now();
        capChanged = true;
      }
    }
    // Trouble saved a day ago says nothing about now; only the crash cap outlives a day.
    const stale = !stored || this.now() - stored.updatedAt >= RECOVER_AFTER_MS;
    const base = stale ? this.cap : Math.min(this.cap, clamp(stored.ceiling));
    const probeLeft = safely(() => this.session?.getItem(PROBE_KEY)) != null;
    safely(() => this.session?.removeItem(PROBE_KEY));

    this.ceiling = base;
    if (probeLeft) {
      this.cap = Math.max(MIN_PREVIEW_CEILING, Math.floor(base / 2));
      this.capAt = this.now();
      this.setCeiling(this.cap, 'probe');
    } else if (capChanged) {
      this.save();
      this.log(`cap → ${this.cap} (recover)`);
    } else if (!stored && base !== DEFAULT_PREVIEW_CEILING) {
      this.log(`ceiling ${DEFAULT_PREVIEW_CEILING} → ${base} (hint)`);
    }
    this.scheduleRecovery();
  }

  private save() {
    const capped = this.cap < this.hintCeiling;
    safely(() =>
      this.local?.setItem(
        CEILING_KEY,
        JSON.stringify({
          ceiling: this.ceiling,
          updatedAt: this.now(),
          ...(capped ? { cap: this.cap, capAt: this.capAt } : {}),
        })
      )
    );
  }

  // Runs only while the page is visible, so time in a background tab never counts as stable.
  private scheduleRecovery() {
    clearTimeout(this.recoverTimer);
    this.recoverTimer = undefined;
    if (this.hidden || this.ceiling >= this.cap) return;
    this.recoverTimer = setTimeout(() => {
      this.setCeiling(Math.min(this.cap, this.ceiling + STEP), 'recover');
    }, RECOVER_STABLE_MS);
  }

  private setCeiling(next: number, reason: CeilingReason) {
    if (next === this.ceiling) return;
    this.log(`ceiling ${this.ceiling} → ${next} (${reason})`);
    this.ceiling = next;
    this.save();
    this.enforce();
    this.scheduleRecovery();
  }

  /**
   * Steps the ceiling down and saves it; reports within 10 s of the last one, or while the page
   * is hidden, are ignored.
   */
  reportTrouble() {
    if (this.hidden) return;
    const t = this.now();
    if (t - this.lastTrouble >= TROUBLE_COOLDOWN_MS) {
      this.lastTrouble = t;
      this.setCeiling(Math.max(MIN_PREVIEW_CEILING, this.ceiling - STEP), 'trouble');
    }
    // Any report, even one that changes nothing, means the last minute was not stable.
    this.scheduleRecovery();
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
    this.hidden = true;
    this.probeSafeAbove = PROBE_ARM_ABOVE;
    this.disarmProbe();
    this.scheduleRecovery();
  }

  pageShown() {
    this.hidden = false;
    this.updateProbe();
    this.scheduleRecovery();
  }

  /** Tests only: forget every slot, timer and stored value, and start from `ceiling`. */
  resetForTest(ceiling = DEFAULT_PREVIEW_CEILING) {
    clearTimeout(this.probeTimer);
    clearTimeout(this.recoverTimer);
    this.playing.clear();
    this.waiting.clear();
    this.probeArmed = false;
    this.probeSafeAbove = PROBE_ARM_ABOVE;
    this.lastTrouble = -Infinity;
    this.hidden = false;
    this.cap = this.hintCeiling;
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
  if (document.visibilityState === 'hidden') previewBudget.pageHidden();
  window.addEventListener('pagehide', () => previewBudget.pageHidden());
  window.addEventListener('pageshow', () => previewBudget.pageShown());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') previewBudget.pageHidden();
    else previewBudget.pageShown();
  });
}
