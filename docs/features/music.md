# Music: songs on Civitai

A song is an `Image` row with `type: audio`. The shared showcase cache (`imagesForModelVersionsCache`)
is read by every viewer and holds no song, so no song is a model cover or appears in the model-version
carousel; a gallery read with a viewer includes songs.

## Posting a song

A song is posted from the on-site generator, or by the radio import. The post editor adds a
generated song with `post.addSong`, naming its generation output (`generatedOutput: { workflowId,
blobId }`) and the song's title, bpm, key and remix setting; the browser never downloads or uploads
it. `addPostSong` reads the workflow with the poster's own orchestrator token, takes the named
output only if a song step made it and it is available and unblocked, and copies it into the image
store (`stageGenerationOutputImage`). The length comes from the copied file, or from the workflow's
own figure when the file gives none. The row is then written through `addPostImage`, which saves the
lyrics, links the cover and starts the genre tagger.

- A pick that mixes songs with images and videos keeps its order: the editor reserves a position for
  every item, uploads the images and videos, and adds the songs at their positions.
- A song added again after its first add finished returns that song (matched on its
  `GeneratedImageSource` row).
- `addPostImage` hands a song that arrives without a server-minted url to `addPostSong` and ignores
  any uploaded file, for an editor still on the old upload flow. `post.addSong` and a song sent to
  `post.addImage` count against one hourly limit (`posts.song-adds`). The radio import calls
  `addPostImage` itself, with files the server copied (`songSource: 'radio-import'`).
- The batch composer takes no songs: a song needs its genre before its post is scheduled.

## Playing, lyrics and visibility

- **Global player:** `src/store/music-player.store.ts` holds the current song, Up next and playback; one
  `<audio>` element (`MusicPlayerAudio`) plays it. Every surface starts a song with `playFromList`.
  The bar's cover and title open the song's detail view, and the creator's name opens the music tab
  of their profile (`songCreatorHref`).
- **Lyrics:** stored in `TrackLyrics.lines` as `[{ t, text }]`, `t` in milliseconds or null when the
  line has no time. Generator lyrics are saved untimed at post time, then timed against the song
  by the orchestrator's `lyricsAlignment` recipe (`alignTrackLyrics`, not awaited), which sets
  `source: aligned`. Labels stay untimed; a song it can't align (204), or whose lyrics changed
  while it ran, keeps them untimed. The text is unchanged, so its scan stands.
  A song with no lyrics of its own (Sonilo, a radio-imported song, a failed save)
  takes the song scan's transcript once its audio is clean: one line per sentence, `source:
