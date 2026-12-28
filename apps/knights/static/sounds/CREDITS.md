# Sound credits

Every sound here was made for Knights of New Order: the table below was generated with Civitai's own Sonilo
sound-effect generator (Civitai → Generate → Sonilo, "Sound effect" mode), and the rating presses and skip
were derived from those with ffmpeg (listed after it). No third-party sound files are included.

Edits for every file: mono downmix, trimmed to length, short fade-in and fade-out, peak-normalised to
about -3 dBFS, encoded to Vorbis ogg (q4) and mp3 (96k).

| File | Prompt | Length |
|---|---|---|
| press | Single soft tap of a leather-gloved finger on an old wooden table, very short, dry, close, no reverb, subtle | 0.12s |
| trial-correct | Small bright brass bell ding, single clean strike, warm and pleasant, quick decay, medieval | 0.40s |
| trial-wrong | Soft low wooden knock, muffled and dull, single hit, short, not harsh | 0.46s |
| gold | A few gold coins dropping into a leather pouch, satisfying metallic clink, close and crisp | 1.02s |
| bell | Large cathedral bell, one deep resonant strike with a long warm ring, triumphant, end of a vigil | 2.0s |
| rankup | Medieval war horn fanfare, short heroic brass swell rising to a proud note, grand hall reverb | 2.45s |
| knighting-ring | Steel longsword slowly drawn from a scabbard, then a bright ringing metallic shimmer, ceremonial | 1.46s |

Derived with ffmpeg, then encoded the same way:

| File | Made from | Length |
|---|---|---|
| press-pg, press-pg13, press-r, press-x, press-xxx, press-blocked | `press`, pitch-shifted +8, +5, +2, -2, -5 and -9 semitones at the same length (`asetrate`, `aresample`, `atempo`) | 0.12s |
| skip | Pink noise band-passed to 900-3800 Hz, 25 ms fade-in, exponential 120 ms fade-out: a soft swish | 0.16s |
