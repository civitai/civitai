import type { WorkflowStepTemplate } from '@civitai/orchestration-client';
import { z } from 'zod';
import {
  SONG_GENRE_SUGGESTIONS,
  SONG_GENRES,
  SONG_TAG_LIMIT,
  SONG_TAG_MAX_LENGTH,
  isSongGenreTagName,
} from '~/shared/constants/song-genres';
import type { SongGenre } from '~/shared/constants/song-genres';

/** The step that scores a song against the Discogs taxonomy (15 genres, 519 styles). */
export function buildMusicTaggingStep(mediaUrl: string) {
  // The client's step types predate this step.
  return {
    $type: 'musicTagging',
    name: 'tags',
    input: { mediaUrl },
  } as unknown as WorkflowStepTemplate;
}

const scored = z.object({ name: z.string(), score: z.number() });
export const musicTagsSchema = z.object({
  durationSeconds: z.number(),
  genres: z.array(scored),
  styles: z.array(scored.extend({ genre: z.string() })),
});
export type MusicTags = z.infer<typeof musicTagsSchema>;
type Style = MusicTags['styles'][number];

const UNFINISHED = new Set(['unassigned', 'preparing', 'scheduled', 'processing']);

const taggedWorkflow = z.object({
  status: z.literal('succeeded'),
  steps: z.array(z.object({ output: musicTagsSchema })).length(1),
});

export type TaggingResult =
  | { state: 'tagged'; tags: MusicTags }
  | { state: 'running' }
  | { state: 'unusable' };

/** What a tagging workflow returned: its tags, still running, or nothing worth storing. */
export function readMusicTagging(workflow: { status?: string } | undefined): TaggingResult {
  const parsed = taggedWorkflow.safeParse(workflow);
  if (parsed.success) return { state: 'tagged', tags: parsed.data.steps[0].output };
  return UNFINISHED.has(workflow?.status ?? '') ? { state: 'running' } : { state: 'unusable' };
}

