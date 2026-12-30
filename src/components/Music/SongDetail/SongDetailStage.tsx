import { SegmentedControl } from '@mantine/core';
import { IconPlayerPauseFilled, IconPlayerPlayFilled } from '@tabler/icons-react';
import clsx from 'clsx';
import type { CSSProperties } from 'react';
import { useState } from 'react';
import {
  useBrowsingLevelContext,
  ViewerBrowsingLevelScope,
} from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { isBlurredLevel } from '~/components/ImageGuard/image-guard-level';
import { Tooltip } from '~/components/MantineOverlays';
import { NextLink } from '~/components/NextLink/NextLink';
import { GuardedSongArt } from '~/components/Music/GuardedSongArt';
import { SongCoverLevelBadge } from '~/components/Music/SongDetail/SongCoverLevelBadge';
import { SongLyrics } from '~/components/Music/SongDetail/SongLyrics';
import { hasSungLines } from '~/components/Music/SongDetail/song-lyrics';
import { ACCENT_FILL, musicAccentVars } from '~/components/MusicPlayer/music-accent';
import { useMoreFromCreator } from '~/components/Music/SongDetail/useMoreFromCreator';
import {
  accentAt,
  Equalizer,
  SongArt,
  songCreatorHref,
} from '~/components/MusicPlayer/MusicPlayerParts';
import type { SongImage } from '~/components/MusicPlayer/PostSong';
import { playSongWithCreatorList, songTrack } from '~/components/MusicPlayer/PostSong';
import { useMusicPlayerCover } from '~/components/MusicPlayer/useMusicPlayerCover';
import { useMusicPlayerStore, useMusicPlayheadStore } from '~/store/music-player.store';
import { useImageStore } from '~/store/image.store';
import { formatPlaybackTime } from '~/utils/audio-player';
import { trpc } from '~/utils/trpc';
import { UNTITLED_SONG } from '~/components/Music/song-card.constants';

const store = useMusicPlayerStore.getState;

const FACES = [
  { label: 'Cover', value: 'cover' },
  { label: 'Lyrics', value: 'lyrics' },
];

// Pencil `VKZHS` scaled up for the instrumental stage (variant c).
const BIG_EQ_HEIGHTS = [48, 80, 36, 64, 96, 52, 72, 40];

/**
 * A song in the image detail view (Pencil `03 Song detail` `bgZ7u`, phone `dVjl0`): the cover with a
 * play button, title and creator, and the lyrics beside it, or an instrumental card when it has none.
 * It plays through the global player with the creator's other songs as Up next, and opening it never
 * starts playback. On a stage narrower than 728px (a phone, or beside the open sidebar on a small
 * window) a song with lyrics shows the cover or the lyrics in the same spot, with a toggle between
 * them, so the lyrics are not a scroll away. `revealed` is the image guard's verdict: until then the lyrics don't show and it
 * cannot be played from here. The cover blurs by its own level, as on the song's cards.
 */
export function SongDetailStage(props: { image: SongImage; revealed: boolean }) {
  // The viewer's level, not the detail page's: the page scopes its tree to the song's own rating.
  return (
    <ViewerBrowsingLevelScope>
      <SongDetailStageContent {...props} />
    </ViewerBrowsingLevelScope>
  );
}

