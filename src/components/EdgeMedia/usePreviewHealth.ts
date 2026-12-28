import { useEffect, type RefObject } from 'react';
import { previewBudget } from '~/components/EdgeMedia/previewBudget';

const STARVED_AFTER_MS = 3_000;
const SAMPLE_EVERY_MS = 3_000;
const MIN_FRAMES_PER_SAMPLE = 30;
const DROPPED_RATIO = 0.4;
const MEDIA_ERR_DECODE = 3;

/**
 * While a preview is playing, tell the budget when this device cannot keep up: a decode error, a
 * stall with data already buffered (so not the network), or over 40% of frames dropped.
 *
 * Chrome counts every frame it decodes but does not paint as dropped, so a page that is not being
 * painted (a background tab, a minimised window) reports almost all of them dropped. Frames are
 * only judged over a sample the page was visible for the whole of.
 */
export function usePreviewHealth(
  videoRef: RefObject<HTMLVideoElement | null>,
  active: boolean,
  videoUrl: string
) {
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !active) return;

    // A missing, unsupported or corrupt file usually fails before its first frame; an overloaded
    // decoder fails mid-play. Playback progress is the proxy for telling them apart.
    const onError = () => {
      if (video.error?.code === MEDIA_ERR_DECODE && video.currentTime > 0) {
        previewBudget.reportTrouble();
      }
    };

    let starved: ReturnType<typeof setTimeout> | undefined;
    const clearStarved = () => clearTimeout(starved);
    const onWaiting = () => {
      clearStarved();
      starved = setTimeout(() => {
        const { buffered, currentTime, paused, readyState } = video;
        if (paused || readyState >= 3 || buffered.length === 0) return;
        const bufferedAhead = buffered.end(buffered.length - 1) - currentTime;
        if (bufferedAhead > 1) previewBudget.reportTrouble();
      }, STARVED_AFTER_MS);
    };

    // The counters cover the element's whole life; start from where they are now.
    const start = video.getVideoPlaybackQuality?.();
    let last = { total: start?.totalVideoFrames ?? 0, dropped: start?.droppedVideoFrames ?? 0 };
    let hiddenSinceLast = document.visibilityState === 'hidden';
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') hiddenSinceLast = true;
    };
    const sample = setInterval(() => {
      const q = video.getVideoPlaybackQuality?.();
      if (!q || video.paused) return;
      const total = q.totalVideoFrames - last.total;
      const dropped = q.droppedVideoFrames - last.dropped;
      last = { total: q.totalVideoFrames, dropped: q.droppedVideoFrames };
      const unseen = hiddenSinceLast || document.visibilityState === 'hidden';
      hiddenSinceLast = document.visibilityState === 'hidden';
      if (unseen) return;
      if (total >= MIN_FRAMES_PER_SAMPLE && dropped / total > DROPPED_RATIO) {
        previewBudget.reportTrouble();
      }
    }, SAMPLE_EVERY_MS);

    document.addEventListener('visibilitychange', onVisibility);
    video.addEventListener('error', onError);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('stalled', onWaiting);
    video.addEventListener('playing', clearStarved);
    video.addEventListener('timeupdate', clearStarved);
    video.addEventListener('pause', clearStarved);
    return () => {
      clearStarved();
      clearInterval(sample);
      document.removeEventListener('visibilitychange', onVisibility);
      video.removeEventListener('error', onError);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('stalled', onWaiting);
      video.removeEventListener('playing', clearStarved);
      video.removeEventListener('timeupdate', clearStarved);
      video.removeEventListener('pause', clearStarved);
    };
  }, [videoRef, active, videoUrl]);
}
