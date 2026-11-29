# Plan: seamless looping for videos on `/images`

**Status:** v6.10, built and committed on the fork's `seamless-video-loop` branch, no PR yet (v6.3 plus
what the build changed: see "Built" below; v6.5 adds the macOS Safari hand check; v6.6 the
whole-playback check in the local app, and the worklet fix it led to; v6.7 the acceptance runs in
Chrome, Edge and Firefox, the five defects they found and fixed, and three open items for the
requester: Measurements, Acceptance runs; v6.8 the requester's decisions on those three, built and
measured, and a frame-size limit for Firefox that the measurements led to: Acceptance runs, The
requester's decisions; v6.9 the picture drawn through WebGL with each frame picked at its vsync, so
a 60 fps clip shows 99.4–99.5% of its frames in Chrome, Edge and Firefox, replacing v6.8's Firefox software
decoding and frame-size limit: Acceptance runs, WebGL and 60 fps; v6.10 the requester's hand checks in
Edge and macOS Safari, Safari's menu Show Controls made to pin the bar and its Full Screen to do
nothing, and v6.9's Chrome unmute hold resolved, as it no longer occurs on Chrome 158: Acceptance runs,
The video menu in Safari, WebGL and 60 fps). The plan review passed on v3
(6 of 6 lanes thumbs up, round 3), confirmed v5.1–v5.3, and passed v6.1: reuse, simplest, intent,
scale and safety thumbs up; rollout unchanged since its v5.2 thumbs up, as v6 doesn't touch how it
ships. v6 changes the design in three places:

- audio leaves through an AudioWorklet instead of one `AudioBufferSourceNode` per decoded frame, after a
  whole-playback check found Chrome garbling render quanta (Measurements);
- in Firefox the menu's Play/Pause, Mute, Speed, Show Controls and Full Screen are greyed out;
- every player clip gets a control bar modelled on the browser's own, with a seek bar.

The defect that blocked merge is fixed (Measurements: Found and fixed). · **Date:** 2026-11-29 ·
review-for: no task yet

A looping video in the image detail view, at `/images/[imageId]` (the page, and the dialog with the same
URL opened from a post or feed), leaves a silence and a visible hitch every time it wraps. This plan
replaces the browser's loop there with a small WebCodecs player (built on Mediabunny). The player
schedules every audio sample and video frame on one clock, and falls back to today's `<video loop>`
wherever it can't run.

## What was asked

The requester's words, verbatim, from the Claude Code session of 2026-11-19 where this was scoped:

- "I will be asking to add a change to video playback on individual posts so that when it is set to
  loop, the visual and audio feedback is seamless. Right now, in common browsers, the HTML 5 video
  playback causes about a 100ms delay between the end of a clip and looping to its start after
  finishing."
- "the audio being seamless is arguably more important. A dropped frame is perceptually smaller because
  the last frame remains on screen, but dropped audio becomes a complete silence."
- On combining Web Audio sound with the `<video>` picture: "no, drift is unacceptable."
- On MSE: "maybe, but it needs to support mp4 and webm."
- "fixing the CDN is out of scope unless the repo mentions where it is and whether it can be modified."
- "check if using cors is possible or acceptable under the repo rules and conventions."
- After trying the measurement page: "the routing through web audio was an improvement, but the video
  and audio seam is still slightly noticeable without having to look for it."
- "two elements creates some very buggy behavior with the video player where the controls of first loop
  are leftover behind the video of the second loop without the ability to clearly use the controls so
  this method is probably out."
- On the author's proposal, which began "Opt-in and gated. A separate player behind a feature flag, used
  only for clips of 30 seconds or less with the custom controls (post page and image detail)": "One
  push back on the opt-in and gated: I dont think the 30 seconds or less is a necessary constraint.
  everything else looks good at this stage."
- Answers to the plan's questions:
  1. "I think I need to re-specify that the target location of this player is for urls that are
     /images. for instance https://civitai.com/images/148873564 i.e. the place where a user actually
     views a video. If /images is the detail view you mentioned, that is the only target, not the
     /posts pages. They should start muted and clip length should not be a factor."
  2. "same notes as 1, but defaulting to browser controls for viewers with native video controls
     setting."
  3. "out of scope, these changes should have no negative impact on non-looping clips"
  4. "I have a mac laptop, just let me know what I need to do when the time comes."
  5. "default, though we can use the seamless-video-loop branch i created in the forked repo instead
     of main per the contributions section of the repo readme (unless the ai instructions override
     this pattern)"
  6. "opt in via the prop"
  7. "lets use 128 MiB and the reviewer of the PR can push back if they want it higher, lower, or no
     limit (capped by the file upload limit itself)."
  8. "default"
- Follow-up answers: "1. do not override the remembered unmute. 2. keep the current heuristic, lets
  avoid changing current behaviors where possible. 3. your reading is correct, not made to loop
  cleanly was what i was intending"
- On the listed behaviour changes and start-up: "1. can we switch the player to have the video menu
  instead of the image one? 2. those are decent bars, any better performance than the original native
  player is acceptable, and anything worse should not exceed .5 seconds."
- On v5.3's listed changes: "1. Greyed out snapshot feature is acceptable. 2. speed settings as you
  describe is acceptable."
- The requester's hand check of the measurement page: "right clicking in chrome shows "loop", "open
  video in new tab", "save video as", "copy video address" and "cast...". Frame and picture related
  options and the "show all controls" options are greyed out, but I do not see a play/pause control in
  either the menu or as buttons on the video player in the page at the url you provided." and "firefox
  works as expected"
- On v5.4's three changes: "1. acceptable 2. Clicking the video to pause and resume is acceptable, the
  option to pause/play from the menu should ideally be greyed-out, unclickable, or removed. 3. decision
  2 goes for "Show controls" too, but we do need a fullscreen button and a seek button still. The more
  similar it can look to the native interface, the better."

- On v6's two open points, chosen from options: Firefox greying out Mute and Full Screen too,
  "Acceptable"; the controls on clips of 30 s or less, "Browser-style bar", which hides after the
  mouse stops.

- The requester's hand check of v6.2: ""copy video address" works, the other 2 do not in the latest link
  on chrome."; "If you go to another tab and let the video play, the sound continues as expected, but when
  you return the video fast-forwards until it reaches the correct spot rather than already being at the
  proper frame. The longer you are not viewing it, the longer the fast-forward takes and it preserves
  whole loops in the fast forward."; "the control bar is suitable for the functions it has currently, I
  would just add a download button as well and say it is good enough at that point."

- The requester's hand check of the local app (v6.4): "Chrome: the video is not autoplaying when
  opening the page, clicking fullscreen or closing fullscreen when paused plays the video. Firefox:
  clicking fullscreen or closing fullscreen when paused plays the video. Everything else looks good on
  my end"; on the full-screen behaviour, which today's element shares, chosen from options: "Leave it".
- The requester's hand check in macOS Safari (v6.5; version not recorded), on the local app reached
  through an SSH tunnel to the Mac's `localhost`, since WebCodecs needs a secure context: "all manual
  tests cofirmed on safari". The checklist: the player engages; the loop is seamless in picture and
  sound, with unmute and volume; the video menu's items; one download of the file in the Network tab,
  also after a menu item; the bar's seek, download and full screen; and a hidden tab that returns at
  the right frame.
- On iOS Safari (v6.7): "We can skip iOS Safari because I do not have a device to test that."
- On v6.7's three open items (v6.8). Making the audio context at start-up: "what would be the
  additional startup cost? If ti's only 100-150ms at startup, it'd be better to have it then than
  when the sound is actually toggled." The rate-limited picture clock: "a few ms is below perception,
  so lets do this change". Software decoding in Firefox: "lower latency is generally always better if
  it doesn't significantly cost more resources".
- On Firefox's decoding (v6.9): "why does the decode in firefox perform so poorly? Is this something
  we can fix or work around on our end or is it just a limitation of firefox?"; then "im open to
  looking at webgl, but the fallback should just be the orginal html 5 rather than an intermediate
  canvas layer, that overcomplicates things. Let's investigate the frame rate issue. 60fps is a
  required baseline".