function SongDetailStageContent({ image, revealed }: { image: SongImage; revealed: boolean }) {
  const track = songTrack(image);
  const title = track.title || UNTITLED_SONG;
  const { cover, accent } = useMusicPlayerCover(image.id);
  const { blurLevels } = useBrowsingLevelContext();
  const { nsfwLevel } = useImageStore({ id: image.id, nsfwLevel: image.nsfwLevel });
  // The viewer chose to show this blurred song, so a cover rated no higher doesn't ask again. A
  // locked song can sit below its cover.
  const songShown =
    revealed &&
    !!nsfwLevel &&
    isBlurredLevel(nsfwLevel, blurLevels) &&
    (cover?.nsfwLevel ?? 0) <= nsfwLevel;
  const art = {
    width: 400,
    iconSize: 72,
    className: 'size-full rounded-2xl @[728px]/song-stage:rounded-3xl',
  };
  const moreFrom = useMoreFromCreator(image, { enabled: revealed });
  const {
    data: lyrics,
    isLoading: lyricsLoading,
    isError: lyricsFailed,
  } = trpc.image.getSongLyrics.useQuery({ id: image.id }, { enabled: revealed });
  const isCurrent = useMusicPlayerStore((s) => s.current?.id === image.id);
  const playing = useMusicPlayerStore((s) => s.current?.id === image.id && s.playing);

  const play = (startAtSec?: number) => playSongWithCreatorList(image, moreFrom, startAtSec);
  const togglePlay = () => (isCurrent ? store().togglePlay() : play());
  const [face, setFace] = useState<'cover' | 'lyrics'>('cover');
  const lyricsState = !revealed
    ? 'hidden'
    : lyricsLoading
    ? 'loading'
    : lyricsFailed
    ? 'failed'
    : lyrics && hasSungLines(lyrics)
    ? 'lyrics'
    : 'none';
  // On a narrow stage only: from 728px up the cover and the lyrics sit side by side.
  const toggled = lyricsState === 'lyrics';
  const showLyrics = toggled && face === 'lyrics';

  return (
    // Sized by its own width, not the detail's: beside the open sidebar the stage is the window
    // less 450px, and side by side at 1024px that left the lyrics 86px. 728px keeps them at least
    // 240px beside the cover.
    // A size container so the cover can shrink with the stage's height (cqh): centred, a column
    // taller than a short stage was cut off at both ends.
    <div className="size-full @container/song-stage" style={{ containerType: 'size' }}>
      <div
        data-lyrics-scroll
        data-testid="song-detail-stage"
        className="flex size-full flex-col gap-6 overflow-y-auto px-4 pb-6 pt-1 text-white @[728px]/song-stage:flex-row @[728px]/song-stage:items-center @[728px]/song-stage:justify-center @[728px]/song-stage:gap-10 @[728px]/song-stage:overflow-hidden @[728px]/song-stage:px-16 @[728px]/song-stage:py-10 @[1024px]/song-stage:gap-16"
        style={musicAccentVars(accent) as CSSProperties}
      >
        <div className="flex w-full shrink-0 flex-col gap-3.5 @[728px]/song-stage:w-80 @[728px]/song-stage:gap-[18px] @[1024px]/song-stage:w-[400px]">
          <div
            className={clsx(
              'relative aspect-square w-full shrink-0 rounded-2xl @[728px]/song-stage:size-[clamp(120px,100cqh-170px,320px)] @[728px]/song-stage:rounded-3xl @[1024px]/song-stage:size-[clamp(120px,100cqh-170px,400px)]',
              showLyrics && '@max-[728px]/song-stage:hidden'
            )}
            style={{ boxShadow: `0 20px 60px ${accentAt(40)}` }}
          >
            {songShown ? (
              <SongArt url={cover?.url} {...art} />
            ) : (
              // Unrevealed, the song's own Show also shows its cover.
              <GuardedSongArt cover={cover ?? undefined} explain={revealed} {...art} />
            )}
            {revealed && cover && <SongCoverLevelBadge cover={cover} />}
            {isCurrent && (
              <span className="absolute bottom-3.5 left-3.5 flex items-center gap-2 rounded-[18px] bg-[#141517CC] px-3 py-[7px] text-xs font-semibold">
                <Equalizer playing={playing} />
                {playing ? <PlayingTime /> : 'Paused'}
              </span>
            )}
            {revealed && (
              <Tooltip label={playing ? 'Pause' : 'Play'}>
                <button
                  type="button"
                  aria-label={`${playing ? 'Pause' : 'Play'} ${title}`}
                  onClick={togglePlay}
                  className="absolute bottom-3.5 right-3.5 flex size-16 items-center justify-center rounded-full bg-white text-dark-7 shadow-[0_8px_24px_#00000066] transition-transform hover:scale-105 @[728px]/song-stage:bottom-[22px] @[728px]/song-stage:right-[22px] @[728px]/song-stage:size-[72px]"
                >
                  {playing ? (
                    <IconPlayerPauseFilled className="size-[26px] @[728px]/song-stage:size-[30px]" />
                  ) : (
                    <IconPlayerPlayFilled className="size-[26px] @[728px]/song-stage:size-[30px]" />
                  )}
                </button>
              </Tooltip>
            )}
          </div>
          {toggled && (
            <div className="flex items-center justify-between gap-3 @[728px]/song-stage:hidden">
              <SegmentedControl
                aria-label="Show"
                data={FACES}
                value={face}
                onChange={(value) => setFace(value as typeof face)}
                radius="xl"
                size="xs"
                // Translucent chrome over the stage in both schemes, as its header buttons are.
                styles={{
                  root: { backgroundColor: 'rgb(255 255 255 / 0.1)' },
                  indicator: { backgroundColor: 'rgb(255 255 255 / 0.22)', boxShadow: 'none' },
                  label: { color: 'var(--mantine-color-white)' },
                }}
              />
              {/* The cover's play button is hidden with the cover: the lyrics keep one. */}
              {showLyrics && revealed && (
                <button
                  type="button"
                  aria-label={`${playing ? 'Pause' : 'Play'} ${title}`}
                  onClick={togglePlay}
                  className="flex size-11 shrink-0 items-center justify-center rounded-full bg-white text-dark-7 shadow-[0_8px_24px_#00000066] transition-transform hover:scale-105"
                >
                  {playing ? (
                    <IconPlayerPauseFilled className="size-5" />
                  ) : (
                    <IconPlayerPlayFilled className="size-5" />
                  )}
                </button>
              )}
            </div>
          )}
          <div className="flex flex-col gap-1">
            <h1 className="m-0 text-[28px] font-extrabold leading-tight @[728px]/song-stage:text-[34px] @[728px]/song-stage:font-bold">
              {title}
            </h1>
            <span className="text-[13px] text-white/70">
              {track.creator.username && (
                <>
                  <NextLink
                    href={songCreatorHref(track.creator.username)}
                    className="hover:text-white"
                  >
                    {track.creator.username}
                  </NextLink>
                  {' · '}
                </>
              )}
              {formatPlaybackTime(track.durationSec)}
            </span>
          </div>
        </div>
        <div
          data-lyrics-scroll
          className={clsx(
            'min-w-0 flex-1 @[728px]/song-stage:max-h-full',
            // In the cover's spot and size, above the toggle and title; or out of the way.
            toggled &&
              (showLyrics
                ? '@max-[728px]/song-stage:order-first @max-[728px]/song-stage:aspect-square @max-[728px]/song-stage:flex-none @max-[728px]/song-stage:overflow-y-auto'
                : '@max-[728px]/song-stage:hidden'),
            '@[728px]/song-stage:max-w-[720px] @[728px]/song-stage:self-stretch @[728px]/song-stage:overflow-y-auto @[728px]/song-stage:py-[10%] @[728px]/song-stage:[mask-image:linear-gradient(to_bottom,transparent,black_8%,black_92%,transparent)]'
          )}
        >
          <div className="@[728px]/song-stage:flex @[728px]/song-stage:min-h-full @[728px]/song-stage:flex-col @[728px]/song-stage:justify-center">
            {lyricsState === 'loading' && <LyricsPlaceholder />}
            {lyricsState === 'failed' && (
              <p className="m-0 text-sm text-white/70">Lyrics couldn&apos;t load.</p>
            )}
            {lyricsState === 'lyrics' && lyrics && (
              // Mounted again when it comes into view, to bring the current line to it.
              <SongLyrics key={face} songId={image.id} lines={lyrics} play={play} />
            )}
            {lyricsState === 'none' && <Instrumental playing={playing} />}
          </div>
        </div>
      </div>
    </div>
  );
}

