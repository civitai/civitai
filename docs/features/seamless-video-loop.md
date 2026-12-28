# Seamless video loop

In the image detail view (`/images/[imageId]`, the page and the dialog with the same URL), looping
videos play through a small WebCodecs player instead of `<video loop>`. The browser's loop seeks back
to the start after each pass, which leaves a gap: about 100 ms of silence and a held frame in Chrome
and Edge. The player puts sound and picture on one clock and schedules every pass back to back, so
the loop point has no gap.

Code: `src/components/EdgeMedia/seamless-loop/`, the audio worklet `src/workers/seamless-audio.worklet.ts`,
and the choice between player and element in `src/components/EdgeMedia/EdgeVideo.tsx`.

## Where it runs

`ImageDetail2` passes `seamlessLoopVideos` to `ImageDetailCarousel`, which sets `seamlessLoop` on its
videos. Nothing else asks for it: feeds, post pages and the bounty entry page (which renders the same
carousel without the prop) keep today's element.

What each page downloads:

- `EdgeVideo` loads the player component and its bar through `next/dynamic`, so pages without the
  detail carousel download none of the player.
- The carousel imports the engine, reader, renderer and bar module directly. The detail view and the
  bounty entry page download those whether the flag is on or off.
- Mediabunny's chunk and the player component load only with the flag on, once the active slide is a
  video.

A video gets the player when all of these hold, and today's `<video loop>` otherwise:

- the `seamlessVideoLoop` flag is on;
- the viewer hasn't turned on Native Video Controls;
- no sticker is being placed on the image, and its sticker timeline is closed;
- it is a CDN video (not a passthrough URL, YouTube or Vimeo) whose stored `metadata.size` is at most
  128 MiB (`SEAMLESS_LOOP_MAX_BYTES` in `ImageDetailCarousel.tsx`);
- the browser has `VideoDecoder`, `AudioDecoder` and `AudioWorkletNode`;
- this tab hasn't already fallen back in this session.

## How it plays

- **Reading.** One download from byte 0 into a buffer of the stored size (`sequential-reader.ts`),
  read by [Mediabunny](https://mediabunny.dev/) as a `CustomSource`. Mediabunny demuxes the MP4 or
  WebM and drives the browser's decoders.
  - A read more than 2 MiB past the download (an index at the end of the file, or a far seek) gets
    its own range request. Meanwhile the download pauses, then resumes from its last byte.
  - Later passes fetch nothing.
- **Memory.** Files stay in a page-wide registry (`input-registry.ts`) while their slide is mounted.
  A released file is kept until all the files in the registry, mounted ones included, pass 256 MiB;
  then the least recently used released files go. All released files go when the detail view closes.
- **Loop length** is the shorter track's end. Each pass starts exactly one loop length after the last,
  in whole audio samples.
- **Sound.** Decoded samples go to an AudioWorklet, which writes each one at its scheduled frame
  (`audio-schedule.ts`). Clips start muted unless the viewer unmuted before, as today. A clip decodes
  no audio until it is first unmuted; muting it again only silences it.
- **Picture.** Frames are drawn through WebGL 2 (`video-renderer.ts`). Each vsync shows the frame
  nearest the clock.
- **Controls.** One browser-style bar (`SeamlessControlBar.tsx`): seek, play/pause, volume, time,
  download and full screen. It hides after the mouse stops during playback.
- **Right-click.** An invisible `<video>` of the same file, the proxy, lies over the picture, so the
  browser's own video menu opens and its save and copy items act on the file. The proxy never plays.
  Menu items that would play, mute or change it are passed to the player or undone:
  - In Firefox the proxy sits in an error state, which greys out the menu's playback items.
  - In Safari, Show Controls pins the bar, and Full Screen does nothing.

Compared with today's element, there is no playback speed (changing it would change the pitch).
Frame items such as Firefox's Take Snapshot are greyed out. In Firefox, the menu's Mute and Full
Screen are greyed out too; the bar has both.

A slow download is not a failure. The player holds its clock and carries on when bytes arrive, as a
media element does. A download that fails three times in a row without bringing any bytes falls back
with reason `read`: about 1.5 s when offline, or 30 s per attempt when nothing arrives.

## Fallbacks

Each failure below puts today's `<video loop>` back at the position the player had reached. The tab
then keeps today's element for the rest of its session (`sessionStorage` key `seamless-loop-fallback`).

Each fallback is reported as the Faro event `seamless-loop-fallback`, with a `reason`. Reports come
only from browsers where Faro runs, which is the `faro` flag's cohort:

| `reason`       | When                                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `import`       | The player component's chunk or Mediabunny's failed to load                                                                                                   |
| `deadline`     | Loading Mediabunny and opening the file took over 10 s                                                                                                        |
| `eligibility`  | No WebGL 2; a codec the browser can't decode; other than one video track and at most one audio track; track ends more than a frame apart; a loop under 0.25 s |
| `read`         | The download failed (above). Any other `TypeError` or `AbortError` that stops the player is counted here too, such as a decoder refusing its configuration    |
| `size`         | The file's length didn't match its stored size                                                                                                                |
| `decode`       | An unrecognised file, a decoder error, a far read answered without a 206, or an `AudioContext` refused at the file's sample rate                              |
| `watchdog`     | No new frame for 3 s with the whole file downloaded                                                                                                           |
| `context-lost` | The browser dropped the WebGL context                                                                                                                         |
| `proxy-loaded` | Not a fallback: the CDN let Firefox's proxy load the file, so its menu's playback items are live again. Count it apart                                        |

Players that start are reported as `seamless-loop-start`, sampled at 0.1 within that cohort, with the
rate on each event.

## The flag, and turning it off

`seamlessVideoLoop` in `src/server/services/feature-flags.service.ts`: `availability: ['mod']`, Flipt
key `seamless-video-loop`. If Flipt can't answer, moderators get the player and everyone else gets
today's element.

To turn it off, turn the Flipt flag off:

- Page loads get today's element within about 70 s: Flipt's 60 s config poll plus its 10 s
  evaluation cache.
- Pages already open keep the player.
- There is no migration, and the only state is the per-tab fallback note above.

Locally, `FLIPT_LOCAL_OVERRIDES=seamless-video-loop=on` turns it on (`docs/dev/local-setup.md`).