- The requester's hand checks (v6.10): "Edge tests verified by hand." In Safari: "right click shows
  "show controls" which when clicked does nothing"; "right click shows "fullscreen" which opens a
  fullscreen viewer and you can hear the audio but the video is just a black screen. Using the
  fullscreen button on the player works correctly."; "everything else on safari appears fine". On
  what the two items should do, chosen from options: for Full Screen, "Player full screen" (the
  player filling the screen as the bar's button does); for Show Controls, "Have it keep the control
  bar without hiding it unless the user clicks the right click menu item to hide controls (if this
  is possible, otherwise do the recommended approach)". On the build: "the safari right click menu
  opens fullscreen but you cannot pause unless you exit fullscreen. Show controls works as expected.
  Lets just have the menu item leave full screen instead to not over-complicate things". Then: "the
  cancelled fullscreen is very noticeable in safari on a mac. Are there any alternatives to block
  clicking it at all or greying it out?" On the item doing nothing: "works as expected on safari".

## Decisions

| Topic              | Decision                                                                                 | What the plan does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Surface            | Only `/images`                                                                           | The player runs only in the image detail view: the `/images/[imageId]` page and the dialog opened from a post or feed (`image-detail.dialog.ts:54` gives it the URL `/images/${imageId}`). Both render `ImageDetailCarousel`. Post pages, feeds and every other `EdgeVideo` user are untouched                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Mute               | Respect the remembered choice                                                            | Clips start muted, as today's default does. A viewer who unmuted in the detail view (`detailView_defaultMuted`, `ImageDetailCarousel.tsx:331-335`) starts unmuted, as today. If the page isn't allowed to play sound yet, that start does what today's element does: the play button shows (measured for both)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Length             | Clip length doesn't decide whether the player runs                                       | Any eligible clip gets the player                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Controls           | Fullscreen and seek, looking as close to the browser's own controls as possible          | Every player clip gets one control bar modelled on the browser's video controls: a full-width seek bar, play/pause, mute with a volume slider, elapsed and total time, download, and full screen (download asked for with v6.2's hand check). It hides after a still mouse during playback and shows while paused, or while pinned from the menu's Show Controls (v6.10). "Native Video Controls" viewers keep today's `<video>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Right-click        | The video menu; Play/Pause and Show controls greyed out, unclickable or removed          | An invisible `<video>` of the same file lies over the picture (the proxy, Design), so right-clicking opens the browser's own video menu. "Save video as", "Copy video address" and "Open video in new tab" are expected to act on the real file (checked by hand in Chrome, Firefox and macOS Safari). In Firefox the proxy sits in the media error state, where Firefox greys out Play/Pause, Mute, Speed, Show Controls and Full Screen (its menu code). Chrome's menu has no Play/Pause item and greys out Show all controls (hand check). Safari's can't grey out Show Controls or Full Screen: Show Controls pins the bar until Hide Controls, and Full Screen does nothing (v6.10). Today's click (play/pause) and drag-to-add go through the proxy too                                                                                                                                                                                                               |
| What still changes | Listed for the requester                                                                 | (1) Playback speed is gone from the controls and from Firefox's menu, because a change of speed would change the audio's pitch. Accepted. (2) Frame items are greyed out: Firefox's "Take Snapshot" and Chrome's frame items. Accepted. (3) The menu's Play/Pause and Show controls are greyed out (Firefox) or absent and greyed out (Chrome). Asked for. In Firefox the same error state also greys out Mute and Full Screen, which work today; the bar has both. Accepted. (4) v6 reads "we do need a fullscreen button and a seek button still. The more similar it can look to the native interface, the better" as replacing today's always-visible round-button strip on clips of 30 s or less with the browser-style bar, which hides after a still mouse. The earlier answer was "keep the current heuristic". The requester chose the browser-style bar. (5) Start-up, next row. A viewer who wants today's behaviour exactly can turn on "Native Video Controls" |
| Start-up           | Requester's bar: any improvement on native is fine; anything worse must not exceed 0.5 s | Met in every condition of the production acceptance runs (v6.7) in Chrome, Edge and Firefox: the largest shortfall is +225 ms to playing (Firefox, unmuted, chunk loaded, fast link), and from a cold page the player is 0.4–1.2 s ahead of today's element. The muted rows, rerun on v6.8 with the audio context made at start-up, are as before within run-to-run noise: the largest shortfall +47 ms (Edge, chunk loaded, fast link)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Unmute             | Make the audio context at start-up, not in the unmute's click (v6.8)                     | A muted start whose file has sound makes its context, suspended, just before its clock starts. There it costs 10–33 ms in Chrome and Edge and 4–12 ms in Firefox: the page's sound library has already made the costly first context of the page. The click no longer holds the picture in Chrome and Edge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Picture clock      | Rate-limited corrections: "a few ms is below perception" (v6.8)                          | The picture runs at real-time speed and closes any gap to the audio clock's estimate at no more than 5% of real time; a gap over 0.25 s, or the context suspending or resuming, re-anchors it. Sync was unchanged in Chrome and Edge and came inside the window in Firefox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Drawing            | WebGL; without it, today's element, not another canvas (v6.9)                            | The picture is drawn through WebGL 2, which keeps a hardware-decoded frame on the GPU. A browser without WebGL 2, or one that loses the context, gets today's `<video loop>`. This replaces v6.8's software decoding and frame-size limit in Firefox                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Frame rate         | 60 fps is a required baseline (v6.9)                                                     | Each vsync shows the frame nearest it on the clock, not the one due when the callback runs. A 1080p60 clip showed 99.4–99.5% of its frames over 40 s in Chrome, Edge and Firefox; today's element showed 93–96% in Chrome and Edge                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Content            | Uploads that don't loop cleanly are out of scope                                         | The player plays the file up to its shorter track's end. Files whose track ends differ by more than one video frame keep `<video loop>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Safari             | The requester's Mac; iOS skipped                                                         | macOS Safari passed the requester's hand checks (v6.5, and v6.10 with the menu's Show Controls and Full Screen as built). iOS Safari is not checked: the requester has no device (v6.7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Branch             | The fork's `seamless-video-loop` branch                                                  | The PR goes from it to `civitai/civitai` `main`, per the README's contribution steps (`README.md:195-206`). #8486: whichever merges second rebases                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Opt-in             | The `seamlessLoop` prop                                                                  | Set only by `ImageDetailCarousel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Budget             | 128 MiB, from the stored `metadata.size`                                                 | Open to the reviewer; the post-video upload cap is 750 MB (`constants.ts:334`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Signal             | The PR author reads it                                                                   | After asking the owners to widen Faro's cohort for release day; otherwise the reading is stated as moderators only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Measurements

**Method.** A measurement page outside this repo plays one clip through each strategy, in real browser
windows with output muted (Chrome 157, Edge 157, Firefox 160.0; Windows 10; 2026-11-19). An
AudioWorklet taps the audio and gives three readings per loop point:

- **Silence:** every run of near-silence (peak below 1e-4 for at least 1 ms) after audio is first heard.
- **Relative continuity:** the played audio around the loop point is compared with an independent decode
  of the clip (`decodeAudioData`). It reports how many samples sit between the end of the clip and its
  start as played: 0 is continuous, positive a gap, negative an overlap.
  - Each reading uses the loudest 50 ms near each side of the seam.
  - A decoder that trims a few more samples than the audio track's true end shifts every reading by
    that shortfall, which is subtracted: 16 samples in Chrome and Edge, 0 in Firefox.
- **Absolute position** (the WebCodecs player only, whose pass starts are exact): where the clip's start
  actually played, against where that pass was scheduled. An error that shifts every pass alike cancels
  out of the relative reading but not out of this one.
- **Whole playback** (added in v6): every 0.8 s the meter's last 0.8 s is compared sample by sample with
  the reference at its scheduled position, so a fault anywhere shows, not only at a loop point. A window
  counts as bad if any sample is off by more than 1e-3.

Video is timed as how long the last frame before the loop point stays on screen, against the run's
normal frame time (33/50 ms at 24 fps on 60 Hz). Bytes were counted by the local server.

**Positive controls.**

- A tone with a known 5 ms dropout every 3 s: silence `[5, 5]` in Chrome and Firefox.
- Seeking to 0 on `ended`: 21–24 ms (Chrome) and 59–72 ms (Firefox).
- The player told to start each pass 1024 samples late: relative +1024, absolute 0, silence 21.5 ms.
- The same player told to start each pass 1024 samples early: relative −1024, while the silence meter
  saw nothing.
- The player told to skip the priming trim: relative 0, **absolute +1024**, in Chrome and Firefox.

**Clip.** 11.96 s, H.264 High 768×1152 at 24 fps, AAC-LC 48 kHz stereo. Both tracks are exactly
11.958333 s, with the 1024-sample AAC priming marked by an edit list. A WebM copy (VP9 + Opus) was made
from it.

### Loop points

Silence was measured at every loop point; the count in brackets is how many. Continuity was added
later and covers the last 2 loop points of each cell that shows it.

| Strategy                               | Chrome MP4                   | Edge MP4        | Firefox MP4              | Chrome WebM | Firefox WebM         |
| -------------------------------------- | ---------------------------- | --------------- | ------------------------ | ----------- | -------------------- |
| Native `<video loop>`, normal output   | 102 ms (5); +4880            | 102 ms (3)      | 9.4 ms (2); −31¹         | 112 ms (3)  | 7.5 ms (3)           |
| Native, audio routed through Web Audio | 21–24 ms (5); +976, +1104    | —               | —                        | —           | —                    |
| MSE, the same clip re-appended         | none (5); 0²                 | none (3)²       | **21.3 ms (5); −1, −2**³ | none (3)    | fails⁴               |
| **WebCodecs player (this plan)**       | **none (11); 0, absolute 0** | **none (5); 0** | **none (5); 0**          | none (3)    | none in 3 of 5 runs⁵ |

Last-frame hold at the loop point: native 83 ms in Chrome and Edge. Every gap-free strategy stayed within
its run's normal frame time.

1. Firefox cuts the clip's end short and fills about 9.4 ms with near-silence.
2. Only with a workaround that relies on Chrome trimming overlapping audio frames, which the spec
   doesn't require. Without it: 9.85 ms per loop (headless Chrome, 2 loop points).
3. The timeline stays intact but one AAC frame of real audio is replaced by silence: a dropout. Firefox
   ignores the AAC edit list inside MSE. Three packet and append-window variants all gave 21.3 ms.
4. `InvalidStateError` on the second pass.
5. In 2 of 5 runs the video stopped drawing (at about 7.5 s and 15.9 s) while the audio continued.
   Both runs predate the watchdog, and neither was on MP4.

**The real upload** (28.2 MB, 9.4 s, about 24 Mbit/s, AAC 32 kHz, `moov` at the end; audio 8.7 ms
shorter than video and opening with 38.8 ms of silence):

- **The player:** relative continuity 0 at 28 loop points across Chrome, Edge and Firefox, and absolute
  0 at the 16 where it was measured. The silence meter still reports 38.8 ms, the file's own.
- **Native loops:** Chrome reads +4608 (96 ms; +5376 once). Firefox reads +416, which is exactly the
  8.7 ms its audio is shorter than its video.

### Whole playback: Chrome garbles audio sources started during playback

The loop-point readings above came from an output with one `AudioBufferSourceNode` per decoded frame.
The whole-playback check found that in Chrome this output is wrong in places away from the loop points:

- **The player, one source per frame:** in Chrome, 10–18 bad windows of 35–45 in each of 6 runs, with
  and without a seek. Firefox: 0 in 3 of 3 runs.
- **What the bad stretches are:** each starts on a render-quantum boundary and lasts 2–7 quanta
  (250–900 samples). The added sound is up to 26 times louder than the audio it replaces, with a peak
  difference up to 1.0 of full scale: a click.
- **Not the meter:** a second, independent meter on the same bus recorded exactly the same samples
  (2 runs on the merged-source output, 0 windows differ; it has stayed in agreement on every run since).
- **Not the decoder:** every decoded frame matched the reference before it was scheduled (0 of 1,747,
  2 runs). Three separate decodes matched each other and `decodeAudioData` exactly, and rendering the
  decoded frames offline one source per frame was exact (1 run per browser).
- **What triggers it** (an audio-only page, Chrome, 29 windows a run):

| Output                                                         | Bad windows      |
| -------------------------------------------------------------- | ---------------- |
| One source per frame, each started 1.5 s ahead during playback | 7, 2, 3 (3 runs) |
| The same 1,122 sources, all started before playback            | 0 (1 run)        |
| One source per pass                                            | 0 (2 runs)       |
| Frames merged into 0.5 s sources                               | 0 in 4 runs      |
| Merged 0.5 s sources, with video decoding alongside            | 1, 0 (2 runs)    |
| An AudioWorklet that writes each sample at its frame           | 0 in 4 runs      |

Merged sources were not enough in the player either: 7–14 bad windows in 9 of 9 Chrome runs; Firefox 0
in 2 of 2.

- **The fix: an AudioWorklet output.** The page posts decoded samples to a worklet, which writes each
  sample at its context frame; no source starts at all. In the player it was clean in every run: 0 bad
  windows in 4 Chrome runs (2 with a seek) and 2 Firefox runs, over 28–36 s of audio each.
- **Positive control:** the same build with the old output (`aout=nodes`, merged 0.5 s sources) read
  14 bad windows of 45, while its loop-point readings were still 0/0. The loop-point check alone had missed the clicks, so
  the loop-point results above hold at the loop points only.

On the worklet output, the loop points read again: continuity and absolute 0 at 3 loop points in each
of 6 runs. The controls read as before: ±1024 for the seam offset, and absolute +1024 for the skipped
priming trim.

**Seeking** (scripted, to 2.5 s before the end, with sound, on the worklet output; 2 Chrome runs and
1 Firefox):

- the 3 loop points after the seek read 0/0 in every run, and the whole-playback check found no bad
  window (3 more runs);
- the only silence is the seek's own, 50 ms in each;
- playback resumed 296–398 ms after the seek, whether it waited for 0.3 s or 0.8 s of queued audio,
  so the wait is elsewhere (most likely video decoding forward from the previous keyframe; not
  measured).

On the real upload (32 kHz audio, local copy at full speed; 4 Chrome runs, 1 Firefox), the rest of the
pass after a seek differs from a decode from the start by at most 0.015 (about −36 dB), whether the
decoder warms up for 50 ms or two frames. Later passes are exact.

**Why: the upload's AAC uses noise substitution (PNS).** The decoder fills PNS bands with random noise,
and a decoder started mid-stream draws different noise from one started at packet 0 for as long as it
runs. By design both are the same sound: noise of the band's coded energy. Measured with FFmpeg's AAC
decoder (PyAV), a decode started a quarter and half of the way in against one started at packet 0:

| Audio                                  | Mid-stream decode against the from-start one      |
| -------------------------------------- | ------------------------------------------------- |
| The 32 kHz upload                      | differs to the end of the file, up to 0.045       |
| The 48 kHz test clip                   | exact from the first frame after the pre-roll     |
| The upload's audio re-encoded, PNS off | exact (control)                                   |
| The upload's audio re-encoded, PNS on  | differs to the end, up to 0.15 (positive control) |

On the upload, 99.9% of the difference's energy is above 4 kHz, where the PNS bands are. So a pass that
starts after an unmute or a seek can't be judged against the from-start decode. The whole-playback check
compares it with a decode started where the player's starts (Tests). On the fixed build every such pass
matched sample for sample: 155 passes in 44 runs, 136 on the upload (up to 0.033 from the from-start
decode) and 19 on the 48 kHz clip (0 from it).

Over the 25 Mbit/s link (1 Chrome run), a seek 3 s in, far beyond the download, resumed after 6.2 s:
its reads were nine 512 KB side reads, each sharing the link with the main download, for a file of
about 24 Mbit/s. That run also had one 2.7 ms silence during a stall.

**Found and fixed: Chrome repeats a quantum's `currentFrame`.** On the real upload in Chrome, 4 of 20
bench runs that included a seek had 1–3 render quanta (128 samples, each starting on a quantum boundary)
of wrong audio, with differences of 0.1–0.69; two were near-silence. The whole-playback check in the
local app (below) found the same, 8 single quanta in 5 of 17 runs, and a meter that reports its own
frame counter showed the cause:

- Every wrong quantum the counter check could see came with it: 3 of 3 in ordinary runs, and 22 of 22
  under graph contention (below). The worklets' `currentFrame` repeated the previous quantum's value
  and then skipped ahead, and the player rendered the previous quantum's audio again in this one's
  place. With the meter placing what it records by its own count, 17 of the 22 are an exact repeat of
  the quantum before (difference 0).
- The meters had filed that quantum under the repeated frame, leaving the real one's slot holding
  audio from one turn of the ring earlier. That is why both meters agreed, and why some read as
  near-silence.
- Not a late chunk: the chunk covering each one had reached the worklet about 1 s earlier, and the
  starvation count stayed 0.
- Contention for the audio graph raises it sharply: with the page connecting and disconnecting a spare
  node every 2 ms, the counter repeated 16–24 times a run instead of about 0.4 times, and the unfixed
  player played 6 and 16 wrong stretches in 2 runs.
- It isn't specific to 32 kHz: the fixed build's 48 kHz runs saw the counter repeat 6 times in 3 runs.

**The fix:** the worklet keeps its own frame clock. Each quantum starts at the later of `currentFrame`
and one quantum after the previous start, since frames only move forward. On the fixed build
(development build, Chrome, the local app), every run was clean. Clean means every sample matched its
reference at its scheduled position within 1e-3, and the only silences were the file's own (a 39 ms
quiet stretch near the upload's end) and each seek's own:

| Cell                                     | Runs | Clean | Audio checked | Counter repeats during the capture |
| ---------------------------------------- | ---- | ----- | ------------- | ---------------------------------- |
| 32 kHz upload, 3 seeks (the merge gate)  | 30   | 30    | 1,294 s       | 15, in 10 runs                     |
| 32 kHz upload, 3 seeks, graph contention | 3    | 3     | 133 s         | about 70                           |
| 32 kHz upload, no seek                   | 4    | 4     | 189 s         | 0                                  |
| 48 kHz clip, 3 seeks                     | 4    | 4     | 186 s         | 0                                  |
| 48 kHz clip, no seek                     | 3    | 3     | 142 s         | 6, in 3 runs                       |

One forward skip of three quanta, at the moment of a seek, fell inside that seek's own silence.

### Start-up, unmute and autoplay

These runs use the reader the plan specifies: one sequential download, started before the Mediabunny
chunk loads. Native players stream the same URL. All figures are median ms to the first frame, with
time to playing in brackets.

**On the worklet output (v6),** the bar's three worst conditions again, native and player paired in
one session, 3 runs each:

| Case                             | Chrome native | Chrome player | Firefox native | Firefox player |
| -------------------------------- | ------------- | ------------- | -------------- | -------------- |
| Muted, cold chunk, real CDN      | 334 (336)     | 480 (476)     | 409 (410)      | 560 (602)      |
| Unmuted, 25 Mbit/s, chunk loaded | 416 (527)     | 383 (432)     | 479 (480)      | 299 (444)      |
| Unmuted, cold chunk, real CDN    | 303 (304)     | 466 (483)     | 359 (360)      | 540 (628)      |

The largest shortfall is +268 ms (Firefox, unmuted, cold chunk, real CDN, to playing). The player is
ahead of native at 25 Mbit/s in both browsers. One native run in each browser took 2.8–5.5 s; the
medians include them. The tables below are v5's output, kept for the other conditions.

**Muted start, chunk already loaded** (as the detail view's prefetch intends; 3 runs each):

| Link                       | Chrome native | Chrome player | Firefox native | Firefox player |
| -------------------------- | ------------- | ------------- | -------------- | -------------- |
| Local, fast                | 228 (229)     | 326 (342)     | 164 (164)      | 193 (233)      |
| Real CDN                   | 312 (315)     | 372 (380)     | 431 (432)      | 377 (385)      |
| 25 Mbit/s, the real upload | 427 (497)     | 331 (333)     | 458 (458)      | 307 (344)      |

At 25 Mbit/s native stalled 3 times in every Chrome run and 3–7 times in Firefox; the player 0 times
(once 1).

**Muted start, cold chunk** (3 runs each): the full, untrimmed 723 KB bundle loaded from a public CDN in
a fresh browser profile, the worst case. The chunk itself took 65–453 ms.

- Chrome: local 470 (470), real CDN 679 (680).
- Firefox: local 413 (449), real CDN 518 (566).

**Unmuted start** (the remembered-unmute case, page allowed to play sound). The player starts with
0.3 s of audio scheduled (0.8 s after a stall). 3 runs each:

| Case                     | Chrome native | Chrome player | Firefox native | Firefox player |
| ------------------------ | ------------- | ------------- | -------------- | -------------- |
| 25 Mbit/s, chunk loaded  | 430 (514)     | 321 (428)     | 463 (464)      | 286 (498)      |
| Real CDN, **cold chunk** | 295 (297)     | 410 (444)     | 324 (328)      | 623 (725)      |

- At 25 Mbit/s native then stalled 3 times in Chrome and 12–16 times in Firefox; the player twice.
- With 0.8 s of audio at the start instead (2 runs each), the player reached playing at 797 ms (Chrome)
  and 1053 ms (Firefox) on that link, which is +515 ms in Firefox, over the bar.

**Against the requester's bar** (better than native, or worse by no more than 0.5 s), the largest
measured shortfall is +268 ms on the worklet output (above), and +225 ms in the production acceptance
runs (Acceptance runs: Start-up). On v5's output it was:

- muted, cold chunk, Chrome on the CDN: +367 ms to the first frame;
- unmuted, cold chunk, Firefox on the CDN: +397 ms to playing (worst single run +410 ms).

**Unmute handoff** (muted start, unmute after 1.5 passes; 6 runs over the CDN and the 25 Mbit/s link,
Chrome and Firefox):

- Audio joined at absolute 0 samples (once +1).
- All 18 later loop points read relative and absolute 0.
- The frame hold at the handoff equalled the run's normal frame time (50 ms against 50 ms).
- The picture follows the audio clock through `getOutputTimestamp()`. The coarser
  `currentTime − outputLatency` left one 66.6 ms hold.
- These were v5's output. On the worklet output the handoff held longer in v6.7 (Acceptance runs: The
  unmute handoff); since v6.8 it doesn't in Chrome and Edge (The requester's decisions).

**No user activation** (each browser's own autoplay policy, Chrome and Firefox):

- Started unmuted, native's `play()` is refused, and the player detects the same and stops. Both end at
  today's play button.
- Started muted, both play: Chrome native 166 against the player 281; Firefox native 239 against the
  player 163.

**The video-menu proxy** (Chrome and Firefox; the server counts bytes per URL, and the proxy's URL was
tagged so its bytes count apart):

- **At rest** (2 loop points each): 0 bytes for the proxy's URL. Playback through it was unchanged:
  continuity and absolute 0, and the join after unmute at 0.
- **A menu Play.** `play()` overrides `preload="none"` and starts a download, which `pause()` and
  `load()` don't stop. A standalone page did what the menu does, then undid it each way, once each on a
  fast link and at 25 Mbit/s, on a 17.6 MB file:

  - pause alone fetched 3.6–23.4 MB; pause plus `load()`, 0.9–23.2 MB; swapping in a fresh element, up
    to 1 MiB;
  - pausing, emptying the element (`removeAttribute('src')`, `load()`) and restoring `src` in a later
    task fetched 0 bytes in 11 of 12 runs, and one 64 KiB write once.

  In the player, with a menu Play and then Unmute (2 runs per browser per link), the emptying fetched
  0 bytes in 7 of 8 runs and one 1 MiB write once. Afterwards the proxy was paused and unloaded
  (`readyState` 0), so it held nothing to sound, and playback was undisturbed.

- **Greying out Firefox's menu.** Firefox's menu code disables Play/Pause, Mute, Speed, Show Controls
  and Full Screen when the element has an error or no source, and its save items take the address from
  `currentSrc || src`. A proxy that asks for the file with credentials (`crossOrigin="use-credentials"`,
  `preload="metadata"`) meets the CDN's first hop:
  - The real CDN's 301 carries `Access-Control-Allow-Origin: *` and an empty body (1 request, checked
    with curl). A browser refuses `*` for a credentialed request, so the request fails at the redirect,
    before any video bytes.
  - On a stand-in redirect with the same headers (2 runs per browser), each run made 1 request to the
    redirect and fetched 0 video bytes. The proxy reached `error` 4 with `networkState` "no source"
    within 100 ms in 3 of 4 runs, and by 1.5 s in the fourth.
  - `currentSrc` kept the file's URL, so the save items still name the file. A menu's `play()` is
    refused (`NotSupportedError`) without any request.
  - Tried and dropped: an empty `MediaStream` as `srcObject` fetches nothing and keeps `src`, but it
    raises no error, so nothing greys out. Chrome and Firefox both reject a `Blob` or a `MediaSource`
    as `srcObject`.
- **Firefox's menu Full Screen** (before greying out): it is enabled whenever the element has a source,
  so it full-screens the proxy. Showing the player's canvas as a stream in the proxy worked in 3
  headless runs (36 frames in 1.5 s; back to unloaded, 0 bytes). The greyed-out menu makes this
  unnecessary; the bar's full-screen button remains.
- **The proxy's paths, scripted** (1 run each, Chrome and Firefox, the unloaded proxy, repeated with
  the browser-style bar):
  - a click on the picture pauses (the position held over 500 ms), and a menu Play resumes;
  - the bar's Pause and Play work;
  - a menu Unmute and Mute move the player's sound, with the proxy's `muted` and the bar's labels
    following;
  - with Loop unchecked the player stopped at the end of the pass, 21 ms late because the page uses a
    25 ms timer (the build stops at the scheduled end), and Play carried on from the start;
  - the proxy stayed unloaded, with 0 bytes, and the loop points had no gaps with sound on.
