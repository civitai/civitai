# Knights of New Order: motion and sound

Moved from `apps/knights/CLAUDE.md`.

The design is the Pencil file's M0-M8 storyboards and S1. Motion tokens and easings are in `src/global.css`; shared keyframes (and their reduced-motion fades) are in `src/motion.css`, helpers (`tween`, `skippable`, `reducedMotion`) in `src/lib/motion.ts`.

- Play-loop motion (answer press, image crossfade, reward floaters) is 200ms or less and never gates the submit: the vote posts at the click, nothing waits on an animation end. Milestones (seal stamp, Watch complete, rank-up, knighting) are 600-1200ms and skippable with `use:skippable` (a click or key sets `data-skipped`, which drops every animation under it).
- Reduced motion: `motion.css` redefines each keyframe as an opacity fade and `global.css` caps durations at 150ms and zeroes delays. Do not animate translate, scale or clip outside a keyframe that has a reduced counterpart.
- Sound: `src/lib/sound.ts` (`sound.play(name)`), files in `static/sounds` (.ogg and .mp3, credits in `CREDITS.md`). It plays nothing before the first click, key or touch, swallows every failure, and debounces the `ratings` group together (one sound per press). Each rating answer has its own press (`judgmentSound`: `press-pg` up to `press-blocked`, the plain `press` for other answers) and every skip plays `skip`. Two per-player choices live in localStorage: the master mute (`knights:sound-muted:<userId>`, the speaker button on `/play` and the All sounds switch on `/settings`) and the muted groups (`knights:sound-muted-groups:<userId>`: ratings, gold, bells, trials, rank; the switches under it, dimmed while All sounds is off). A new sound needs both files, an entry in `SOUND_NAMES`, `SOUND_GROUP` and `SOUND_LEVELS`, and a line in `CREDITS.md`. Stamps and smite are silent on purpose.
- Question runs (M11, M12; `routes/play/question-run.ts`, `QuestionTime.svelte`): when the item on screen turns from a rating (or
  nothing) to a yes/no question, a "Question time" card covers the stage for 5 s (200ms entrance, category chip glows once, a
  linear countdown bar) and locks the answers; a click, tap, Space or Enter starts at once. A mouse resting on the card holds
  the countdown, which starts over when it leaves. The first rating after a run carries
  a "Questions done · back to rating" pill for 2.5 s, and the eyebrow glows once. Runs are read from what the page showed, not
  the server's stretch banner, since a stretch spans several bursts. Reduced motion: fades only, "Starting in 5 s" instead of
  the bar. Silent by decision; a sound for it waits for per-player sound choices.
- Rewards: `lib/rewards.ts` turns a status change into the floating "+XP"/"+gold" and the gold sound; both are read in `AppHeader.svelte`.