transcribed`. Those lyrics go through the lyrics scan, so the song stays Pending until they have
  a verdict, and are then aligned the same way. A later rescan that reports no audio for that song
  fails it as it does any song with lyrics (`songVerdict`).
- **Visibility:** a song shows only once it is reviewed (`songReviewedSql` / `imageReviewedSql` in
  `src/server/common/image-visibility.ts`), which for a song includes the verdict on its lyrics text.

## Discovery

Where people find songs:

| Surface                    | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/music` (`MusicFeedPage`) | A screen-reader-only "Music" heading (no visible title), Featured, Recently played, Rising this week, then the genre chips and the "All music" feed: the image feed (`ImagesInfinite`) with `types: ['audio']`, with the images feed's sort, period (default All time, where `/images` defaults to Week) and Filters panel, saved apart from `/images` (`music-filters` in localStorage), so neither feed's choices narrow the other. Linked from the header's content nav.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Genre chips                | "All" plus each genre of `SONG_GENRES` that has its mirrored tag (`songGenreTagName`); a genre no song was published under has no tag yet and gets no chip. Single-select, writing `?tags=<tag id>` (ids from `image.getSongGenreTags`); "All" clears it. A `?tags=` link that is not one genre lights no chip and "All" still clears it. They sit just above "All music" (or the search results) and filter only that list.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Featured                   | The spotlight cards (`MusicSpotlightCards`), described under Featured below. No heading. Hidden when nothing is live.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Recently played            | The last 12 different songs this browser started in the player, newest first, kept in the player's saved preferences (per browser, not per account) and shown as Song Cards in one sideways-scrolling row. The row keeps the order it had when the page opened, so playing from it does not reorder it; new plays show on the next visit. Hidden when there are none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Rising this week           | The songs with the most plays today and the 6 days before, ties newest first, owners' and moderators' plays included; one list for everyone (`image.getRisingSongs`, refreshed every 10 minutes), narrowed on the server to the songs the viewer may open. The top 7 show as one large tile and up to six (on a phone, below `md`, the top 4: the large tile, two square ones and a wide one), laid out with no empty cell when there are fewer, and a lone song is one large tile; only the top 25 ids are read. The genre chips don't filter it. Hidden when no song has a play in the window.                                                                                                                                                                                                                                                                                      |
| Card / list view           | A grid / list switch beside the sort, kept per browser. Card: the Song Card. List: a Song Row per song (index, cover, title, "creator · genre", plays, reactions, comments, length, menu). On a phone (Pencil `HGCfv`) the index gives way to the cover and the stats move under the title beside the creator, with the genre hidden; the playing row shows an equalizer over the cover.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Song Card (`SongCard`)     | Any song in an image feed renders as one: square cover (every surface shows a song's cover square, like album art), play button (on a device that hovers, shown only while the card is hovered or focused, or while its song plays; touch screens always show it), length, title, creator, genre, plays, reactions (the total of every reaction type) and comments.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Empty genre                | A genre chip with no songs shows "No <genre> songs yet" over all time, or "No <genre> songs in this period" over a shorter period, then "Be the first to make one. A song shows up here once its genre is <genre>." and a "Generate music" button that opens the music generator. "All music" and active searches keep the image feed's own empty state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/music?query=`            | "Results for “…”" replaces Recently played, Rising this week and All music: `image.searchSongs` in rank order (close text matches first, then semantic matches for `semantic-song-search` holders), paged with "Load more" up to 200 songs, hydrated through the image feed so a song the viewer may not see drops out. Cards or rows as the view switch says; the genre chips still filter; sort and period don't apply and are hidden. A query the server refuses shows the search policy message.                                                                                                                                                                                                                                                                                                                                                                                  |
| Media filter               | The Filters panel's Media type section offers Audio beside Image and Video.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Profile music tab          | `/user/<name>/music` lists the creator's songs, with the song count on the profile's Music tab; the owner keeps the Published / Draft toggle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Profile music section      | A "Music" section creators can place on their profile overview (Edit profile → page sections, on by default): the creator's newest published songs as Song Cards in one row, with "View all songs" to the Music tab. Not rendered for a creator with no songs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Top search bar             | "Songs" in the header search's category picker. As you type it matches title, creator username and genre (text only, no semantic matches) through `image.searchSongsAsYouType` (its own limit, `music.search-as-you-type`, 300 a minute), never from the browser's Meilisearch: no browser token or `/api/search` grants `songs_v1`. A row shows the cover (blurred as on the cards; one outside the viewer's level, or none, shows the gradient tile), title, creator and length, and opens `/images/<id>`. Hidden users, images and tags, and POI or minor-flagged songs for a viewer who turned those off, drop out as they do on the image feed. A profane query on civitai.com is refused by the server. Enter or "View more results" goes to `/music?query=`, and on `/music` the bar follows the Songs target and searches the page in place. |

Song Cards, Song Rows and the Rising tiles show moderators and the song's owner the song's own level
(`SongLevelBadge`); a click opens the song's rating dialog. Separately, a cover whose own level is one
the viewer blurs (R or higher) is blurred for everyone (`CoverGuard`), whatever the song's level: the
art shows "Cover rated" and a Show button, or on a row's thumbnail a centred eye in the play button's
place, which gives way to play once the cover shows. A Rising tile under 180px also hides play until
the cover shows. Title, creator, stats and menu stay as they are. Songs in a model gallery still blur
whole, by the song's level.

The player blurs the same covers (`GuardedSongArt`) on the bar, in Up next, minimized and in the
phone's Now playing sheet. The bar and Up next show the same centred eye as a row (`SongArtEye`),
gone once the cover shows; the sheet has a Show button; minimized has no toggle, since its play
button sits on the cover. The song page, its "More from" card and the search bar's song rows blur
them too.

A cover shown in one place is shown everywhere until the page reloads or a card hides it again. The
song page still hides an R song's lyrics and play button by the song's own level; showing the song
there shows its cover everywhere unless the cover is rated higher (a locked song can sit below its
cover), while showing only the cover leaves the lyrics hidden. A post page hides and shows its songs
with the whole post, apart from this.

Playing a song from a list starts it with `playFromList` and the list's songs loaded at that moment,
in display order, so Up next shows the ones after it as "Next from <name>". A page loaded afterwards
is not added. A post's songs wrap: playing its last song puts the earlier ones in Up next.

Locally, without `FEED_SERVICE_URL`, "All music" falls back to the Postgres feed, which has no index
for the media type: on a large dev database a period wider than Week can run into the feed's
statement timeout, past the client's 8 s abort, so the feed retries forever. Set the period to Week
when testing locally (the default is All time).

With Repeat all on and Up next played out, the panel lists under "Repeating" the songs that play
again after the current one. A cover with too little colour (a grey one) gives no accent: the player
then uses the Civitai primary, so Shuffle and Repeat read as on.

| Played from                                        | Up next name                       |
| -------------------------------------------------- | ---------------------------------- |
| `/music`                                           | "All music", or the selected genre |
| A profile's music tab or Music section             | The creator's username             |
| Featured                                           | "Featured"                         |
| Rising this week                                   | "Rising this week"                 |
| Recently played                                    | "Recently played"                  |
| A collection                                       | The collection's name              |
| Any other image feed (Audio picked in its filters) | "Images"                           |

Recently played and Rising read their song ids through the image feed, the same read the feed
uses, so a song the viewer may not see (removed, blocked, held, outside their browsing level, by a
hidden user or with a hidden tag) drops out.

### Featured

The spotlight cards of the Music surface (`landingSpotlight.getCards({ surface: 'Music' })`), the
same cards, reads, writes and layout as the /models hero (`models-landing.md`, Spotlight), the full
width of the sections below it. Hidden when no Music card is live.

The page is as wide as /models and /images: it takes their container (the model card columns), and
the song columns are fitted into it, as many as come closest to the 213px design width, each widened
or narrowed to fill it (`musicFeedColumns`). Recently played and search results use that column
width too. On a phone the songs keep their own width.

A Music card may name a song (`songId`, an audio image; editor field "Song", `mod-actions`
`--song`). The hero puts a play / pause button on that card's cover (`MusicSpotlightCards`), which
plays the song in the site player from the "Featured" list. The songs load through the image feed,
so a song the viewer may not see shows no button. The card stays off the hero while its song is not
public and rated PG, as for its cover.

Play counts (`image.getSongPlays`) are the songs' counted plays (see `entity-metrics.md`), only for
songs the viewer can open. A count cached before plays were read shows no number until the
count is next refreshed.

### Customize this page

- On `/music`, signed in, the sub-navigation gear opens a menu: "Customize this page" and
  "Customize navigation". The page modal turns Featured, Recently played and Rising this week on or
  off, one by one or all together, and saves them to `settings.musicLanding.hidden`, apart from the
  /models choice (`models-landing.md`, Customizing; both use `LandingSectionsSettingsModal`).
- A hidden section is not rendered, so its songs are not read; before the settings load no section
  shows. Hiding Recently played also stops recording plays into it, on every page, while hidden.
- Signed out, every section shows. Search results (`?query=`) are unchanged.

## On an audio model's page

A model version whose base model makes audio opens with its songs, when it has any, instead of an image carousel, and
its gallery starts filtered to Audio. The viewer's filter there is saved under its own key
(`audioModelImages`), so it never reaches other models' galleries. Voice and sound-effect models get
the same page, so its copy says "audio", not "music". The song list, and how a creator edits it, are
in `version-showcase.md`, Audio versions.

## Song detail view

A song opens in the image detail view (`/images/[id]`, `ImageDetail2`); there is no separate route. The
pieces live in `src/components/Music/SongDetail/`.

| Part                                     | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stage (`SongDetailStage`)                | The carousel slide of a song: the cover with a play button, title, creator (linking to their profile's music tab) and length, and the lyrics beside it, centred as one group (lyrics at most 720px wide; the cover grows from 320px to 400px from the `lg` container width). Arrows still browse the feed the view was opened from.                                                                                                      |
| Colour environment (`SongStageBackdrop`) | The cover, blurred, over a wash of its accent (`music-accent.ts`), under a dark scrim, once the image guard reveals the song. No cover the viewer may see: the Civitai primary.                                                                                                                                                                                                                                                          |
| Playback                                 | Through the global player only. Opening a song never autoplays. Play starts the song with the creator's other songs as Up next, which reads "Next from <creator>"; on the current song the button pauses and resumes instead of restarting. The cover shows "Playing m:ss" or "Paused" while it is the current song.                                                                                                                     |
| Synced lyrics (`SongLyrics`)             | While the song is current, the line the playhead has reached is highlighted (full white with an accent marker; the others dimmed) and followed. Clicking a timed line seeks there; when another song is current, this one starts at that line. A line with `t: null` renders as text and is not clickable. Lyrics with no times at all are plain text: no highlight, nothing to click. `[Verse 1]`-style lines render as section labels. |
| No lyrics                                | An "Instrumental" card with an equalizer. Legacy songs whose lyrics are only in `Image.metadata.lyrics` count as lyric-less. While the lyrics load, placeholder lines; if the read fails, "Lyrics couldn't load."                                                                                                                                                                                                                        |
| Action row                               | ImageDetail2's own reactions, Save, share, report and menu. Remix shows only when the song allows remixing (`metadata.allowRemix !== false`).                                                                                                                                                                                                                                                                                            |
| Up next (`SongUpNextButton`)             | Shown in the header while the player has a song; opens the player's Up next panel.                                                                                                                                                                                                                                                                                                                                                       |
| More from <creator> (`SongMoreFromCard`) | A sidebar card with up to six of the creator's other songs, from the image feed query (audio, the creator's id), each linking to its own detail view. Hidden when there are none. The image-only Remix gallery card is left out for songs.                                                                                                                                                                                               |
| Blurred by the image guard               | Title only: no cover, no lyrics, no play button until revealed.                                                                                                                                                                                                                                                                                                                                                                          |

The lyrics come from `image.getSongLyrics` (`src/server/services/track-lyrics.service.ts`). It returns the
lines only when the viewer may open the song, the song is reviewed and not blocked, and the lyrics
have their own clean verdict, for every viewer including the owner and moderators; otherwise null. It refuses an image or video. It is rate limited like `image.getSongCovers`.

Covers, the backdrop, the Up next panel and the More-from list read at the viewer's own browsing level
(`ViewerBrowsingLevelScope`), not the detail page's, which is scoped to the song's own rating.

The detail view shows no play count (Song Cards do). Not yet built: the Remixes half of the
Remixes / More-from card (no read of a song's remixes exists yet).

## Timed comments

A top-level comment on a song can sit at a time in it. The time is stored in `CommentV3.metadata` as
`{ "timestampSec": n }` (whole seconds), an object the server builds from the create input's
`timestampSec`; no client-supplied `metadata` is read.

| Part                         | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Writing (`commentv3.create`) | `timestampSec` is accepted only on a top-level comment on an image of type audio, between 0 and the song's stored `metadata.duration`. A reply, another image or surface, a time past the end, or a song with no stored length is refused with a bad request. Edits never touch the time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Composer chip                | On a song's comment section, the top-level composer shows "at m:ss" with the playhead. It is on while the song is the player's current song and sends the playhead's whole second when the comment is posted; off, the comment has no time. While another song (or none) plays it is disabled: "Play the song to comment at a time". It never sends a time past the song's stored length, and a song without one shows no chip, so its comments always post. Replies show no chip.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| List chip                    | A timed comment shows its time; clicking it seeks the current song there and plays it, or, when another song is current, starts this one there with the creator's songs as Up next (as a lyric line does).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Player bar (desktop)         | The comments' avatars float over the top edge of the waveform at their times (`MusicPlayerTimedComments`), taking no height in the bar. Avatars that would overlap at the waveform's width merge into a stack of up to three with a "+N" count; hovering or focusing it lists them ("Comments around m:ss", N total). When the playhead reaches a comment, its text floats as one label above the bar at its avatar, held inside the window, for 4 s; a later one replaces it, and a reached stack shows its comments one after another. Hovering or focusing an avatar shows its label. Clicking (or Enter on) an avatar seeks there, and a stack seeks to its first comment; clicking the label or a listed comment opens the song's detail view with that comment highlighted (`?highlight=<commentId>`). ArrowDown or ArrowUp moves from an avatar into its label and from a stack into its list; Escape closes them. The detail view unfolds its sidebar and Discussion card for that comment. On a phone they show only in the now-playing sheet (see On a phone). |
| Toggle                       | The bar's comment button hides the avatars; the waveform stays where it is, centred in the bar, and the comments are still read. The choice is kept per browser (`music-player:preferences` in local storage, through the player store) and defaults to on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

The bar reads `commentv3.getTimed` (`getTimedComments` in `commentv3/read.service.ts`): live top-level
timed comments the viewer may see under the section's rules (ToS removals and excluded authors left out),
hidden ones left out too, ordered by time, at most 200, each with its text as plain text cut to 140
characters. Section items carry `timestampSec` (null on an untimed comment).

## On a phone

Below the `sm` breakpoint the player is a mini bar with two sheets over it
(`src/components/MusicPlayer/`, Pencil frame "09 Mobile").

| Part                                       | Behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mini bar (`MusicPlayerBar`)                | Cover, title and creator, a comments button (opens the song's detail view), the Liked Songs heart and play/pause, over the cover's colours. Tapping the song opens the now-playing sheet. No timed comments and no close button: closing the player is in the sheet.                                                                                                                                                                                                                                                                                                         |
| Now-playing sheet (`MusicNowPlayingSheet`) | Full height: "Playing from <list>", the cover, title, creator and the Liked Songs heart (a save, not a reaction), the lyric line before the playhead, the current one (larger, full white, accent marker) and the next one (synced lyrics only), the waveform with the song's timed comments (the only place a phone shows them), the transport, and the comment count, Up next and Remix (when the song allows it). The same store, transport and timeline as the desktop bar. Closes by its chevron, a downward drag of its top, Escape and Back; its ✕ closes the player. |
| Up next sheet (`MusicUpNextSheet`)         | Opened from the now-playing sheet: the desktop panel's list (`MusicUpNextList`) in a bottom sheet, with the same sections (Queued by you, Next from <list>, Repeating), reorder by the grip, remove (always shown, as there is no hover), Clear, shuffle and repeat. Dark in both schemes, like the sheet under it. Closes by Escape, a downward drag of its top, Back and the scrim.                                                                                                                                                                                        |
| Song detail (`SongDetailStage`)            | Below the `md` container width, a song with lyrics shows the cover or the lyrics in the same spot, with a Cover / Lyrics toggle under it; in the lyrics view a play/pause button sits beside the toggle. No lyrics, no toggle. From `md` up the two sit side by side as before.                                                                                                                                                                                                                                                                                              |

## A generated song's cover

Every music generator (ACE-Step, MiniMax Music 3, YuE2, Sonilo, Seed Audio) returns the song as audio and the
cover separately: no music step is sent a `cover` input, which the orchestrator has deprecated. A cover the generator makes
(the suppressed `imageGen` step) or one the creator uploads (kept on the song step's metadata) is
linked when the song is posted, copied into a scanned image row (`linkGeneratedSongCover`). The
queue shows that image over the song. Songs posted before this, as an MP4 over their cover, fail the
song scan and need posting again.

Deleting a song deletes its cover. The song's `Track` row cascades with it and is the only link to
the cover, so both apps' image deletes (`deleteImagesWithOutcome` in the main app, `deleteImages` in
the moderator app) read the covers first (`readSongCovers`) and, once a song is gone, delete its cover
through the same delete. Only a row made for the song (`isCoverOfSong`: the owner's image, in no post,
whose `metadata.parentId` is the song) is deleted; any other linked image is left. A cover under a
hold is kept the way any image is: a child-safety case keeps and blocks it, and the moderator app's
own holds refuse it and report it. A song a hold keeps keeps its cover.

Replacing a cover (`setSongCover`) links the new one first, then deletes the old one through
`deleteImages`, so an old cover under a hold is kept and blocked instead, and never shown again. The
editor refreshes `image.getSongCovers` after the save. A player that still names the deleted cover
(another tab, another viewer) shows the placeholder instead of a broken image (`SongArt`), and the
detail backdrop keeps its colour wash alone, until its cover list refetches (at most
`SONG_LIST_STALE_MS`, 5 minutes). A load error does not refetch: during a CDN outage every card would
re-read the list at once.

## Playlists

A playlist is a collection of type `Music` ("Playlist" in the UI). It holds songs only, as
`imageId` items: `saveItemInCollections` and `upsertCollection` refuse a picture in a playlist and a
song in an image collection ("Collection type mismatch"), and `bulkSaveItems` adds only the songs.
Untyped collections still take either. Saving a song (its ⋯ menu, the player bar, the detail view's
share) opens "Add to Playlist". A playlist's page is the image collection page, where songs show as
Song Cards and play as a list. Playlists cannot be contests and have no review queue, judging or
collected-content reward. Songs saved to image collections before playlists existed stay there.

### Liked Songs

Each user has one Liked Songs collection
(`CollectionMode.Bookmark`, type `Music`), created on the first save or when the user menu loads
(`ensureBookmarkCollection` in `user.service.ts`, which names each bookmark collection by its type).
The heart (`SaveSongToggle`: the player bar, the now-playing sheet and the song ⋯ menu) toggles a song
through `user.toggleBookmarkedSong`; `user.getBookmarkedSongs` lists the saved ids. It is a one-tap
save, not a reaction, and opens no "Add to Playlist". The user menu links it as "Liked Songs", and the
entity-moderation job skips it as it skips the other bookmark collections.

The `Music` type is offered in the create form and the type filter.

## On the post page and in the post editor

- **Post page card** (`PostSongTile`, Pencil `WgLlp`): the cover and title open the song's detail
  view; the length and play count (one read for the post's songs) sit under the title, with the play
  button beside it. Its waveform is the global player's (`SongWaveform`, the same peaks),
  shows the player's progress while the song is the one loaded, and seeks it; clicking along a song
  that is not loaded starts it from there.
- **Waveform peaks** (`useStoredSongPeaks`): the post page card, the player bar and the editor's
  song player read them from `Track.peaks` (`image.getSongPeaks`), reduced to the bars each draws. A
  song with none is measured by the orchestrator's `audioPeaks` step the first time a viewer asks
  (one viewer at a time per song), and the peaks are stored. A measurement still running is read by
  later requests rather than started again, and one that fails is not retried for a while
  (`FAILED_TTL_SECONDS`). Until a song has peaks, the browser downloads and decodes the audio, as
  the player bar does only after a second of listening.
- **Generation data** (the (i) popover and the detail view, `SongMeta`): the prompt (labelled Style for songs generated before custom modes took `prompt`), the model
  (the resource, else the ecosystem's name) and the seed. Lyrics show in the player; the generator's
  `duration` is not always the song's length (a cap for MiniMax and YuE2, a target for Seed Audio),
  so neither is listed.
- **Genre and tags from the audio** (`tagSong`, `applySongMusicTags`): when a song is posted, the
  orchestrator's `musicTagging` step scores it against the Discogs genre and style taxonomy,
  and the raw scores are stored on `Track.musicTags`. Its styles map to `SONG_GENRES`
  (`toSiteGenre`); the first `SONG_GENRE_SUGGESTIONS` distinct genres are the suggestions, and the
  first fills in the genre when the song has none. The top styles (at `STYLE_TAG_MIN_SCORE` or more, else the
  top one) are attached as the song's first tags while it has room. The owner may move the genre only to
  another suggestion (a moderator, to any genre); a song the tagger has not tagged, or could not,
  keeps the full list, so the owner can always pick one. The editor asks `post.getSongGenreOptions`
  (a `MediaWrite` query: the first ask starts the tagging) and polls it for up to two minutes while
  the tagger runs. A result the tagger could not use is not retried for a week; an error, for a few
  minutes.
- **Editor card**: the genre select sits in the cover column above "Allow remixes". The song's tags
  sit in the row images use for theirs: its rating badge (not clickable: scans and disputes set a
  song's level), "+ Tag" with the song-tag suggestions, and chips removed with their ×; at most
  `SONG_TAG_LIMIT`, and never a genre's name. The song's reaction count shows in the details under its
  title, not on its cover, which takes no reactions of its own.
  The cover tile ("Add cover" / "Change cover") offers From generator (one of the owner's generated
  images) or From device. A generated image is downloaded into a file first
  (`downloadGeneratorImage`), so both take the same upload, `setSongCover` and scan.

## The song menu

A song's ⋯ menu (`SongContextMenu`, Pencil `rUDmm`) is its own, not the image menu. It is used on the
feed card, the song row, the post page and the song detail view, and offers:

- Play now, Add to up next and Play next, for the list the song is shown in.
- Save to playlist (a published song), Add to / Remove from Liked Songs, Share (the system share sheet, or the link copied) and Open song.
- For listeners: Report song, Hide this song, and hide or block the creator.
- For the owner: Dispute rating, with the `ratingDispute` flag, once the song's own scans have
  reviewed it (see "Rating disputes" below).
- For the owner and moderators: Delete song (not on a collection page, which removes from the collection).
- For moderators: Lookup song and post, Remove as ToS violation, Remove cover, Rescan song and Report
  CSAM. Remove cover (`image.removeSongCover`) removes only the song's own cover, with its own
  violation type, and leaves the song up with the placeholder. It is hidden while the song has no own
  cover, and refused for every moderator while the cover is held for CSAM review (its own flag or
  block, a held owner, or a CSAM signal on its bytes), since the main app has no CSAM-review grant.
  Either removal's owner notice names the song or "the cover of your song" and links to the song.

Report song asks, whatever the reason, for a required "Time in the song" (m:ss), prefilled from the
playhead when the song is the current one and 0:00 otherwise, and editable. The report stores it as
`details.timestampSec` (whole seconds). The server (`assertSongReportTime`, on reports a user files)
refuses a song report with no time or a time past the song's stored length, a time on anything that is
not a song, and "Photorealistic depiction of a minor" on a song, which the form does not offer. With no
stored length, any time is taken. A sticker report on a song is about the placement and takes no time.
The song rules apply only for a reporter who may open the song; otherwise the
report is treated as an image's, so a refusal never tells a hidden song from a hidden image. Scanner and
Knights reports are not checked and carry no time.

The image menu's Add to Showcase, art frame and event decorations, More like this, storylines, the
minor and POI flags, View Post and Edit Post are not offered on a song. The moderator design's "ToS
cover image" and "Remove from feed" have no action yet: a cover is removed from the moderator app's
song card (see Moderating songs).

## Moderating songs

In the moderator app (`apps/moderator`), songs have their own page, **Audio review**
(`/audio-review`, under Audio in the sidebar, with the number of reported songs, pending
appeals, held songs and covers decided there, and pending rating disputes). It is built on the shared triage shell: the queue on the left, the open song in the
middle, its reports, cover, checks, generation details and owner on the right with the decision bar
pinned under them. J/K move, number
keys decide, and a decided song dims and the next one opens. Desktop widths only.

- **Tabs:** Reported, Appeals, Held and Disputes.
- **Reported** lists songs with Pending reports (the reasons Image reports counts), one row per song:
  cover, title, how long it has waited, the most reported reason, the number of reporters and the
  owner. Sort by oldest, newest or most reports; chips for All, "Has a time" (a report with
  `details.timestampSec`) and "3+ reports"; search by title, owner or id.
- **The open song:** the song card in its `detail` form (player, then the lyrics at reading size,
  "Lyrics · click a line to seek"), and its length, genre, post, rating and remix setting. On the right:
  each report (reason, reporter, time in the song when it has one, the reporter's words); a report's
  time is a chip that plays the song from there, and each reported time is a red marker on the seek
  bar (hover names the reasons, a click on the dot above the track plays from it, and the thumb still
  drags across a marker; a report without a time has no chip or marker, and one at the stored length
  stays at the end when the file reads a little shorter). Above the bar each marker has a red time
  label, the first reading "Report at 1:24"; on a narrow bar the first shortens to its time and a
  label that would overlap the one before it is hidden (its marker keeps the hover). Under the player,
  "Jump to <first time>" plays from the first reported time and "Next report <time>" from the first
  one after the playhead, disabled after the last. A lyric line holding a reported time (the time
  falls between the line's start and the next timed line's) is tinted red with "Reported ×n", merged
  reporters counted. A chip, marker or button asks the song's card to
  play: a card whose file failed plays nothing, and a song that falls back to the stored copy starts
  there at the time asked for. Then the cover
  with its rating and scan state, the automated checks as states only (passed, held, blocked, not
  finished, failed), the generation details the song stored (model, seed, prompt, music description on older songs,
  lyrics source) and the owner (account age, removed songs, active strikes, other reported songs;
  the owner's counts leave out songs withheld from the moderator, as the lists do).
  The checks are "Audio scan" (the song's own verdict), "Lyrics scan" (a song with lyrics: held
  while a CSAM text hold is Pending, shown as not finished to a moderator who cannot open CSAM
  holds, else the lyrics' text moderation verdict) and "Cover scan". The
  Song card's Activity row has the song's all-time plays, Like reactions and comments, from the
  image metrics the site counts (ClickHouse, read for the open song only; left out when unread).
- **Decisions** (`image.moderate`, as on Image reports): 1 Dismiss reports closes the song's shown
  reports as Unactioned (Image reports' Unaction); 2 Remove song is Image reports' removal and asks for a
  violation type, closing the reports as Actioned; 4 Set rating opens PG to XXX (the next digit picks)
  and is a correction that leaves the reports open. 3 Remove cover removes only the song's own cover,
  with its own violation type: the song stays public with the placeholder, its reports stay open
  and the song stays open; the cover drops to the placeholder on the page without a reload. It is
  offered only while the song has its own cover that is not removed or withheld
  (`removableCoverId`, from `visibleSongLinks`), and is refused when the song has a new cover since
  the page loaded (the page posts the cover it showed). A removed song is ruled on as Image reports rules on a removed image: one blocked by an automated
  rule gets "Restore and dismiss" (it comes back up) and can be made a moderator removal; one a
  moderator removed only has its reports closed ("Close reports"); one removed for CSAM, or under
  CSAM review, takes nothing here.
- **A withheld song** (`restrictedImageAccess`) shows as "Withheld song #id", with no title, audio, lyrics,
  cover, owner, rating or report text, and no decisions; it links to the CSAM image queue
  (`/images/csam`), where media withheld by that rule is decided. Search finds it only
  by its exact id, and it counts for no "Has a time" chip. A cover's file is sent only when the
  public player would show it and it is not withheld.
- **Appeals** lists owners' Pending appeals of a removed song or of a song's removed cover (an image
  flagged for appeal that is a song or a song's own cover, `songAppealImages`), one row per appeal:
  "Song appeal" or "Cover appeal", the removal's violation, "Repeat ×n" from the second appeal on the
  same image, and the owner. Chips for All, Song and Cover; sort by oldest or newest. The open
  appeal shows the owner's words, the removal (who removed it, when, the violation) and the song's
  side cards; a song appeal has the player and lyrics (a removed song plays from storage), a cover
  appeal the removed cover and its "Cover of song" link. 1 Approve appeal and 2 Reject appeal
  (`image.moderate`) take a reason, an optional note and an optional message to the owner, and go
  through the image appeal resolver (`resolveImageAppeal`), so approving restores only the image
  appealed: a cover's approval leaves its song alone, and the reverse. There is no rating to apply
  on restore: the resolver lifts the removal and rescans an unrated image, and a moderator rates it
  afterwards. A withheld appeal shows no media, owner, words or removal and takes no decision.
- **Held** lists three kinds of held song, one row per song (chips All, Lyrics, Cover, Song; sort
  by oldest or newest; search by title, owner or id; `owner=<userId>` lists one owner's rows, shown as
  a removable "Owner:" chip, and like a text search never matches a lyrics hold or a withheld row).
  The open song's owner card adds "Other held": the owner's other rows that filter lists, by kind
  ("1 song, 2 covers"), with View linking to it; it is read on this tab only. Status Pending (the
  default, and the tab's badge), Resolved or All: each decision on this tab (Approve cover or song,
  Remove cover or song, not one held for a second moderator) writes a `ModActivity` row
  `audioHeldDecision` with `details` `{ decision, kind, flag, songId, coverId }`, beside the writers'
  own `review` rows, and Resolved lists each song at its last such decision unless it is held again:
  what was decided, by whom, when and the flag, read-only with no keys. A decided song or cover
  withheld from the moderator shows only its id. Decisions made before that column existed are not
  listed:
  - **Lyrics held:** the song's lyrics are under a Pending CSAM text hold (`TrackLyrics`). The row
    shows "Withheld song #id", "Song withheld" and when it was held, with no audio, cover, lyrics,
    title or owner for anyone on this page, whatever their grants; search finds it only by its exact
    id. Its one key, 1 Open in CSAM holds, links to the hold in `/csam/text-holds`, and is enabled
    only for a moderator who can open that page and holds `csam.report.file` (the grant its load
    demands); otherwise it is disabled with "You don't have access to CSAM holds. Ask a team lead
    for the grant." Nothing is decided here.
  - **Cover flagged:** the song's own cover carries a review flag of the image review queues
    (minor, POI, tag, new user, moderation rule, remix source). The open row shows the cover under
    review, then the song card and the side cards. 1 Approve cover clears only the cover's flag
    through the review queues' accept writer, on the cover's row alone (the song is untouched, and
    the cover goes public once nothing else holds it); 2 Remove cover and 3 Remove song take a
    violation type; 4 Set rating rates the song. The page posts the cover and the flag it showed, and
    a cover replaced since (even by one flagged the same), one whose flag changed, or one under the
    CSAM flag, is refused.
  - **Song flagged:** the song itself carries one of those flags (a moderation rule's Hold can set
    `modRule` on a song). 1 Approve song clears it the same way, then 2 Remove song, 3 Remove cover
    and 4 Set rating as on the Reported tab.
    A song under a lyrics hold is listed only as that hold, and a flagged song only once, even when its
    cover is flagged too (the cover row appears once the song's flag is decided). A flagged cover or
    song withheld from the moderator (`restrictedImageAccess`) carries only its id and kind, and takes no
    decision. Every decision needs `image.moderate`. The sidebar badge counts the flagged songs and
    covers decided here, not lyrics holds, which CSAM holds counts; the tab's own count includes them.
- **Disputes** lists owners' rating disputes on songs (`RatingReview` entity type `Song`, see
  "Rating disputes" below), one row per dispute: the level the owner saw and the level they ask
  for, "Repeat ×n" from the second dispute on the same song, and the owner with whether they
  commented. Status Pending (the default, and the tab's badge), Resolved or All: a resolved row shows
  Approved or Rejected and its ruling read-only, and takes no key (a resolved dispute on a withheld
  song reads only "Resolved"). Chips for All, Asks lower and Asks
  higher; sort by oldest or newest; search by title, owner, the song's id or the dispute's;
  `owner=<userId>` lists one owner's disputes (never one on a withheld song). The open dispute has
  "by <owner> · disputed <age> ago · <nth> dispute" under its title, an "Owner's disputes" link
  (that owner, every status), the song card (player and lyrics), its facts, three level cards
  (Current, Owner asks, and Scan level: the level the song's own scans give it, its lyrics and title,
  their language and its own cover, by the main app's rule, "—" until the song is scanned), the
  owner's comment, "This dispute" (when it was filed, its
  ruling once resolved, and the last ruling on a dispute of the song filed before it: "Ruled Oct 30:
  kept PG-13"), "Current rating" (set by its scans while unlocked, else the moderator of the latest
  `setNsfwLevel` row whose `details` `{ from, to }` changed the level, with when and the level
  before it (`from`); a write that kept the level, such as a keep ruling, credits no one, and a row
  from before `details` existed reads "Last rated by" with the level before "Not recorded") and the song's side cards, whose owner card adds "Rating disputes" (the owner's song
  disputes by outcome). The tallies and the rating card are read on this tab only, for the open song. Keys 1 to 5 pick PG to XXX, then a
  note and Enter apply it, as on `/ratings` (the same decision form): applying the owner's ask
  approves the dispute, any other level rejects it, and keeping the current level needs a reason.
  The ruling goes through the moderator rating-review resolver (`resolveRatingReview`, with
  `songs: true`), which writes the level to the song and tells the owner (see "Rating disputes").
  A song its scans have not reviewed yet shows that and takes no level; one that can never be
  reviewed says so, and any level closes its dispute with nothing applied. A dispute on a song
  withheld from the moderator shows only the ids and the wait, takes no decision and links to the
  CSAM image queue. Every decision needs `image.moderate`.
- **The image review queues** (`/images/minor`, `/images/poi`, `/images/tag` and the rest, not the
  CSAM queue) and their badges leave out songs and songs' own covers under those flags
  (`onHeldTabText`), since the Held tab decides each of them. The one case it does not take stays
  there: the flagged cover of a song under a lyrics hold. The CSAM queue keeps songs and covers.
- **Image reports** lists images and videos only, and its badge leaves songs out. The image Appeals
  queue (`/images/appeals`) and its badge leave out the Pending appeals of songs and their own covers,
  which Audio review's Appeals tab decides, so an appeal is decided in one place. A song or cover still flagged for appeal with no
  Pending appeal stays in the image Appeals queue, whose decision clears the flag. On a help-desk
  ticket a song or cover appeal is listed as "Song or cover" under the Audio review page grant, with
  a link to it there instead of a ruling.
- **List thumbnails** follow the cover card's rule: a cover withheld from the moderator is not sent
  for a Reported or Appeals row either.
- **Minor and POI** are not offered on a song in the image queues, and `setImageFlag` refuses to set
  either on a song, whichever page asks; clearing one still works.

The song card (`SongCard.svelte`) also renders in the image review queues, Image lookup and
Removed-appeals, marked "Song": its cover, a play/pause button, a seek bar with the time, a volume
control, the title, and the lyrics in a scrollable panel. A lyric line with a time plays the song from
there; a line without one is text. Image and video cards are unchanged.

- **Playback** (`$lib/music/song-player.ts`): nothing plays until the moderator clicks, one song plays
  at a time across the page, and each song starts at the last volume chosen (kept in this browser's
  localStorage). `playSongAt(imageId, seconds, cardKey?)` starts a card's song at a time from
  anywhere on the page; `cardKey` is the grid's item key, for a song shown on more than one card.
- **A removed song** plays from storage through `/api/retracted-media`, which serves only a signed-in
  moderator, as audio (`heldMediaContentType` names the audio types); the public CDN refuses it to
  everyone else. From storage nothing loads until play, since every response there is an audit row.
- **Cover, title and lyrics** come from `/api/song-card/[imageId]` (`song-card.service.ts`). The cover
  shows only as the public player would show it (one rule, `isPlayerSongCover` and its SQL form in
  `@civitai/db-queries/profile-picture-clear`, which `getSongCoversForPlayer` uses too): the owner's own image
  outside any post, scanned, with no block marker, not held for review and not flagged as a minor;
  any other is the placeholder. A song withheld from the moderator is refused, lyrics included.
- **Rating** a song is allowed once its own scans have reviewed it (`ingestion` Scanned). Before that
  the rating is refused, under that card's rating chips (in Audio review, in the page's banner), with "This song has not been reviewed yet", since a locked level would count
  as the song's review (#10162); a removed song is refused with "This song was removed, so it can't
  be rated." A rated song is locked, and `imageReviewedSql` counts a lock as a review, so nothing may
  return a rated song to Pending, Error or Rescan without clearing its lock.
- **Removing a song or its cover** are two actions, each with the usual violation type and notes:
  Audio review's keys 2 and 3, and on a song card in the review queues "Remove song" and, while the
  song has a cover to remove, "Remove cover" (`cardRemovals` in `$lib/music/song-tos.ts`). Both are
  `blockImage` on their own row. Removing the cover leaves the
  song public, and the player shows the placeholder (a blocked cover fails `isPlayerSongCover`);
  removing the song leaves the cover alone (decided by the moderation lead). "Remove song" actions
  the song's reports and "Remove cover" leaves them open. Each removal records its own
  violation type, notifies the owner ("Your song "<title>" has been removed …", "The cover of your
  song "<title>" has been removed …", both linking to the song: `songNoticeSubject`, and the
  `tos-violation` template's `song` / `song cover` wording), and is appealed on its own, per image
  row (Appeals tab).
- **A cover in an image queue** carries "Cover of song <title>", linking to the song in Image lookup.
  Song and cover are linked only through the song's own cover (`songsOwnCoverText`), read by
  `getSongLinks` (`song-links.service.ts`) for every queue card. A link to a song or cover withheld
  from the moderator is left off, and a failed read leaves the cards without links. A removed cover
  drops to the placeholder on every song card on the page at once.
- **Removed-appeals** shows the song card for an appeal on a song still on file, unless the song is
  withheld from the moderator (`restrictedImageAccess`), which shows the refusal line instead; other rows
  stay text only. An appeal whose song row is gone has nothing to play.
- **Text holds** (`/csam/text-holds`): a lyrics hold (`TrackLyrics`, whose entity id is the song's
  Image id) shows as "Song lyrics", titled with the song's title, with the held text and the song
  card, or the refusal line for a song withheld from the moderator. When the song or its withheld
  check cannot be read, the detail says "Couldn't load this song. Reload before deciding." and the
  decisions stay available. Remove, strike and ban are offered as on a post hold; "Remove"
  unpublishes the post that contains the song. Dismiss releases the song, so it is back on the site
  and in search. The decisions are the main app's (`csam-hold-decision.ts`).

## A song's rating

A clean song's level is the highest of PG, its lyrics text-scan verdict (`EntityModeration`
`TrackLyrics`, a text-scan verdict only: an XGuard one rates nothing), its lyrics language and its own
cover's rating, once the cover is scanned and carries no block (`songLevel`,
`src/server/services/audio-scan/song-rating.ts`). An nsfw lyrics verdict raises the song; it never
blocks it. The song's own scan sets it when it decides the song (`decideSong`), then re-rates it once
so a verdict that landed during the decision counts. After that, `rerateSong`
(`image-scan-pipeline.ts`) raises it, with a scan verdict's side effects, when an input arrives: the
cover's scan lands, a moderator or a Knights consensus rates the cover (`afterImageNsfwLevelSet`,
through `rerateSongOfRatedCover`), the owner replaces the cover, or a lyrics or language verdict
lands. A re-rate
only raises the level, never lowers it: a level above the inputs may be the owner's own raise, which
is not locked. So a removed cover or a cleared title leaves the song at its higher level, and the
owner can dispute it. The one exception is a moderator's own rating of the cover (not a Knights
consensus): the song then follows the cover down as well as up, to the highest of its inputs, a
collection judge's rating and the owner's own rating (their `ImageRatingRequest`, unless declined).
That lowering write skips a song withheld from a moderator without the CSAM grant. Moderators set a
cover's level from the badge at the cover's top left on the song page (`SongCoverLevelBadge`). The
rating dialog's `subject` names what is rated (song, cover or image) and tells a moderator what the
rating does.
A collection judge's rating stays a floor, a blocked or undecided song is left
to its scan, and a locked level (a moderator's ruling) is never changed. A re-rate whose write finds
the level moved since its read reads again, up to three times.

The song's title (`Image.metadata.title`) is a field of the lyrics text-scan subject
(`track-lyrics.profile.ts`, one `TrackLyrics` row for both), so its level counts with theirs; a
title edit sends them for a new verdict. A song with a title and no lyrics is scanned on its title
alone, and never waits on it: it goes public on its audio verdict, its title is sent once it is
decided (and on each title edit), and the verdict only re-rates it (`rerateSong`). It still counts as
a song without lyrics everywhere else (`readLyricsVerdict`, the lyrics wait, visibility, the lyrics
shown). The title scan runs only while the text scan is active for `TrackLyrics`, since an XGuard
verdict rates nothing. Clearing the title of such a song deletes its title verdict, so it cannot
raise the song later.

The language level comes from XGuard's profanity mode on the lyrics text, sent when the lyrics are
saved, generator lyrics at post time and transcribed ones when the scan's transcript is promoted
(`submitTrackLyricsLanguageScan`), under its own `EntityModeration` row, `TrackLyricsLanguage`. Its
`languageLevel` 0, 1 and 2 are stored as PG, PG-13 and R on that row's `nsfwLevel`
(`track-lyrics-language-moderation.adapter.ts`); a null level (scoring failed) stores nothing and is
not read as clean. The song never waits on this verdict, and it never blocks; the retry cron
resubmits a failed one from the lyrics text.

## Rating disputes

A song's owner disputes its rating from the song menu's Dispute rating, which opens the shared
rating-dispute modal (`RatingReviewModal`). The dispute is a `RatingReview` row of entity type `Song`
whose `entityId` is the song's `Image` id, so a plain image is never disputable. Filing follows the
shared rules in `docs/features/rating-dispute.md` (owner only, one pending per song, 3 a day), needs
`ratingDispute`, and no text scan: the current level is the song's
`nsfwLevel`. A song its own scans have not reviewed yet (`ingestion` other than `Scanned`), a removed
one, or one whose scan gave up (`songNeverReviewable` in `@civitai/shared/rating-review`: the ingest cron's
retry ceilings, under the failure class the cron itself resolves, `effectiveScanFailureClass`)
cannot be disputed, each with its own message. A dispute closed with nothing applied does not stop
the owner filing again once a rescan has reviewed the song.

Moderators decide song disputes on Audio review's Disputes tab only (`/ratings`, its badge and
tickets leave songs out; see "Moderating songs"): the resolver refuses a song dispute from any other
caller, and refuses anything else from that tab. A ruling goes through the moderator rating writer
(`writeImageNsfwLevel`, on the ruling's own transaction, with each of its cache, activity and search
steps run after commit, a failing one not skipping the rest): it sets and locks the song's level, and since a locked level counts as the
song's review, it is refused, with nothing written, while the song's scans are running or due a retry,
which the write re-checks. A song that can never be reviewed (removed, its file gone, or its scan past
its retry ceiling) closes its dispute as a deleted entity's closes: nothing applied, no notification. The owner's notification names the song ("your song "<title>"") and links its page.