// Line widths for the loading bars, so they read as lines of text.
const PLACEHOLDER_WIDTHS = ['72%', '88%', '64%', '80%', '56%'];

function LyricsPlaceholder() {
  return (
    <div aria-label="Loading lyrics" role="status" className="flex flex-col gap-4">
      {PLACEHOLDER_WIDTHS.map((width) => (
        <span
          key={width}
          className="h-6 animate-pulse rounded-md bg-white/10 @[728px]/song-stage:h-[46px]"
          style={{ width }}
        />
      ))}
    </div>
  );
}

function PlayingTime() {
  const currentTime = useMusicPlayheadStore((s) => s.currentTime);
  return <>Playing {formatPlaybackTime(currentTime)}</>;
}

/** Pencil `bgZ7u` variant c: a song with no lyrics. */
function Instrumental({ playing }: { playing: boolean }) {
  return (
    <div className="flex flex-col gap-4 @[728px]/song-stage:h-full @[728px]/song-stage:justify-center">
      <span className="text-[13px] font-bold tracking-wide text-white/55">INSTRUMENTAL</span>
      <span className="text-[28px] font-bold leading-tight @[728px]/song-stage:text-[44px]">
        No lyrics on this one.
      </span>
      <span aria-hidden className="flex h-24 items-end gap-2">
        {BIG_EQ_HEIGHTS.map((height, i) => (
          <span
            key={i}
            className="w-6 rounded-sm transition-[height] duration-300"
            style={{
              height: playing ? height : height / 2,
              backgroundColor: playing ? ACCENT_FILL : accentAt(50),
            }}
          />
        ))}
      </span>
    </div>
  );
}