- **By hand** (the requester):
  - Chrome's menu shows Loop, Open video in new tab, Save video as, Copy video address and Cast;
  - its frame items, Picture in picture (also off today, `EdgeVideo.tsx:462`) and Show all controls
    are greyed out, and it has no Play or Pause item;
  - Firefox's menu works as expected.
  - On the error-state proxy (v6.2), Chrome's "Copy video address" works but "Save video as" and
    "Open video in new tab" don't, so Chrome keeps the unloaded proxy.

**Returning to a hidden tab** (found by the requester: the picture fast-forwarded through every missed
frame, whole loops included, while the sound was right). A hidden tab gets no animation frames, so the
video pump stops with a few frames queued; on return it decoded on from there. Simulated by drawing
nothing for 8 s (1 run per browser and case):

- without the fix: 7.9 s behind on return; Chrome drew 222 frames over 1.2 s to catch up, Firefox 304
  over 4.7 s;
- with the fix (restart the video pump 0.3 s ahead of the clock when the next queued frame is more
  than 0.5 s behind): one restart, the picture held for 0.3 s and then showed the right frame, in both
  browsers. The audio never held, and the whole-playback check found 0 bad windows of 45.
- v6.7: the restart decodes from the keyframe before the clock, which in a file with one keyframe is
  up to the whole clip: 274–583 ms in Chrome and Edge on the test upload. With sound on, the player now
  keeps its decoder at the clock while hidden; the restart remains for a silent tab (Acceptance runs).

**Why the reader matters.** With Mediabunny's `UrlSource`, Chrome's first frame on the real CDN took
1.0–1.4 s against native's 0.3 s (8 runs). The reader stopped its first request after about 0.5 MB and
re-requested from mid-file, and the storage CDN took 0.9–1.1 s to answer that second request, made
right after the first was cancelled. Later mid-file ranges answered in 15–57 ms, so it is the re-request
after a cancel that is slow. One continuous read from byte 0 never pays that; the acceptance run times
a resume from the last byte, which repeats the pattern. Earlier start-up figures in this plan's history (1.0–2.2 s)
also counted downloading the Mediabunny bundle on every run; they are superseded.

### Network and caching

- The player downloads one copy of the file and nothing after the first pass: server-counted on the
  local and rate-limited links, and request-counted on the CDN, where it was one sequential request
  plus one 15 KB tail read in every logged run.
- A file larger than Mediabunny's own cache was fetched about 3× per pass. The sequential reader's
  buffer holds the whole file instead.
- On every throttled link the player rebuffered (held its clock) and never fell back. At 10 Mbit/s,
  native waited 13.8 s before starting; the player started in 2.1–2.4 s and then stalled 7 times
  (12.9–13.2 s in all).

**CDN, CORS and caching facts.** Checked on one public video:

- `image.civitai.com` answers the video URLs with a 301 to its storage host. Both responses carry
  `Access-Control-Allow-Origin: *`, the final one also sends `Vary: origin`, and byte ranges work.
- The `.webm` URLs return MP4 bytes, so videos play as MP4 in every browser today.
- The storage host's `206` arrives stale (`max-age=3600`, `Age` 35,892–40,680) with no `ETag` or
  `Last-Modified`, so the browser's cache can't serve it again.
- A range request made right after cancelling one can take about a second to get a first byte; other
  mid-file ranges answered in 15–57 ms.

**CORS under the repo's rules:**

- No rule restricts it, and there's no site-wide Content-Security-Policy.
- Browser code already `fetch()`es CDN media (`MetadataExtractionPanel.tsx:125`, `fetchBlob` in
  `src/utils/file-utils.ts`) and sets `crossOrigin="anonymous"` (`DrawingCanvas.tsx:121`,
  `src/utils/image-utils.ts:57`, `src/utils/media-preprocessors/video.preprocessor.ts:41`).

### Acceptance runs on the local app (v6.7)

Run on 2026-11-23 in Chrome 157, Edge 158 and Firefox 160 on Windows 10, on the local app (Built)
with its stand-in CDN. **Production** runs used a production build of the branch served by
`next start`: the flag on through its environment override for the player, off for today's element.
The whole-playback meter needs the development build's pass hook, so those runs used the development
server. Output was muted in the browser (`--mute-audio`, or a zero volume scale in Firefox) unless
stated.

**Whole playback** (as in Found and fixed above: every sample against its reference):

| Cell                   | Edge   | Firefox | Audio checked (Edge / Firefox) |
| ---------------------- | ------ | ------- | ------------------------------ |
| 32 kHz upload, 3 seeks | 5 of 5 | 5 of 5  | 230 s / 226 s                  |
| 32 kHz upload, no seek | 2 of 2 | 2 of 2  | 94 s / 92 s                    |
| 48 kHz clip, 3 seeks   | 3 of 3 | 3 of 3  | 144 s / 143 s                  |
| 48 kHz clip, no seek   | 2 of 2 | 2 of 2  | 97 s / 96 s                    |

Chrome, rerun after the reader and disposal fixes (Built): 3 of 3 on the upload with seeks (136 s).
On the final code, with every v6.7 fix, 2 runs per browser on the upload with seeks: 6 of 6 clean.
The positive control, one chunk placed 1024 samples late, failed in every browser (1 bad window, 1
gap).

**Picture** (production, sound on, 40 s per run, 1 run per page and browser; a hold is a frame on
screen longer than 2.5 source frames of 24 fps):

- Chrome: the player held no frame (longest gap 67–69 ms); today's element held 114–122 ms at every
  loop point, 7 of 7.
- Edge: the player held once per run, 142–148 ms at 0.958 s into the clip, where today's element held
  too (167–183 ms); today's element also held 109–122 ms at every loop point.
