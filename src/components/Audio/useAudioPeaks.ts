import pLimit from 'p-limit';
import type { RefObject } from 'react';
import { useEffect, useRef, useState } from 'react';
import { resamplePeaks } from '~/components/Audio/resample-peaks';
import { computeWaveformPeaks } from '~/utils/audio-player';

// Each decode fetches the whole file and holds the decoded buffer in memory; a page with many
// tracks would otherwise start all of them at once.
const decodeLimit = pLimit(2);

// Remounting a card (pagination, scrolling in and out) must not download and decode again.
const peaksCache = new Map<string, number[] | null>();
// Audio whose stored peaks were asked for and not there: it is decoded, once `enabled` allows.
const storedMissing = new Set<string>();

let cachedAudioContext: AudioContext | null = null;
function getAudioContext() {
  if (cachedAudioContext) return cachedAudioContext;
  const Ctx =
    (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  cachedAudioContext = new Ctx();
  return cachedAudioContext;
}

async function decodePeaks(
  src: string,
  buckets: number,
  signal: AbortSignal
): Promise<number[] | null> {
  // Still waiting for a slot when the caller went away.
  signal.throwIfAborted();
  const ctx = getAudioContext();
  if (!ctx) return null;
  const response = await fetch(src, { signal });
  if (!response.ok) return null;
  const arrayBuffer = await response.arrayBuffer();
  // decodeAudioData detaches the ArrayBuffer in Safari, so clone before.
  const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  return computeWaveformPeaks(decoded.getChannelData(0), buckets);
}

/** Stored levels on the 0-1 scale a decode gives: the loudest one is 1. */
function scalePeaks(levels: number[]) {
  const max = Math.max(...levels, 1);
  return levels.map((level) => level / max);
}

/**
 * The waveform peaks of the audio at `src`, once the element behind `containerRef` first comes near
 * the viewport. `loadStored`, when given, is asked first for levels already measured (at least
 * `buckets` of them, reduced to `buckets`); without them the audio is decoded in the browser once `enabled` (default true) has been
 * true for it. Null while loading and whenever the audio cannot be fetched or decoded (CORS, codec,
 * no AudioContext), so callers draw a fallback instead. The download is cancelled on unmount and
 * when `src` changes.
 */
export function useAudioPeaks(
  src: string,
  buckets: number,
  containerRef: RefObject<HTMLElement | null>,
  {
    enabled = true,
    loadStored,
  }: { enabled?: boolean; loadStored?: (signal: AbortSignal) => Promise<number[]> } = {}
) {
  // Read when the load starts: a new function each render must not restart it.
  const loadStoredRef = useRef(loadStored);
  loadStoredRef.current = loadStored;
  const hasStored = !!loadStored;
  const key = `${buckets}:${src}`;
  const [peaks, setPeaks] = useState<number[] | null>(() => peaksCache.get(key) ?? null);
  const [hasBeenVisible, setHasBeenVisible] = useState(() => peaksCache.has(key));
  // Once enabled for this audio, a decode keeps going when `enabled` turns off again.
  const [enabledKey, setEnabledKey] = useState(enabled ? key : null);
  if (enabled && enabledKey !== key) setEnabledKey(key);
  const allowed = enabledKey === key;

  useEffect(() => {
    if (hasBeenVisible) return;
    const node = containerRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setHasBeenVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setHasBeenVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasBeenVisible, containerRef]);

  useEffect(() => {
    if (!hasBeenVisible) return;
    if (peaksCache.has(key)) {
      setPeaks(peaksCache.get(key) ?? null);
      return;
    }
    setPeaks(null);
    const load = hasStored && !storedMissing.has(key) ? loadStoredRef.current : undefined;
    if (!load && !allowed) return;
    const controller = new AbortController();
    const { signal } = controller;
    const run = async (): Promise<number[] | null | undefined> => {
      if (load) {
        const stored = await load(signal).catch(() => []);
        signal.throwIfAborted();
        // Stored at a finer resolution than most waveforms draw: reduced to theirs.
        if (stored.length >= buckets) return scalePeaks(resamplePeaks(stored, buckets));
        storedMissing.add(key);
        // Not allowed to decode yet: this effect runs again when it is.
        if (!allowed) return undefined;
      }
      return decodeLimit(() => decodePeaks(src, buckets, signal));
    };
    run()
      .then((p) => {
        if (p === undefined) return;
        peaksCache.set(key, p);
        if (!signal.aborted) setPeaks(p);
      })
      .catch(() => {
        // A cancelled download is not a failed one: the next mount tries again.
        if (signal.aborted) return;
        peaksCache.set(key, null);
        setPeaks(null);
      });
    return () => controller.abort();
  }, [key, src, buckets, hasBeenVisible, allowed, hasStored]);

  return peaks;
}