/** A stored `Track.musicTags`, when it is one this code can read. */
export function toMusicTags(value: unknown): MusicTags | undefined {
  const parsed = musicTagsSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

// The Discogs-to-site mapping from the tagger's handoff (a first version, not tuned). A style is
// keyed by genre and name together: some names exist under two genres.
const BY_STYLE: Record<string, SongGenre> = {
  'Pop/K-pop': 'K-Pop',
  'Electronic/Synth-pop': 'Pop',
  'Rock/Lo-Fi': 'Lo-fi',
  'Hip Hop/Instrumental': 'Lo-fi',
  'Electronic/Downtempo': 'Lo-fi',
  'Electronic/Chillwave': 'Lo-fi',
  'Rock/Country Rock': 'Country',
  'Rock/Ska': 'Reggae',
  'Electronic/Synthwave': 'Synthwave',
  'Electronic/Vaporwave': 'Synthwave',
  'Electronic/Darkwave': 'Synthwave',
  'Electronic/Hip Hop': 'Hip-Hop',
  'Electronic/Trip Hop': 'Hip-Hop',
  'Electronic/Latin': 'Latin',
  'Electronic/Modern Classical': 'Classical',
  'Funk / Soul/Disco': 'Dance',
  'Blues/Rhythm & Blues': 'R&B',
};
const METAL = ['Thrash', 'Grindcore', 'Goregrind', 'Pornogrind', 'Deathcore', 'Metalcore'];
const PUNK = [
  'Oi',
  'Crust',
  'Hardcore',
  'Melodic Hardcore',
  'Post-Hardcore',
  'Power Violence',
  'Psychobilly',
  'Emo',
];
const COUNTRY = [
  'Country',
  'Bluegrass',
  'Honky Tonk',
  'Hillbilly',
  'Western Swing',
  'Appalachian Music',
  'Cajun',
];
const AMBIENT = ['Ambient', 'Dark Ambient', 'Drone', 'New Age', 'Berlin-School'];
const DANCE = [
  'Dance-pop',
  'Disco',
  'Nu-Disco',
  'Euro-Disco',
  'Italo-Disco',
  'Italodance',
  'Eurodance',
  'Eurobeat',
  'Hi NRG',
  'Hands Up',
  'Disco Polo',
  'Freestyle',
];
const BY_GENRE: Record<string, SongGenre> = {
  Blues: 'Blues',
  'Brass & Military': 'Other',
  "Children's": 'Other',
  Classical: 'Classical',
  Electronic: 'Electronic',
  'Folk, World, & Country': 'Folk',
  'Funk / Soul': 'R&B',
  'Hip Hop': 'Hip-Hop',
  Jazz: 'Jazz',
  Latin: 'Latin',
  'Non-Music': 'Other',
  Pop: 'Pop',
  Reggae: 'Reggae',
  Rock: 'Rock',
  'Stage & Screen': 'Soundtrack',
};

/** The site genre a Discogs style falls under. */
export function toSiteGenre({ genre, name }: Pick<Style, 'genre' | 'name'>): SongGenre {
  const exact = BY_STYLE[`${genre}/${name}`];
  if (exact) return exact;
  if (genre === 'Rock') {
    if (name.includes('Metal') || METAL.includes(name)) return 'Metal';
    if (name.includes('Punk') || PUNK.includes(name)) return 'Punk';
  }
  if (genre === 'Electronic') {
    if (name.includes('House')) return 'House';
    if (name.includes('Techno') || name === 'Schranz') return 'Techno';
    if (AMBIENT.includes(name)) return 'Ambient';
    if (DANCE.includes(name)) return 'Dance';
  }
  if (genre === 'Folk, World, & Country' && COUNTRY.includes(name)) return 'Country';
  return BY_GENRE[genre] ?? 'Other';
}

/** Up to `SONG_GENRE_SUGGESTIONS` distinct site genres, best first. The first fills the genre. */
export function suggestSongGenres(tags: MusicTags): SongGenre[] {
  const styles = [...tags.styles].sort((a, b) => b.score - a.score);
  return [...new Set(styles.map(toSiteGenre))].slice(0, SONG_GENRE_SUGGESTIONS);
}

/**
 * The genres an owner may pick: the suggestions and the genre the song already has (one picked
 * before it was tagged). Every genre for a song never tagged.
 */
export function songGenreOptions(
  tags: MusicTags | undefined,
  current: SongGenre | undefined
): SongGenre[] {
  if (!tags) return [...SONG_GENRES];
  const allowed = new Set<SongGenre>(suggestSongGenres(tags));
  if (current) allowed.add(current);
  return SONG_GENRES.filter((genre) => allowed.has(genre));
}

// From the tagger's handoff: about 3 of the 10 styles score this or more.
const STYLE_TAG_MIN_SCORE = 0.2;

/**
 * The tag names the tagger fills a song with: up to `SONG_TAG_LIMIT` styles at
 * `STYLE_TAG_MIN_SCORE` or more, or the top style when none is. Lowercase, as tags are stored;
 * a style named like a genre is left out (the genre select owns those tags).
 */
export function songStyleTagNames(tags: MusicTags): string[] {
  const styles = [...tags.styles].sort((a, b) => b.score - a.score);
  const passing = styles.filter((style) => style.score >= STYLE_TAG_MIN_SCORE);
  const picked = passing.length ? passing : styles.slice(0, 1);
  const names = picked
    .map((style) => style.name.trim().toLowerCase())
    .filter((name) => name && name.length <= SONG_TAG_MAX_LENGTH && !isSongGenreTagName(name));
  return [...new Set(names)].slice(0, SONG_TAG_LIMIT);
}

export type SongTaggingStep =
  | { action: 'done' }
  | { action: 'read'; workflowId: string }
  | { action: 'tag' };

/** What a request to tag a song does: nothing (tagged, failed recently, or not taggable), read the run in flight, or start one. */
export function nextSongTaggingStep({
  song,
  failed,
  runningWorkflowId,
}: {
  song: { type: string; urlAllowed: boolean; tagged: boolean } | null;
  failed: boolean;
  runningWorkflowId: string | null;
}): SongTaggingStep {
  if (!song || song.type !== 'audio' || song.tagged) return { action: 'done' };
  if (failed || !song.urlAllowed) return { action: 'done' };
  if (runningWorkflowId) return { action: 'read', workflowId: runningWorkflowId };
  return { action: 'tag' };
}