- Firefox: with the player the page ran at 30 animation frames a second (60 with today's element), and
  the player held 116–165 ms two or three times per run, once at a loop point. Firefox takes a median
  11 ms (p95 42, max 74) to draw a hardware-decoded frame to the canvas, against 0.2 ms in Chrome and
  Edge; decoding in software (`hardwareAcceleration: 'prefer-software'`) brings it to 4 ms (max 7)
  (96 frames each, on a standalone page). Decided in v6.8: software decoding (The requester's
  decisions, below); replaced in v6.9 by drawing through WebGL (WebGL and 60 fps, below).

**A hidden tab, 6 minutes** (development build; the whole-playback check runs through the hide and
one loop point after it):

| Browser and sound                             | Audio checked | Result                     | Timers while hidden |
| --------------------------------------------- | ------------- | -------------------------- | ------------------- |
| Chrome, `--mute-audio`                        | 203 s         | 59 s silent in each minute | once a minute       |
| Edge, `--mute-audio`                          | 193 s         | the same                   | once a minute       |
| Chrome, sound on (muted in the Windows mixer) | 392 s         | clean                      | every 100 ms        |
| Edge, sound on (muted in the Windows mixer)   | 392 s         | clean                      | every 100 ms        |
| Firefox, zero volume scale                    | 391 s         | clean                      | every 100 ms        |

- About a minute after a silent page is hidden, Chrome and Edge run its timers once a minute, and
  `--mute-audio` makes the page count as silent. The player feeds the worklet from a timer, so it
  starved. A page playing sound is exempt: 3-minute reruns were clean with sound on in both, and
  Chrome with `--mute-audio` failed again. A viewer who mutes the player in a hidden tab hears
  nothing either way; the clock holds, and the return resyncs.
- Firefox kept running animation frames in the hidden tab, so the player kept drawing (8,659 draws).
- On the final code, sound on: Chrome, Edge and Firefox clean (392 s each), with the clock's frame
  2, 21 and 20 ms after the return and no frame from the hidden stretch drawn. In the 25 s after the
  return, Edge's picture was up to 182 ms off the clock for a moment, and Firefox stalled once.

**Found and fixed: the return from a hidden tab decoded from the keyframe.** On those 6-minute runs
Chrome and Edge showed the clock's frame 411–995 ms after the return. The test upload has one keyframe,
at 0, for its 9.4 s, and the restart from v6.3 decodes from the keyframe before the clock. Six returns
per session from a 20 s hide (production, sound on), timed from the return to the first frame drawn
within 0.1 s of the clock:

| Return                    | Chrome median (max) | Edge median (max) | Over 0.5 s | Stale frames first |
| ------------------------- | ------------------- | ----------------- | ---------- | ------------------ |
| The player, before        | 309 ms (583)        | 366 ms (552)      | 4 of 12    | 1                  |
| The player, after the fix | 4 ms (47)           | 24 ms (36)        | 0          | 0                  |
| Today's element           | 18 ms (30)          | 26 ms (34)        | 0          | 6                  |

In Chrome the time grew with how far into the clip the return fell: 265–309 ms about 0.1–1.9 s in,
546–583 ms about 7.5 s in. Today's element first showed a frame more than 0.2 s off the clock in half
its returns. The fix: in a hidden tab with sound on, the timers keep running (above), so the player
releases frames undrawn as their time passes, and its decoder stays at the clock. A silent hidden tab
keeps the restart. The browser test fails without the fix: the first frame drawn on return was
0.28 s ahead of the clock.

**The unmute handoff** (production, 3 runs per browser, the unmute clicked 2.5–5 s in): the longest
hold within 1.5 s of the click, against a steady longest gap of about 50 ms (Chrome, Edge) and 75 ms
(Firefox):

- **Found and fixed: the unmute stalled its own clock.** The audio joins 0.15 s after the click, at
  the matching sample, but the player's stall check saw nothing queued yet and held the clock
  (`waiting`) for 47–121 ms, in 4 of 6 Chrome and Edge runs. The check now ignores the planned
  silence before the join: 0 stalls in 9 runs after. The browser test fails without the fix in 3 of
  3 runs, with the first decoded audio held back 30 ms.
- **Open in v6.7, built in v6.8 (below): the audio context's constructor.** Unmuting constructs the
  player's audio context in the click's task: 80–89 ms of an 89–100 ms long task in Chrome (none when
  today's element unmutes; the DOM changes are the same icon swap). The picture holds 81–129 ms
  there, skipping one or two frames.
- **Open in v6.7, built in v6.8 (below): the output clock settling.** For about 100 ms after a context starts, Chrome's
  `getOutputTimestamp()` settles: a reading without a performance time, then a context time that steps
  back (49 ms, then 48 one frame later). The estimate the picture follows ends about 20 ms behind, and
  the picture held 62–114 ms once more in 5 of 6 Chrome and Edge runs. Firefox's estimate jumps by up
  to 116 ms (mostly 20–55) between frames throughout playback, which is why its picture is uneven. A
  picture clock that follows the audio clock with rate-limited corrections would remove both, at a
  few ms of sync.

**Start-up against the requester's bar** (production; median ms from the element's mount to its first
frame, with playing in brackets, each median taken on its own; 5 runs per condition, native and the
player alternating. Cold opens the page in a fresh browser; warm moves to the file from another video
on the client, so the chunk is loaded; the 25 Mbit/s limit applies to the file only):

| Condition                | Chrome native | Chrome player | Edge native | Edge player | Firefox native | Firefox player |
| ------------------------ | ------------- | ------------- | ----------- | ----------- | -------------- | -------------- |
| Muted, cold, fast        | 1379 (1380)   | 509 (524)     | 1564 (1564) | 896 (899)   | 1478 (1478)    | 637 (512)      |
| Muted, cold, 25 Mbit/s   | 1431 (1431)   | 638 (626)     | 1643 (1644) | 760 (762)   | 1806 (1807)    | 745 (634)      |
| Muted, warm, fast        | 179 (179)     | 172 (193)     | 154 (154)   | 170 (181)   | 294 (294)      | 442 (464)      |
| Muted, warm, 25 Mbit/s   | 443 (444)     | 356 (360)     | 441 (442)   | 371 (372)   | 621 (621)      | 539 (561)      |
| Unmuted, cold, fast      | 1154 (1154)   | 577 (607)     | 1383 (1383) | 888 (921)   | 1435 (1435)    | 683 (685)      |
| Unmuted, cold, 25 Mbit/s | 1251 (1251)   | 547 (771)     | 1289 (1289) | 837 (871)   | 1572 (1573)    | 609 (685)      |
| Unmuted, warm, fast      | 135 (136)     | 232 (277)     | 136 (137)   | 195 (268)   | 279 (279)      | 448 (504)      |
| Unmuted, warm, 25 Mbit/s | 447 (447)     | 359 (589)     | 444 (445)   | 363 (583)   | 586 (586)      | 509 (586)      |

Every player run played, and every unmuted one with sound. The unmuted rows are from the final build;
the muted rows from the build before the start fix below, which doesn't touch a muted start. Against
the bar (better than native, or worse by no more than 0.5 s), the largest shortfall is Firefox with the
chunk loaded on a fast link: +169 ms to the first frame and +225 ms to playing unmuted, +148 and +170
muted. The slowest single player run reached playing in 995 ms. From a cold page, today's element took
1.2–1.8 s from its mount to its first frame, the player 0.5–0.9 s.

**Found and fixed: an unmuted start ran its clock early.** Unmuted at 25 Mbit/s, the player reached
playing 9.5–10.1 s after its mount in every browser, though its first frame came in 0.36–1.07 s: about
the time the whole file takes to download. Checking that sound is allowed resumed the audio context,
which should stay suspended until the clock starts. The player starts once 0.3 s of audio is queued
ahead of that clock; with the clock running, and the audio arriving about as fast as it plays on a link
close to the file's bitrate, that happened only when the download ended. The check now leaves the
context suspended while the clock is held: the same start reached playing in 782 ms. The browser test,
with the first decoded audio held back 300 ms, fails without the fix.

**Bytes** (production; the stand-in CDN counts bytes per file and requests at its redirect; 3 passes):

| Case                       | Chrome | Edge  | Firefox |
| -------------------------- | ------ | ----- | ------- |
| Player, fast link          | 1.335  | 1.335 | 1.316   |
| Player, 25 Mbit/s          | 1.068  | 1.065 | 1.069   |
| Today's element, fast link | 1.447  | 1.632 | 1.651   |
| Today's element, 25 Mbit/s | 1.096  | 1.078 | 1.071   |

- Copies of the file in total; nothing is fetched twice for a later pass. Every request, logged at the
  stand-in CDN, shows where the excess over one comes from:
  - The reader stops its first request to read the file's index at the end. On the unthrottled local
    link that request had been sent 11.5 MB by then, of which the reader had 2 MB; the rest was in
    flight and discarded, and the download resumed from 2 MB (Chrome; Firefox the same, 12.6 MB).
    At 25 Mbit/s, 0.2–0.5 MB had been sent.
  - At 25 Mbit/s, about the file's own bitrate, playback overtook the download three times; each time
    a 0.5 MB far read fetched what was needed, and the resumed download fetched that range again:
    1.6 MB of the 1.9 MB excess.
- A menu Play added nothing: in Chrome and Edge the proxy's `play()` was rejected (`AbortError`) as
  the player emptied it, and the count matched the run without it; in Firefox it was refused
  (`NotSupportedError`), 1.320 against 1.316.
- A slide that unmounts stops downloading: moving to another video 4 s in at 5 Mbit/s, the file's
  count did not grow over the next 7.5 s, in every browser.
- Firefox's proxy made exactly one request, to the CDN's redirect (`Sec-Fetch-Dest: video`), and
  went no further, so it fetched no video bytes. Firefox's other requests at the redirect are the
  reader's: Firefox doesn't keep the 301 for `fetch`, so each of its range requests passes through
  the redirect again (Chrome and Edge: once per file).

**A refused unmuted start** (production, the remembered unmute, a fresh profile, each browser's own
policy, nothing run in the page before reading it, since Playwright's script calls count as a user
gesture): Chrome and Edge refused sound to both. Today's element sat paused at 0 s, its play button
over a black box; the player drew its first frame, held its clock with the context suspended, and
showed the same play button with its bar. One click played it with sound. Firefox allowed sound to
both, and both played with it.

**Audio-to-picture sync** (production; the sync fixture's white frame and 10 ms click share a
timestamp every second; offset = when the white frame was drawn minus when the click was output,
positive is audio first; 2 runs per row, 14–21 flashes each):

| Start                              | Chrome median (max) | Edge median (max) | Firefox median (max) |
| ---------------------------------- | ------------------- | ----------------- | -------------------- |
| Unmuted                            | 3.5–14.8 (18.2)     | 4.1–4.5 (7.5)     | 20–22 (69)           |
| Muted, unmuted by a click 2–3 s in | 9.3–11.9 (14.3)     | 8.8–14.6 (20.5)   | 19–38 (60)           |

Chrome and Edge are inside the BT.1359 window (45 ms early, 125 ms late) on every flash, here and in
an earlier run of the same (max 13.5 ms). Firefox's medians are inside, but single flashes reached
47–69 ms early (68–164 ms in the earlier run). Both ends of the reading go through Firefox's
`getOutputTimestamp()`, whose jumps (The unmute handoff) move the picture and scatter the reading
alike; read through `currentTime − outputLatency` instead, Firefox's medians are 25–40 ms late, with
the same spread.

**Files with more than one edit:** the requester's test file with 20 edits per track played clean in
Chrome, Edge and Firefox (development build, 1 run each with one seek: 23 s from the start and 14 s
from the seek checked sample for sample, no silence beyond the seek's own).

### The requester's decisions (v6.8)

Run on 2026-11-24, same machine, browsers and local app as above; production build unless stated.

**The audio context, made before the clock starts.** A muted start whose file has sound makes its
context just before its clock starts, and suspends it at once if an earlier click on the page let it
start running; the unmute resumes it.

- **The click.** On a standalone page, 3 runs each: with the context made ahead, the unmute's handler
  took 0.0–0.2 ms in every browser, and the context was running 18–64 ms later, off the main thread.
  Made in the click, the handler took 81–106 ms in Chrome and Edge and 23–28 ms in Firefox.
- **What it adds to start-up** (each run timed every audio context the page made). The site's
  sound-effect library (Howler.js) makes an audio context on every page load. A page's first context
  costs 74–107 ms in Chrome and Edge and 22–41 ms in Firefox; the player's own, made after it, took
  10–33 ms in Chrome and Edge and 4–12 ms in Firefox, in every condition below and on a direct
  landing with no click at all (contexts suspended). Muted start-up, with each run's native as its
  control (median ms from mount to the first frame, playing in brackets; 5 runs each):

| Muted                | Chrome native | Chrome player | Edge native | Edge player | Firefox native | Firefox player |
| -------------------- | ------------- | ------------- | ----------- | ----------- | -------------- | -------------- |
| Cold, fast           | 1263 (1264)   | 465 (492)     | 1318 (1319) | 596 (624)   | 1375 (1376)    | 523 (556)      |
| Cold, 25 Mbit/s      | 1206 (1206)   | 517 (539)     | 1269 (1269) | 610 (609)   | 1701 (1702)    | 585 (578)      |
| Warm, fast           | 150 (150)     | 149 (176)     | 139 (139)   | 160 (186)   | 387 (388)      | 282 (289)      |
| Warm, 25 Mbit/s      | 442 (442)     | 355 (377)     | 445 (445)   | 354 (374)   | 584 (584)      | 452 (467)      |
| Cold, no click, fast | 1274 (1274)   | 444 (471)     | 1306 (1306) | 589 (616)   | 1596 (1597)    | 646 (657)      |

Against the bar, the largest shortfall is now +47 ms to playing (Edge, warm, fast); in v6.7's
muted rows it was +170 ms (Firefox, warm, fast).

- **Idle cost.** A suspended context costs no measurable CPU (20 s per mode, the browser's whole
  process tree; Chrome and Edge 0.00–0.03 cores with or without one, Firefox 0.13 either way), and
  Windows sees no active audio stream from it. Left running, a silent context holds a stream open,
  which the player doesn't do.
- **The unmute handoff now** (3 runs per browser, as before): in Chrome and Edge, no gap between draws
  over 60 ms within 1.5 s of the click in 6 of 6 runs (steady 50 ms) and no long task; v6.7 held
  83–129 ms. In Firefox, 2–4 gaps over 60 ms per run, the longest 64–100 ms (steady 52–55 ms),
  against 9–13 gaps of up to 134 ms in v6.7 (steady 76–121 ms).

**The picture clock, with rate-limited corrections.** The picture runs at real-time speed from its
last reading and closes the gap to `getOutputTimestamp()`'s estimate with a 0.5 s time constant, at
no more than 5% of real time. A gap over 0.25 s, or the context suspending or resuming, re-anchors
it to the estimate. Chrome's estimate still steps back 10–20 ms about 100 ms after an unmute; the
picture no longer holds for it. Sync, as in Acceptance runs (2 runs per row, 14–22 flashes each),
v6.7 → v6.8:

| Start               | Chrome median (max)               | Edge median (max)                 | Firefox median (max)    |
| ------------------- | --------------------------------- | --------------------------------- | ----------------------- |
| Unmuted             | 3.5–14.8 (18.2) → 6.9–12.3 (13.6) | 4.1–4.5 (7.5) → 10.2–15.0 (16.8)  | 20–22 (69) → 18–21 (38) |
| Muted, then unmuted | 9.3–11.9 (14.3) → 5.0–11.3 (13.6) | 8.8–14.6 (20.5) → 1.7–14.6 (17.4) | 19–38 (60) → 12–22 (35) |

Every flash in every browser is inside the BT.1359 window now; in v6.7 Firefox had flashes 47–69 ms
early. Chrome's and Edge's medians move by up to 13 ms between runs, as in v6.7, and every flash
stayed inside. A second reading places each click through the median mapping of the output
timestamps within 1.5 s of it, rather than the one reading taken when the click arrived: its medians
agree with the first within 1.5 ms in Chrome and Edge, and read 5–16 ms in Firefox, worst 34 ms.

**Software decoding in Firefox, and a frame-size limit** (replaced in v6.9: WebGL and 60 fps, below).
Every Firefox figure here was measured with Firefox's window off every screen, which v6.9 found makes
it present a canvas that changes every frame at 30–40 Hz; on a screen, a hardware-decoded 2D draw
takes 10–21 ms, not 42–117. The player's draw loop on a standalone page
at each file's resolution (a 700 px tall canvas, 30 s; CPU is Firefox's whole process tree, in cores;
frames drawn are of those due; 2 runs for the first, second and fourth rows, 1 for the others):

| Clip (H.264)      | Today's element | Hardware decoding            | Software decoding           |
| ----------------- | --------------- | ---------------------------- | --------------------------- |
| 864×1056, 24 fps  | 0.17–0.18, all  | 0.34–0.35, 92%, 42 ms a draw | 0.58, 99%, 6 ms a draw      |
| 1920×1080, 30 fps | 0.21, all       | 0.41–0.42, 57%, 55 ms        | 0.70–0.73, 99%, 12 ms       |
| 2560×1440, 30 fps | 0.20, all       | 0.47, 46%, 70 ms             | 1.04, 95%, 21 ms            |
| 3840×2160, 30 fps | 0.20–0.21, all  | 0.50–0.51, 28%, 115–117 ms   | 0.69–1.11, 35–48%, 47–53 ms |
| 1920×1080, 60 fps | 0.25, 78%       | 0.41, 30%, 51 ms             | 0.90, 50%, 12 ms            |

- A hardware-decoded draw is mostly waiting, not CPU: it held the main thread for 25–34 s of the
  34 s. Chrome and Edge drew 99.8–100% of the 4K and 1080p60 clips' frames with hardware
  decoding, at 0.3–0.4 ms a draw, and are unchanged.
- Firefox now decodes in software where its decoder supports it: 0.24–0.31 cores more than hardware
  decoding, for 99% of the frames instead of 57–92%. Above 1920×1080 by the stored width × height,
  Firefox keeps today's element: at 4K neither decoder keeps up, and 1440p costs five times today's
  element's CPU for 95% of the frames. Checked on the local app: Firefox gave a 3840×2160 file today's
  element, playing, with no fallback recorded for the tab, and a 1920×1080 file the player; Chrome
  gave both the player.
- At 60 fps the limit doesn't help: with software decoding Firefox drew about 30 frames a second,
  half of them, where today's element drew 78%. The stored metadata has no frame rate, so the rule
  can't see it.
- **Found and fixed: a seek in Firefox fell back to today's element.** With software decoding, the
  whole-playback check (development build) failed in Firefox in 3 of 3 runs: after a seek the player
  handed the clip to today's element. The fallback's reason wasn't captured; the one that fits is the
  watchdog, which fires after 3 s without a new frame once the file is downloaded. The test upload
  has one keyframe, so a seek decodes from the start of the clip. On a standalone page, Firefox's
  software decoder reached 7.6 s into it in 3.8 s, its hardware decoder in 0.33 s (Chrome: 2.1 s and
  0.30 s). After a seek the player now decodes in hardware up to the next keyframe, or the loop
  point, and in software from there; a seek within 0.25 s of a keyframe stays in software. Firefox
  then passed 2 of 2 runs, and each seek showed its target 236–477 ms after it (Chrome 110–354 ms,
  Edge 120–295 ms). The browser tests run in Chromium, which never decodes in software here, so only
  the Firefox runs check this.
- The 40 s picture run (as in Acceptance runs): Firefox now runs the player's page at 60 animation
  frames a second (30 in v6.7) and drew 23.9 of 24 frames a second, with no hold; v6.7 held 116–165
  ms two or three times per run. Chrome held nothing; Edge held once, 161 ms 0.46 s into the clip,
  where v6.7 also held once (142–148 ms at 0.958 s).

**Rerun, besides the above.** The production runs in this section used the build before the seek
fix, which changes only where Firefox decodes after a seek or restart; none of them made one.

- The return from a hidden tab (6 returns per browser, as in Found and fixed): the clock's frame
  first in 6 of 6 in Chrome (median 28 ms, max 31) and in Edge (median 19 ms, max 30), no stale frame.
- Whole playback (development build, 3 seeks, an unmute after a muted start, so through the early
  audio context): clean in Chrome and Edge, 2 of 2 each (one before the seek fix, one after), and in
  Firefox 2 of 2 after it. The unmute's longest picture gap in those runs: Chrome 50–61 ms, Edge
  52–55 ms, Firefox 67–84 ms.

### WebGL and 60 fps (v6.9)

Asked (v6.9): why Firefox decodes so poorly and whether it can be worked around; then WebGL with
today's element as the only fallback, and 60 fps as a required baseline. Run on 2026-11-24, same
machine and browsers; Firefox on a screen (below).

**Why Firefox was slow.** Two causes, neither its hardware decoder, which decoded 560–593 frames a
second (decoding alone, the test upload and a 1080p60 clip):

- its 2D canvas copies each hardware-decoded frame back from the GPU: 10 ms a draw at 864×1056 and 19–23 ms at 1080p, the same with the canvas on the page or off it (Chrome and Edge: 0.3–0.4 ms);
- its software decoder decoded 55 frames a second on the test upload.

**Ways to draw** (a standalone page with the player's draw loop, Firefox on a screen, hardware
decoding unless stated; main-thread ms per frame, and the share of due frames shown):

| Clip                     | 2D canvas  | 2D, software decoding | WebGL       |
| ------------------------ | ---------- | --------------------- | ----------- |
| 864×1056, 24 fps         | 10 ms, 99% | 5 ms, all             | 0–1 ms, all |
| 1920×1080, 30 fps        | 20 ms, 98% | 11 ms, all            | 0–1 ms, all |
| 1920×1080, 60 fps        | 19 ms, 75% | 12 ms, 90%            | 0–1 ms, all |
| 2560×1440 and 4K, 30 fps |            |                       | 0–1 ms, all |

WebGPU's external textures measured the same as WebGL (off screen); WebGL is the more widely
supported. Chrome and Edge drew through WebGL in 0.3 ms a frame at 4K30 and 1080p60.

**Firefox off every screen.** The harness had kept every browser's window off the monitors. There,
Firefox presents any canvas that changes every frame at 30–40 Hz, even a WebGL canvas cleared to a
new colour with no video in it, and today's element dropped 19–22% of a 1080p60 clip's frames. On a
screen: 60 Hz, and 0–2 frames dropped. Chrome and Edge are unaffected. The Firefox picture figures of
v6.7 and v6.8 are off-screen ones; from here Firefox runs in a 420×340 window on a screen.

**Picking the frame.** At 60 fps on a 60 Hz screen, which frame is due when the animation-frame
callback runs depends on how late it runs: two can come due at one vsync and none at the next. On a
1080p60 clip drawn through WebGL, picked when the callback runs (the player until now), Chrome
showed 97% and Firefox 81%; picked by the callback's vsync time, Chrome 89%; picked as the frame
nearest the vsync, 100% in both, with none skipped.

**Built** (Built, below): WebGL 2 drawing with the frame nearest each vsync; without WebGL 2, or on a
lost context, today's element. v6.8's software decoding in Firefox, its hardware catch-up after a
seek and its frame-size limit are gone: hardware decoding reaches a seek point about ten times faster
than software, and with WebGL it keeps up to 4K.

**Results** (production build unless stated; Firefox on a screen):

- Picture, 40 s per run with sound on: frames shown, and holds longer than 2.5 frames (L: at a loop
  point):

| Clip                   | Chrome player | Chrome today's       | Edge player   | Edge today's         | Firefox player |
| ---------------------- | ------------- | -------------------- | ------------- | -------------------- | -------------- |
| 1080p60, with sound    | 99.5%, 1 hold | 93.4%, 4 holds (3 L) | 99.5%, 1 hold | 96.1%, 7 holds (6 L) | 99.4%, no hold |
| 864×1056 24 fps upload | 99.8%, 1 hold | 98.9%, 5 holds (4 L) | 99.8%, 1 hold | 98.9%, 5 holds (4 L) | 99.9%, no hold |

Each player hold in Chrome and Edge was 122–182 ms, 0.3–0.7 s into the clip, once per run; today's element held once 0.88–1.0 s in. In Firefox, today's element reported 41% and 91% of its frames through `requestVideoFrameCallback` while its own count showed 0–2 of 2,039 dropped at 1080p60, so that callback isn't a measure of it there.

- Unmute, 3 runs per browser and clip: on the 24 fps upload, no gap over 60 ms within 1.5 s of the
  click in 9 of 9 runs, Firefox's included. On the 1080p60 clip, whose steady gaps are 17–33 ms, none
  in Edge or Firefox; in Chrome one gap of 74–84 ms in 2 of 3 runs, from about 72 ms after the click
  until the audio context ran at 145–160 ms, with no long task on the page: Chrome produced no
  animation frames while the audio output started. Chrome was 157.0.8103.39. Rerun on 2026-11-29 on
  Chrome 158.0.8127.37 with the player unchanged, the 60 fps clip, and a frame loop running from page
  load: no frame gap over 30 ms after the click in 26 runs (7 on the development build; 15 on the
  production build, muted and with sound, 5 of them reading the context every frame as v6.9's
  diagnostic did; 4 with v6.9's diagnostic itself), and no long animation frame in that window. A page
  with no player, a canvas redrawn every frame and a context resumed by a click, held no frame either
  (18 runs, the player's context options and others). Not tested on Chrome 157 itself; resolved at the
  requester's call: "lets consider consider it resolved".
- Sync, as in Acceptance runs: every flash inside the BT.1359 window in every browser. Medians:
  Chrome −8.2 to −2.6 ms, Edge −14.9 to −6.5 ms, Firefox −8.7 to +2.0 ms (−14.4 to −4.0 by the median
  mapping); single flashes from −29.7 ms to +6.0 ms. Showing the nearest frame brings the picture up
  to half a frame earlier, so the medians moved 10–20 ms towards picture first.
- Start-up, muted, 3 runs per condition: the largest shortfall is +85 ms to playing (Firefox, warm,
  fast link), then Edge +39 ms and Chrome +29 ms; from a cold page the player is 0.77–1.14 s ahead.
- The return from a hidden tab, 6 returns each: the clock's frame first in 6 of 6 in Chrome (median
  2 ms, max 7) and Edge (median 1 ms, max 11), no stale frame.
- Firefox CPU, the standalone page on a screen (cores; WebGL with hardware decoding, v6.8's software
  decoding into the 2D canvas, today's element): 1080p60 0.30–0.32, 0.99 (76% of frames shown),
  0.28–0.33; the test upload 0.23, 0.55, 0.19.
- Whole playback (development build, 3 seeks and an unmute): clean in Chrome, Edge and Firefox, 1 run
  each; each seek showed its target 114–393 ms after it.

### The video menu in Safari (v6.10)

Asked (v6.10): the requester's Safari check found the menu's Show Controls doing nothing, and its Full
Screen showing black while the sound played; the requester chose what each should do (What was
asked). Run on 2026-11-29, from WebKit's source at `main` and Playwright's WebKit 26.0 for Windows,
which has no WebCodecs, so it ran a page shaped like the player rather than the player.

**What Safari's menu does** (WebKit's `ContextMenuController.cpp`, `HitTestResult.cpp`):

- on macOS both items are enabled for every video, so neither can be greyed out;
- Show Controls is titled Show or Hide from the element's `controls`, and choosing it flips
  `controls`;
- Full Screen takes the element itself, the empty proxy, full screen, and that request consumes the
  page's user activation (`DocumentFullscreen.cpp`), so the page can't then ask for its container;
- with `controls` set, Safari's own controls are live inside the proxy, unseen, and a page can't hide
  them: among them a full-screen button top left, beyond the bar, and a click on the picture that
  toggles the proxy.

**Full screen leaves only the full-screen element clickable.** With the proxy full screen, WebKit and
Chromium hit nothing else on the page, not even a popover drawn over it (`elementsFromPoint` lists the
proxy and `<html>`), so the bar can't work there.

**Handing full screen to the container**, tried in Chrome: the two stack, and leaving the container's
returns to the empty proxy, which then no longer covers the picture. Playwright's input re-grants
activation 20–70 ms after it is consumed (a popup shows the same), so its runs say nothing of Safari's
menu. Dropped.

**Drawing the player over the full-screen proxy**, built first: the picture filled the screen, without
the bar. In the requester's Safari check a click didn't pause it. **Leaving full screen at once**,
built next: on a Mac the way in and straight out is "very noticeable" (What was asked).

**Refusing it.** An open popover can't go full screen: WebKit (`DocumentFullscreen.cpp`, the ready
check) and Chromium refuse the request before anything changes on screen, and before WebKit uses up
the activation. In Playwright's WebKit 26.0, a `<video>` shown as a popover refused both
`requestFullscreen()` and `webkitEnterFullscreen()`, the call behind the menu item, with no
`fullscreenchange`; without the popover, both went full screen. WebKit hit-tests again after the
`contextmenu` event to find what the menu is for (`ContextMenuController.cpp`), so the proxy has to
stay where it was while it is a popover.

**Built** (Built, below): from the `contextmenu` event until the pointer next moves or presses, the
proxy is an open popover held at its place on screen, so the menu's Full Screen does nothing; should
a request still get through, it is left at once. Show Controls pins the bar until Hide Controls: in
the same window the proxy carries `controls`, set to whether the bar is pinned. Show Controls passed
the requester's Safari check.

**Results:**

- WebKit 26.0, the player's hold on a test page with a real right-click: the proxy kept its box, the
  hit test at the click found it, its `webkitEnterFullscreen()` changed nothing, and a move released
  it.
- The local app in Chrome, a real right-click and the request from a key: refused, with no
  `fullscreenchange`; the proxy kept its box, a move released it, and a click on the picture then
  paused it.
- The requester's Safari check: as expected.

## Existing systems

| Part                                     | What already does some of it                                                                                                                                                                                          | Search that found it         | Extend or new, and why                                                                                                                                                          |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The `/images` surface                    | `ImageDetailCarousel` renders the detail view's media for both the page and the routed dialog (`image-detail.dialog.ts:25-54`)                                                                                        | read                         | **Extend:** it alone sets `seamlessLoop`                                                                                                                                        |
| Looping playback                         | `EdgeVideo` puts `loop` on every `<video>` (`src/components/EdgeMedia/EdgeVideo.tsx:460`)                                                                                                                             | read                         | **Extend:** `EdgeVideo` renders the player when `seamlessLoop` is set and the clip is eligible, else exactly today's element                                                    |
| Controls in the detail view              | the custom strip for clips of 30 s or less, browser controls for longer clips or the `nativeVideoControls` setting (`ImageDetailCarousel.tsx:419-423`, `EdgeMedia.util.ts:40-55`, `feature-flags.service.ts:472-478`) | grep; read                   | **Replace for player clips** at the requester's ask: one browser-style bar; `nativeVideoControls` viewers keep today's `<video>`                                                |
| Click, drag and right-click on the video | today's `<video>` takes the click (`handleTogglePlayPause`, `EdgeVideo.tsx:429`), drag-to-add (`:392-403`) and the browser's video menu; `disablePictureInPicture` (`:462`)                                           | read                         | **Reuse** on the proxy `<video>`, with the same handlers and attributes                                                                                                         |
| Download in the detail view              | `DownloadImage` in the toolbar and menu (`ImageDetail2.tsx:558-608`; `src/components/Image/DownloadImage.tsx`)                                                                                                        | grep `Download`              | **Reuse** for the bar's download button, with the same props; the toolbar's stays                                                                                               |
| Custom control strip                     | play/pause, mute + volume, fullscreen (`EdgeVideo.tsx:478-543`), with Mantine `LegacyActionIcon`, `HoverCard` and Tabler icons                                                                                        | read                         | **Reuse its handlers** (`handleTogglePlayPause`, `handleToggleMuted`, `handleVolumeChange`, `handleToggleFullscreen`) and icon set; **new** layout for the bar, with a seek bar |
| Seek math                                | four pure helpers in `src/utils/audio-player.ts:2-31` (open PR #8486); on `main`, only `GeneratedAudioOutput.tsx:12`, `:53-58`                                                                                        | PR file list; read           | **Reuse** if #8486 is on `main` first; if this PR lands first, it adds `src/utils/audio-player.ts` with #8486's four signatures, and #8486 rebases onto it                      |
| Play when visible and current            | the play effect (`EdgeVideo.tsx:300-347`; #7070)                                                                                                                                                                      | read                         | **Reuse** through the handle                                                                                                                                                    |
| Failed autoplay                          | `autoplayFailed` shows the play button when `play()` is refused (`EdgeVideo.tsx:337-340`, `:470-477`)                                                                                                                 | read                         | **Reuse** for a refused unmuted start                                                                                                                                           |
| Position carried from a post             | `src/store/video-playback.store.ts`, `stop()` (`EdgeVideo.tsx:147-155`), resume (`:414-424`)                                                                                                                          | read                         | **Reuse**                                                                                                                                                                       |
| Saved volume and detail-view mute        | `GLOBAL_VOLUME_KEY` (`EdgeVideo.tsx:131`, a stored 0 force-mutes, `:140`); `detailView_defaultMuted` (`ImageDetailCarousel.tsx:331-335`)                                                                              | read                         | **Reuse and respect**; muting sets the gain, never stores 0                                                                                                                     |
| Fetching CDN media                       | `fetchBlob` (`src/utils/file-utils.ts:19-86`): `credentials: 'omit'` (`:29-35`) and an idle timeout, `MEDIA_IDLE_TIMEOUT_MS` (`:2`)                                                                                   | reuse lane                   | **Reuse** its idle timeout and credentials choice                                                                                                                               |
| Video metadata                           | `size`, `duration`, `audio` (`media.schema.ts:7`, `:23-24`), written at upload; optional on older rows                                                                                                                | read                         | **Reuse** for the budget check and the buffer size                                                                                                                              |
| Upload cap                               | `constants.mediaUpload.maxVideoFileSize` = 750 MB (`constants.ts:334`)                                                                                                                                                | grep                         | The ceiling for any budget                                                                                                                                                      |
| What a player may show                   | `video-lengths.ts:6-9` refusals                                                                                                                                                                                       | read                         | **Adopt** those Mediabunny exposes                                                                                                                                              |
| Media lookup for overlays                | `useDrawnMediaBox` (`:80-89`), `mediaContentRectOf` (`media-content-rect.ts:175-183`), `HatTurfLayer.tsx:301`, the carousel drag handler (`ImageDetailCarousel.tsx:362-366`)                                          | grep                         | **Extend:** one exported selector (`img, video, canvas`, skipping the proxy); the rect learns `canvas`                                                                          |
| Sticker clock and editor                 | `useTrackPlayback` (`:31-118`); `StickerMotionEditor` mounts only for a `<video>` while placing (`ImageStickerOverlay.tsx:49`, `:177`)                                                                                | grep; read                   | **Extend** the clock; the player is off while `isPlacing`                                                                                                                       |
| Media URL, retry, session storage        | `resolveEdgeUrl` (`edge-url.ts:287`), `backoffDelay` (`src/utils/backoff.ts:14`), `useStorage` (`src/hooks/useStorage.ts:47`)                                                                                         | read                         | **Reuse**                                                                                                                                                                       |
| Feature flag                             | Flipt-backed entries; static fallback (`feature-flags.service.ts:1282-1300`); `stickerVideoTracks` (`:626`)                                                                                                           | read                         | **New entry** like `stickerVideoTracks`                                                                                                                                         |
| Client events                            | Faro `pushEvent` with a sample rate (`src/utils/faro/feedDrop.ts:25-35`), cohort-gated by `faro`                                                                                                                      | read                         | **Reuse**                                                                                                                                                                       |
| Demux / decode library                   | none in the repo                                                                                                                                                                                                      | dependency grep, lockfile: 0 | **New dependency:** `mediabunny` (MPL-2.0, zero dependencies), pinned; its `CustomSource` takes the sequential reader                                                           |
| Web Audio                                | `AudioWaveform.tsx:25-33` creates an `AudioContext` for a waveform; no AudioWorklet in the repo                                                                                                                       | grep                         | **New:** the player and its output worklet                                                                                                                                      |
| Worker and worklet scripts               | `scripts/build-workers.mjs` bundles `src/workers/*` to `public/workers/*.js`; the URL carries the build id (`useFileHash.ts:10-14`); `static-asset-cache-headers.test.ts` covers the headers                          | read                         | **Extend:** one more entry, the audio worklet, loaded with `audioWorklet.addModule` from its static path                                                                        |
| Browser detection                        | `IN_SAFARI` from the user agent (`EdgeVideo.tsx:73-74`)                                                                                                                                                               | git grep                     | **Extend:** an `IN_FIREFOX` beside it, for the error-state proxy                                                                                                                |

**History:**

- Upstream PRs (`repo:civitai/civitai is:pr`): `gapless`, `WebCodecs`, `mediabunny` and `MediaSource video`
  return 0; `seamless loop` returns 3 PRs, all about app blocks.
- Nearest prior work: #1550, #2760, #5193, #7070, #8108, #8177, and #7449 (cosmetic animations).
- `git log -S` for `crossOrigin`, `mediabunny`, `VideoDecoder`, `AudioDecoder`, `MediaSource` and
  `createMediaElementSource` over the media folders: 0 hits.

None attempted a seamless loop.

@ai: the task tracker wasn't reachable from the drafting machine; ask the owners for any task on video
loop seams.

## Design

### Where it engages

`ImageDetailCarousel` passes `seamlessLoop` through `EdgeMedia` to `EdgeVideo`. The prop defaults to
`false`, so post pages, feeds, `CsamHeldMedia` and every other `EdgeVideo` user are untouched.

### Eligibility

`EdgeVideo` renders the player when all of these hold, and exactly today's element otherwise:

- `seamlessLoop` is set, the clip loops, and the flag is on;
- this tab hasn't already fallen back this session;
- the source is a CDN video (not a passthrough URL, YouTube or Vimeo);
- the viewer hasn't turned on "Native Video Controls";
- no sticker is being placed on this image (`isPlacing`);
- the stored `metadata.size` is present and at most 128 MiB (older rows can lack it, and those keep
  `<video loop>`);
- the browser has `VideoDecoder`, plus `AudioDecoder` when the file may have audio.

At first play, the player also falls back if any of these fail:

- exactly one video track and at most one audio track, both passing `canDecode()`;
- track ends within one video frame of each other, and a finite loop length of at least 0.25 s;
- an `AudioContext` at the audio track's sample rate when sound is needed. Every measurement ran that
  way; other rates through per-buffer resampling are untested.

### Lifecycle

- **Prefetch.** With the flag on, once the detail view knows its active media is a video, import the
  Mediabunny chunk. Nothing is prefetched for images or with the flag off.
- **Mount of the active slide.** The play effect plays the active slide straight away.
  - The sequential download starts at once: the reader doesn't need the chunk, so a cold chunk loads
    alongside the first bytes rather than before them.
  - Open the input when the chunk is in, with a 10 s deadline over the import and the open.
  - Draw the first frame as soon as it's decoded.
  - Neighbouring slides fetch nothing until active, as today.
- **Starting muted** (the default) runs on a `performance.now()` clock, and playback starts once two
  frames are ready. No audio is decoded until unmute.
- **Starting unmuted** (the viewer's remembered choice):
  - the `AudioContext` starts at the track's sample rate, and playback starts once 0.3 s of audio is
    queued in the worklet (0.8 s when resuming after a stall);
  - if the page isn't allowed to play sound, the player sets today's `autoplayFailed` state (the play
    button), and the click starts it.
- **Unmute.** Resume or create the `AudioContext` and anchor its timeline to the current position. The
  mapping comes from `getOutputTimestamp()`, so the picture doesn't jump. Audio joins about 150 ms
  later at the matching sample, and from then on the picture follows the audio clock. Muting sets the
  gain to 0 and keeps the clock.
- **Returning to a hidden tab.** The audio carries on while the tab is hidden; the picture doesn't,
  because the tab gets no animation frames. When the next queued frame is more than 0.5 s behind the
  clock, the video pump restarts 0.3 s ahead of it, as a seek does but for video only. The picture
  holds its last frame until then (0.3 s measured) instead of fast-forwarding, and the audio isn't
  held for it.
- **Waiting on the network** is not a failure. The clock holds and releases once the reader and the
  decoders are ahead again, as a media element waits.
- **Downloads stop when nothing needs them.**
  - When a slide unmounts or its input is disposed, its download is aborted, as a removed media element
    stops loading.
  - The bytes received are kept with the input, and the download resumes from the last byte if the slide
    becomes active again.
  - A viewer who skims through slides downloads only what they watched.
- **Inputs are kept** while their slide is mounted, and after it unmounts until the budget needs the
  room.
  - The page-wide registry holds one input per URL, reference-counted.
  - Its budget is 256 MiB, two files at the 128 MiB cap. Past it, the least-recently-played input is
    disposed, and everything goes when the detail view closes.
  - Keeping them matters because the CDN's responses can't be reused by the browser's cache.
- **Pause:** hold the clock; keep what the worklet has queued, the decoders and the input.
- **Unmount** (blur by the content guard, slide change, dialog close, fallback): disconnect the
  worklet, close the `AudioContext` and the decoders, abort the download, and release the input's
  reference.

### The player

A new `src/components/EdgeMedia/SeamlessLoopVideo.tsx`, a pure scheduling module, the sequential reader
and the input registry beside it.

- **Reading.** A Mediabunny `CustomSource` with the MP4 and WebM demuxers only, and the container taken
  from the bytes:
  - One download from byte 0 into a buffer of the stored `metadata.size`, serving reads as the bytes
    arrive, with `credentials: 'omit'` as `fetchBlob` uses.
  - The response's `Content-Length` must equal that size. On a mismatch, or if more bytes arrive than
    it allows, the player falls back without writing past the buffer.
  - A read far ahead of the download (the index at the end of the file) fetches its own 512 KB chunk and
    keeps it.
  - A failed download, or one idle for `MEDIA_IDLE_TIMEOUT_MS`, resumes from the last byte received:
    `backoffDelay`, 3 attempts, no retry on a 4xx; then fallback.
- **Loop length `D`** is the shorter track's end. Pass _n_ starts at T0 + n·D, in whole samples.
- **Audio** (when sounding). `AudioBufferSink` buffers are placed at exact sample positions and
  written out by an AudioWorklet, not by `AudioBufferSourceNode`s, which Chrome garbles when they start
  during playback (Measurements):

  - decode from the track's first timestamp, so the priming packet warms up the decoder;
  - trim before 0 (priming) and after `D` (padding);
  - merge contiguous frames into chunks (0.1 s while less than 0.5 s is queued, 0.5 s after) and post
    each to the worklet as its start frame and channels, transferring the arrays, about 1.5 s ahead;
  - the worklet copies each chunk's samples into the render quantum that covers its frames and plays
    silence where nothing is queued; a chunk that arrives after its first frame has played counts the
    frames it missed as starved;
  - a seek, or the end of a pass with Loop unchecked, clears its queue.

  The placement and merge rules are a pure function with its own test. The worklet is a few dozen
  lines with no state beyond its queue.

- **Video.** `VideoSampleSink` at the file's own resolution, as the media element decodes the
  original file today (`original: true`, `image-detail-main-media.ts:40`), with no new cap: the
  browser scales the canvas, and full screen is as sharp as the element's. Each decoder frame is drawn
  into a `<canvas>` (`aria-hidden`, since the proxy carries the semantics) when the clock reaches it,
  then released, so only the three queued frames are held, as a media element holds a few. A pool of
  copied canvases would hold six full-size copies (about 200 MB at 4K).
- **The proxy `<video>`.** Over the canvas lies a `<video>` element:
  - It has the same box, `opacity: 0`, the file's URL (the one today's element plays) as `src`, `muted`,
    `disablePictureInPicture`, `loop`, and `data-seamless-proxy`. It never plays the file.
  - **In Firefox** it also has `crossOrigin="use-credentials"` and `preload="metadata"`. The CDN's
    redirect answers `Access-Control-Allow-Origin: *`, which a credentialed request must refuse, so the
    element settles in its error state after one empty request. Firefox then greys out Play/Pause,
    Mute, Speed, Show Controls and Full Screen, and its save items still use the file's URL.
    If the proxy ever fires `loadedmetadata` or `progress` (the CDN let the request through), it
    drops to the unloaded form below through the emptying routine (setting `preload` alone doesn't
    abort a load already running) and reports `seamless-loop-fallback` with reason `proxy-loaded`.
  - **Elsewhere** it is unloaded: `preload="none"`, set last, after any props spread. Today's element
    sets `preload` to `'auto'` in Safari (`EdgeVideo.tsx:463`), which would download a second copy.
    The error state stays Firefox-only: in Chrome it breaks "Save video as" and "Open video in new tab"
    (the requester's hand check). In Safari the unloaded form passed the requester's hand check.
  - It takes what today's element takes: the click that toggles play, drag-to-add when there are no
    controls, and the right-click, which therefore opens the browser's own video menu.
  - Menu items that act on the element are handed to the player or undone:
    - Play, where a menu offers it on the unloaded proxy (Safari, if at all), resumes a paused clip.
      The proxy is paused at once and emptied (`removeAttribute('src')`, `load()`, and `src` restored in
      a later task), which cancels the download `play()` starts; a pause or `load()` alone doesn't
      (Measurements). On the error-state proxy, `play()` is refused outright;
    - Mute/Unmute, where offered, goes to the player's gain, and the proxy's `muted` follows the
      player's so the menu offers the right one; the proxy holds no data, so it has nothing to sound;
    - Loop is honoured: unchecked, the player plays to the end and stops, as today's element does. The
      stop comes from the schedule (no next pass is scheduled), not a timer;
    - Show controls is greyed out (Firefox's error state, Chrome's own menu). Where a menu offers it
      (Safari's), it pins the bar until the menu's Hide Controls. The proxy carries `controls` only
      while a menu is open, so the menu reads the bar's state and the browser's own controls are
      never live under the picture;
    - Full Screen, where offered (Safari's), does nothing: while a menu is open the proxy is an open
      popover, held in place, which can't go full screen. The bar's button is the player's full
      screen (Acceptance runs: The video menu in Safari);
    - a speed change, where offered, is undone (see Decisions);
    - Take Snapshot (Firefox) and Chrome's frame items are greyed out (Decisions).
  - The bar sits above the proxy, so its buttons are unaffected.
- **Handle.** A small media-element-like object:

  - members: `play()`, `pause()`, `paused`, `currentTime` (within the loop), `duration`, `muted`,
    `volume`, `hasAudio`;
  - events: `play`, `pause`, `playing`, `waiting`, `timeupdate`, `volumechange`, `seeked`,
    `loadedmetadata`, `loadeddata`, `canplay`.

  The bar, the play effect, the resume store, `stop()` and stickers drive it. `EdgeVideo`'s `ref`
  holds the handle, because the strip's handlers read `ref.current` as the media element
  (`EdgeVideo.tsx:109`, `:163-168`, `:215-245`): `paused`, `play()`, `muted`, `volume`. The proxy has
  its own ref; on it, `paused` is always true, so a click through it would never pause.

- **Controls.** One bar for every player clip, modelled on the browser's video controls:

  - a full-width seek bar, then play/pause, mute with a volume slider on hover, elapsed and total time,
    and download and full screen on the right;
  - download is `DownloadImage` with the toolbar's props (`ImageDetail2.tsx:558`), passed in by
    `ImageDetailCarousel`, which has the image; the toolbar's button stays;
  - the strip's handlers and the app's Tabler icons, on a dark gradient along the bottom;
  - it hides 2.5 s after the mouse stops during playback, and stays shown while paused.

  Full screen takes the player's container, so the bar stays with the picture.

  A seek uses the seek math above, with one seek in flight. It holds the clock, clears the worklet's
  queue, re-anchors at the target in the same pass, and restarts both pumps there. It resumes once
  0.3 s of audio is queued, as a start does. While a seek's reads are beyond the download, the main
  download pauses so they get the link (the 6.2 s case in Measurements); the acceptance run compares
  that seek with native's.

- **Watchdog.** Fall back only for failures that aren't the network: no new frame for 3 s while data has
  arrived and the clock is running. Audio the worklet had to play as silence is a stall, not a failure
  (Risks).
- **Fallback.** Render exactly today's element with today's props (no `crossOrigin`), and resume at the
  current position through the resume store. Remember the fallback for the tab's session
  (`useStorage`). Causes:
  - a failed import;
  - the import-and-open deadline is missed;
  - an eligibility check fails;
  - a read, size or decode error;
  - the watchdog fires.
- **Development-only measurement hook.** In non-production builds, the player dispatches a
  `seamlessloop:pass` event with each pass's scheduled start, for the acceptance meter.

### What changes in existing code

- `EdgeVideo.tsx`: choose player or element; run the play effect, failed autoplay and resume through
  the handle; render the browser-style bar for player clips with the strip's handlers; add `IN_FIREFOX`
  beside `IN_SAFARI`.
- `src/workers/seamless-audio.worklet.ts` (new) and one entry in `scripts/build-workers.mjs`, served
  from `public/workers/` with the build id in its URL: `fileHashWorkerUrl` (`useFileHash.ts:10-14`)
  becomes a shared `workerUrl(name)` that both use; `static-asset-cache-headers.test.ts` imports it
  directly, with no alias kept.
- The strip's volume `HoverCard` (`EdgeVideo.tsx:496-528`) moves into a small component that the strip
  and the bar share.
- `EdgeMedia.tsx`: pass `seamlessLoop`.
- `ImageDetailCarousel.tsx`: set `seamlessLoop`, prefetch the chunk for an active video, pass the bar's
  download button (`DownloadImage` with the image's `url`, `type` and `name`), and drop the player's
  downloaded files when the detail view closes.
- `useTrackPlayback.ts`, `ImageStickerOverlay.tsx`: the sticker clock takes the handle when the media
  is the proxy (`seamlessHandleOf`).
- Not changed after all: `useDrawnMediaBox.ts`, `media-content-rect.ts`, `HatTurfLayer.tsx` and the
  carousel's drag handler. The proxy lies exactly on the picture, and an unloaded `<video>` reports a
  natural size of 0, for which `mediaContentRect` returns the element's own box
  (`media-content-rect.ts:135`), so the overlays, the hat and the drag measure the picture through it.
- `feature-flags.service.ts`: the flag. `package.json`: `mediabunny`, pinned.

Post pages, `PostImages.tsx` and `PostStickerOverlay.tsx` are not changed.

### Built

What the build added or changed against the design above, each found while building or testing it:

- **Which player, decided after mount.** The server render and the first client render show neither
  the player nor `<video>`, so hydration matches and no `<video>` starts loading a file the player
  will. Without `VideoDecoder`, `AudioDecoder` and `AudioWorkletNode` as functions, or after a fallback
  in this tab's session, `EdgeVideo` renders today's element.
- **The proxy's position and opacity are inline styles**, not classes: the menu and the overlays rely
  on it covering the picture.
- **Fallback reasons:** the download's own errors are `read`, a size mismatch is `size`, anything else
  that stops the player (an unrecognised file, a decoder error) is `decode`.
- **Start-up events** are sampled at 0.1, with the rate on each event.
- **A pause while the file is still opening wins** over the `play` that opened it, and the resume
  store's seek, made from the `loadedmetadata` handler, supersedes the pumps' first start.
- **The reader's download loops carry a generation,** so a paused one can't carry on next to its
  replacement, and overlapping far reads resume the main download once the last one ends.
- **Today's element after the player choice still autoplays.** It attaches a render after mount, when
  none of the play effect's other inputs change, so it never played (found on the local app); the
  effect now also re-runs when the choice settles or the player falls back, with a regression test
  that fails without it. A fallback's `<video>` keeps `EdgeVideo`'s `ref`: the player's unmount
  clears only its own handle.
- **The worklet keeps its own frame clock.** Chrome sometimes hands a worklet the previous quantum's
  `currentFrame` again, and the player replayed 4 ms of audio in place of the next (Measurements: Found
  and fixed). Each quantum now starts at least one quantum after the last, with a unit test that fails
  without it.
- **A released slide stays stopped.** A slide released while one of its far reads was out started
  downloading again when that read returned. A pause now also clears the reader's paused-for-a-far-read
  state, with a unit test that fails without it.
- **A player disposed while its file opens starts nothing.** Moving on before the file had opened left
  its audio context open and its timer, frame loop and decoder started. Opening now stops once the
  player is disposed, with a browser test that fails without it.
- **An unmuted start holds its clock until it plays**, **hidden with sound on, the picture keeps
  up**, and **an unmute doesn't stall its own clock** (Acceptance runs: Found and fixed), each with a
  browser test that fails without it.
- **v6.8, the requester's decisions** (Acceptance runs: The requester's decisions): a muted start
  makes its audio context before its clock starts, and the picture follows the audio clock with
  rate-limited corrections, each with a browser test that fails without it. v6.8 also decoded in
  software in Firefox, with hardware catching up after a seek and a frame-size limit; v6.9 removed all
  three.
- **v6.9, WebGL and 60 fps** (Acceptance runs: WebGL and 60 fps): frames are drawn through WebGL 2
  (`video-renderer.ts`), with the stored rotation and flip applied as Mediabunny's 2D draw applied
  them; without WebGL 2, or when the context is lost, the player falls back to today's element; each
  vsync shows the frame nearest it on the clock. A disposed player leaves the canvas's context alive
  for the next one: the first version lost it, and React's development double mount then fell back
  on every page. Each of these has a browser test that fails without it.
- **v6.10, Safari's video menu** (Acceptance runs: The video menu in Safari): its Show Controls pins
  the bar until its Hide Controls, and its Full Screen does nothing. Each has a browser test that
  fails without it.
- **Unchanged, as today's element behaves** (checked side by side on the local app, Chrome):
  - opened directly with the detail view's remembered unmute, neither autoplays: Chrome allows sound
    only after a click on the page, and the play button shows; arriving by a click plays at once;
  - entering or leaving full screen plays a video the viewer paused: `EdgeVideo`'s shared play effect
    re-runs on full-screen changes. Left as is at the requester's choice.

Run so far, on this machine:

- unit, `src/components/EdgeMedia/seamless-loop/__tests__/`: 12 of 12. They include two passes of a
  synthetic clip placed, merged and rendered through the worklet's copy step, sample for sample, with
  the ±1024 control turning it red, and a render through the frame clock while the reported frame
  repeats;
- browser (Chromium, a VP9/Opus clip encoded in the test), `SeamlessLoopVideo.browser.test.tsx`: 18
  of 18: the player loops past one pass; the centre of the picture is the proxy, and a menu Play reaches
  the player and leaves the proxy unloaded and idle; the menu's Show Controls keeps the bar up until
  its Hide Controls; the menu's Full Screen does nothing while the menu is the video's; an unrecognised file falls back to `<video loop>`, and so do a browser without WebGL 2 and a lost
  WebGL context; a canvas whose player was disposed plays a new one;
  a player disposed while opening leaves no audio context open; an unmuted start whose audio arrives
  slowly starts from the beginning; an unmute joins the sound without a stall; back from a hidden tab
  with sound on, the first frame drawn is the clock's; an unmute keeps the picture moving when the
  audio context is slow to make; an output clock that jumps still has every frame drawn in turn; at
  the screen's own frame rate every frame is shown in turn, however late each callback runs; a video
  stored rotated is drawn upright; no
  `VideoDecoder`, or no opt-in, gives today's element. The audio tests serve the worklet's source,
  since CI's component run doesn't build `public/workers`;
- the existing browser suites around the change (`EdgeVideo`, `useDrawnMediaBox`, `HatTurfLayer`,
  the detail carousel, the sticker overlay and timeline): in one parallel local batch, 4 tests time
  out, the same 4 on the code before this change; each file passes on its own. The new proxy test
  times out in that batch too, as the layout-sensitive `useDrawnMediaBox` test does, and passes on
  its own;
- `pnpm run typecheck` and ESLint on every changed file. On v6.8, and again on v6.9: the production
  build's type check, ESLint and Prettier on the changed files, the unit tests (12 of 12), and the
  `EdgeVideo` and detail carousel browser suites, each file on its own: all pass.
- v6.10: `pnpm run typecheck` (0 errors), ESLint and Prettier on the changed files, and each browser
  file on its own: `SeamlessLoopVideo` 18 of 18, the three `EdgeVideo` files 18 of 18, `TextSlide` 4
  of 4. `TextSlide`'s carousel test had failed since the carousel began reading flags for the player;
  it now renders inside the real `FeatureFlagsProvider`. The frame-rate test failed 3 of 3 on its own
  at 20 fps: its stubbed vsyncs ran on timers up to 16 ms late, so it skipped vsyncs, and the frames
  missing were exactly theirs. At 10 fps it passes 3 of 3, and still fails on the old frame picking.

**The local app** (no PR preview exists for a fork: previews deploy only branches in the civitai
repository, behind a member's `preview` label):

- the repository's Docker services (Postgres, Redis, Meilisearch, ClickHouse, Mailpit), its migration
  runner, and the dev server through the `dev-server` skill, with
  `FLIPT_LOCAL_OVERRIDES=seamless-video-loop=on`;
- an image location pointed at a stand-in CDN that answers like the real one (a 301 with
  `Access-Control-Allow-Origin: *`) for the two test files, and redirects anything else to the real CDN;
- a post with the two videos inserted by hand: the seed fails on a column a missing migration should
  add, and the committed migrations don't produce today's schema, so the local database also got the
  additive part of a schema diff. Local only; nothing outside it is touched.

On it, both videos played through the player at their native resolution, looped, and passed the
requester's hand check apart from the two behaviours above, which today's element shares.

The whole-playback check with its ±1024 control, the hidden tab, start-up against the bar, bytes, the
refused start, the unmute handoff and sync have run on it in Chrome, Edge and Firefox (Measurements:
Found and fixed; Acceptance runs), with the meter injected into the page. macOS Safari passed the hand
check; iOS Safari is skipped at the requester's choice (Decisions). Edge's right-click menu and its
items passed the requester's hand check, and so did Safari's Show Controls and Full Screen as built
(v6.10). v6.7's three open items are decided and built (Acceptance runs: The requester's decisions).
v6.9's Chrome hold as the audio output starts, in 2 of 3 unmutes of the 60 fps clip, didn't recur in
26 runs on Chrome 158 with the player unchanged; v6.9 ran on Chrome 157. Resolved at the requester's
call (Acceptance runs: WebGL and 60 fps). Nothing is open.

## How it ships

One PR from the fork's `seamless-video-loop` branch to `civitai/civitai` `main`.

**Flag.** `seamlessVideoLoop: { availability: ['mod'], fliptKey: 'seamless-video-loop' }`, like
`stickerVideoTracks`:

- On for everyone at release, through a Flipt rollout set when the PR deploys.
- The static `['mod']` only means that a Flipt that can't answer falls back to today's player for
  everyone except moderators.
- macOS Safari passed the requester's hand check; iOS Safari is unchecked at the requester's
  choice (no device), so its read-back at Flipt-on is the first reading.

**The brake.**

- The owners set the flag off in Flipt: delete its rollouts and set `enabled: false`.
- It reaches servers within the 60 s config poll plus the evaluation-cache TTL, and only new page loads.
- During a Flipt outage, running servers keep their last state.
- The flag stays as the brake.

**Read-back:**

- Events: `seamless-loop-start` (sampled, with its sample rate on the event, as in `feedDrop.ts`) and
  `seamless-loop-fallback` (every one, with reason and browser family). The `proxy-loaded` reason is a
  changed CDN, not a failed player: it is read on its own and left out of the rate below.
- Read per browser family and reason at Flipt-on, +1 h and +24 h. The rate is fallbacks ÷ (sampled
  starts ÷ sample rate).
- Fewer than 500 sampled starts for a family is "no reading". A family whose start count drops against
  the day before also counts as failed.
- Pull the brake if a family with a reading exceeds 5%, or if a decoder-stall reason appears in a
  family that passed pre-merge testing.
- `seamless-loop-start` also carries first-frame and playing ms from mount. At +24 h, read p50 and p75
  per family against the native medians measured before merge. With every start on the player there is
  no live native baseline, so this catches a gross miss only; the start-up bar is met before merge.

**Revert.** It leaves no state beyond the per-session fallback note. Reset the Flipt key when reverting.

## Tests

- **Unit (pure, no mocks):**
  - the buffer-placement rule across a loop boundary: consecutive buffers contiguous to the sample,
    priming and padding trimmed, pass n+1 exactly n·D after pass n, and the anchor at unmute;
  - the merge rule: chunks are contiguous runs of placed frames, a gap or overlap (the ±1024 controls)
    starts a new chunk, and the chunk size follows how much is queued;
  - the worklet's copy step, run on plain arrays: a chunk lands at its frame within a quantum, two
    chunks meeting inside one quantum leave no gap or overlap, and uncovered frames are counted;
  - the worklet's frame clock: rendered with a reported `currentFrame` that repeats, as Chrome's
    sometimes does, each quantum still plays its own samples;
  - the sequential reader's rules: a read waits for bytes, a far read takes a side chunk, a size
    mismatch fails, and a resume asks for the next byte.
- **Browser (component project, VP9/Opus WebM fixtures, since the CI Chromium has no H.264/AAC):**
  - In the detail carousel with the flag on, the player draws more frames than one pass holds. This
    fails if the feature is deleted.
  - The element under the picture's centre (`elementFromPoint`) is the proxy `<video>`, carrying the
    file's URL. Firing its `play` reaches the player and leaves the proxy paused, unloaded
    (`readyState` 0) and not loading (`networkState` idle), with its `src` back. This fails if the
    emptying is reduced to a pause: in the probes, a pause alone either held data or sat loading at
    `readyState` 0, so `readyState` alone would miss it.
  - The bar's seek moves the position to the target and keeps playing; its full-screen button puts the
    player's container in full screen.
  - A decode error resumes `<video loop>` at the current position.
  - A player disposed while its file opens leaves no audio context open.
  - An unmuted start whose first decoded audio is held back 300 ms starts within 0.1 s of the file's
    start: its clock stayed held while it waited.
  - An unmute during playback joins the sound without a `waiting` stall, with the first decoded audio
    held back 30 ms, longer than the player's 25 ms check.
  - Back from a hidden tab with sound on (no animation frames, `visibilityState` hidden), the first
    frame drawn is the clock's, not the resync's target 0.3 s ahead.
  - With an audio context constructor that holds the main thread for 250 ms, an unmute leaves no
    gap of 200 ms between draws: the context was made before the clock started.
  - With the output timestamp stepping 0.2 s back and forth every 0.3 s, at most one frame in 2 s is
    skipped; the picture following the raw estimate skips one at each forward step.
  - Without WebGL 2, and after the WebGL context is lost, the element is today's `<video loop>`.
  - A canvas whose player was disposed plays a second one: the context is kept, not lost.
  - With the clip's frame rate equal to the vsync rate (10 on 10 Hz: the test browser draws WebGL in
    software, and its timers fire up to 16 ms late on Windows, which must stay within a vsync) and
    callbacks running 2 ms and 80% of a vsync late in turn, every frame is shown in turn; picked when
    the callback runs, every other frame is skipped.
  - A clip stored 64×32 and rotated 90° draws into a 32×64 canvas with the frame's left side on top.
  - The menu's Show Controls, as Safari's acts (a `contextmenu` event, then `controls` flipped): the
    bar stays up past its hide delay with the mouse still; Hide Controls lets it hide; `controls` is
    off between menus.
  - A menu opened on the proxy: the proxy keeps its box and is the hit where the menu opened; a
    full-screen request on it from a key is refused, with no `fullscreenchange`; a move where the
    pointer already is keeps the hold, and a move elsewhere ends it.
  - With no `VideoDecoder`, the element is exactly today's.
  - A post page's video is exactly today's.
- **Existing suites** stay green with the flag off: `EdgeVideo*.browser.test.tsx`,
  `ImageDetailCarousel*.browser.test.tsx`, and the sticker and hat overlay browser tests.
- **Run, not mocked**, in a production build, with a pass value for each check. The real component runs
  under each browser's own autoplay policy, in Chrome, Edge, Firefox, macOS Safari and iOS Safari
  (Simulator). Open `/images/[id]`, leave it muted for 2 loop points, then click unmute and measure at
  least 3 more, with the meter injected by an init script that reads pass starts from the development
  hook (a non-production build for the meter runs). The PR records each number:
  - relative and absolute continuity within ±1 sample of 0 (after the known decoder bias), with the
    skip-priming and ±1024 controls reading what they should;
  - **whole playback:** every sample of at least 30 s, with and without a seek, matches the reference
    at its scheduled position (no window off by more than 1e-3), in each browser, on the 48 kHz test
    clip and a 32 kHz upload (Measurements: Clip, The real upload). A pass that starts mid-stream,
    after an unmute or a seek, is compared with a decode started where the player's starts (two
    frames before its first sample), because a file with PNS decodes differently mid-stream
    (Measurements: Why); its distance from the from-start decode is logged. Positive controls: a
    build with `AudioBufferSourceNode`s reads bad windows in Chrome, and the unfixed worklet under
    graph contention reads wrong quanta;
  - no silence at a loop point beyond the file's own, and after a seek, none beyond the seek's own;
  - **start-up against the requester's bar.** For each condition (muted and unmuted, chunk cold and
    warm, a fast link and 25 Mbit/s) the median of 5 runs, measured from mount with the import
    included, for the first frame and for playing: better than native, or worse by no more than 0.5 s;
  - a refused unmuted start shows today's play button;
  - the frame hold at the unmute handoff within the normal frame time, with the join at ±1 sample;
  - server-counted bytes: one copy of the file in total for a file within budget, also after a menu
    Play (the proxy shares the file's URL, so only the total can be checked), and a slide that unmounts
    stops downloading (the count stops growing). In Firefox, the proxy adds exactly one request with no
    video bytes;
  - by hand in each browser: right-click shows the video menu, "Save video as" saves the file, and each
    item does what the Design says (Firefox: Play/Pause, Mute, Speed, Show Controls and Full Screen
    greyed out; Safari: Show Controls pins the bar until Hide Controls, and Full Screen does
    nothing); the bar's full screen shows the picture as sharp as today's;
  - after 5 minutes with the tab hidden, the same continuity and silence results, and on return the
    picture shows the clock's frame within 0.5 s without drawing the missed frames;
  - audio within the ITU-R BT.1359 detectability window of the picture (no more than 45 ms early or
    125 ms late). Method: a fixture with a white flash frame and a click at the same timestamp every
    second, comparing the flash's draw time with the click's output time.

## Rejected alternatives

All measured above unless noted:

- **Native loop:** 102 ms (Chrome/Edge).
- **Native loop with audio routed through Web Audio:** 21–24 ms gap and an 83 ms hold; "still slightly
  noticeable".
- **Seeking to 0 a frame early:** still a seek. Not measured; ruled out by the requester.
- **Web Audio sound over a `<video>` picture:** two clocks drift; "drift is unacceptable".
- **Two elements:** broken controls (requester), plus about 37 ms of overlap per loop.
- **MSE:** seamless only in Chromium, through a workaround the spec doesn't guarantee. In Firefox, one
  AAC frame of real audio becomes silence every loop, and WebM fails there.
- **Mediabunny's `UrlSource`:** about 0.9 s slower to start than native in Chrome on the real CDN.
- **A custom right-click menu:** it would look unlike the browser's; the proxy gives the real one.
- **One `AudioBufferSourceNode` per decoded frame** (v5's output): clicks in Chrome in every run.
  Merging frames into 0.5 s sources still clicked in the player. Measured above.
- **Greying out Firefox's menu without a request:** an empty `MediaStream` as `srcObject` raises no
  error; a `Blob` or `MediaSource` there is rejected. Measured above.
- **Showing the canvas in the proxy during Firefox's menu Full Screen:** it worked, but the greyed-out
  menu removes the need.
- **Drawing the player over the full-screen proxy for Safari's menu Full Screen** (v6.10): the bar
  can't work there, and in Safari a click didn't pause.
- **Leaving the menu's full screen at once** (v6.10): on a Mac the way in and out is "very
  noticeable" (requester). It stays only as the fallback should a request get through.
- **Handing the menu's full screen to the container** (v6.10): the two stack, and leaving returns to
  the empty proxy; in Safari the menu's request also uses up the activation it needs.
- **Re-encoding at the CDN:** the CDN isn't in this repo; out of scope per the requester.

## Disagreements with review

- **Registering the player with `media-overlap-detector.ts`** (reuse lane, round 1): declined, and
  accepted in round 2.
- **`crossOrigin` on every eligible `<video>`** (scale lane, round 1): declined, and accepted in
  round 2.
- **Disposing inputs on leaving view** (v2): withdrawn after the scale and safety lanes showed the CDN's
  responses can't be reused by the cache.
- **Keeping the proxy muted after a menu Unmute** (safety lane, v5.2): declined, because the menu would
  then offer Unmute while sound plays. The proxy's `muted` follows the player's instead; after a menu
  Play it holds no data (`readyState` 0, measured), so it has nothing to sound. The same note's
  `load()` after the pause was measured and doesn't stop the download; emptying the element does.

## Risks and open questions

- **Start-up margins.** The production build met the bar in every condition, the worst 275 ms inside
  it (Acceptance runs: Start-up), but against a stand-in CDN on the same machine. On the real CDN the
  last measurement is the worklet output's, worst +268 ms (Start-up, unmute and autoplay). If a later
  measurement misses the bar, the first remedies are:
  - put a `modulepreload` for the chunk in the `/images` shell when the page's main media is a video
    and the flag is on;
  - fetch the index at the end of the file in parallel with the first bytes, since the size is known
    before any request;
  - start playback on one decoded frame instead of two.
- **Behaviour changes** (Decisions, What still changes): the requester accepted the speed and frame
  items, and asked for the greyed-out menu items and the browser-style bar. The error-state proxy stays
  Firefox-only, since in Chrome it breaks two of the three save items (hand check).
- **The Firefox proxy relies on the CDN refusing a credentialed request.** Its redirect answers
  `Access-Control-Allow-Origin: *` today. If the CDN ever allowed credentials, the proxy would load the
  file's metadata, and the menu items would come back. The proxy watches for that (`loadedmetadata` or
  `progress`), drops to the unloaded form, and reports it as `proxy-loaded`, so the change shows in the
  read-back rather than only at acceptance.
- **Repeated render quanta in Chrome** (Measurements: Found and fixed). The merge gate, 30 runs with
  seeks on the 32 kHz upload in Chrome, passed 30 of 30 on the fixed worklet. Chrome repeated the
  counter 15 times during those captures, so the gate exercised the fix rather than missing the defect
  by chance. Edge and Firefox passed the same check, 12 of 12 runs each (Acceptance runs).
- **Worklet delivery.** Samples reach the worklet as messages, about 1.5 s ahead. A busy main thread
  that delays them past their frame plays silence; the worklet counts those frames, and the player
  treats a count above zero as a stall: it holds the clock, as when waiting on the network. The silence
  meter found none in the measured worklet runs, beyond a seek's own.
- **The v5 Chrome results** were measured at loop points only, and that output clicked elsewhere
  (Measurements). Every audio result that matters to the requester was re-run on the worklet output.
- **iOS Safari is unverified** (the requester has no device), and macOS Safari is checked by hand
  only. WebCodecs audio needs Safari 26+; older Safari falls back.
- **Files with more than one edit** (`video-lengths.ts` refuses them): the requester's 20-edit test
  file played clean in every browser (Acceptance runs). One file, so other edit layouts stay a risk.
- **Power draw: CPU measured in Firefox only** (v6.9, Acceptance runs). On a screen, Firefox's player
  costs 0.23 cores on the test upload and 0.30–0.32 at 1080p60, today's element 0.19 and 0.28–0.33.
  Chrome's and Edge's per-process CPU wasn't readable from outside the browser. In a hidden tab playing sound the
  player keeps decoding the picture (Acceptance runs). Today's element in Chrome and Edge showed the right frame within 34 ms of a
  return on the one-keyframe test file, which it can't do without the same. A silent hidden tab
  decodes nothing.
- **WebGL** (v6.9). A browser or GPU without WebGL 2 gets today's element, and so does a player whose
  context is lost: browsers cap the contexts a page holds and drop the oldest past it. Each player
  has one, kept until its canvas is collected. A video with transparency would be drawn opaque.
  macOS Safari draws through WebGL too, and passed the requester's hand check on it (v6.10).
- **Memory:** kept inputs are capped at 256 MiB; decoders run only for the playing slide.
- **Bundle size.** The full Mediabunny bundle is 723 KB minified (1.65.2); the tree-shaken chunk must be
  measured in the PR.
- **Follow-ups for separate tasks** (each with what closes it):
  - Measure how many uploads loop cleanly. Closed when a count is posted on the task.
  - Watch the CDN hit ratio once the CORS variant is in use. Closed after a week with no drop.
  - Extend the overlap diagnostic if moderators need it. Closed when they confirm either way.
