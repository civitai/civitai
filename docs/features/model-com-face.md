# A model's civitai.com face

One model, two faces. A creator can give a model a separate title, description and cover for
civitai.com, which shows no mature content, while civitai.red keeps the original listing. With
nothing set, both sites show the same title and description. The cover can still differ without a
face: a non-mature model's civitai.com showcase cover (`docs/features/version-showcase.md`) applies
to civitai.com viewers on its own.

The editor presents the two faces as the model's civitai.red card and its civitai.com card.

## Who sees which face

The face follows the viewer's browsing level, not only the site:

- A viewer whose browsing level has no mature levels sees the .com face: everyone on civitai.com,
  anyone signed out, and a civitai.red viewer who has mature content turned off. On civitai.red
  such a viewer sees a mature model that has no .com title, or one the listing re-check took off
  .com, under a neutral name instead. The name is `NEUTRAL_MODEL_NAME`, "Mature model (hidden by your browsing settings)" (Go reads it from
  `modelface.json`); a model page under it shows a notice saying why (`titleHidden`), uses the bare
  `/models/<id>` as its URL and canonical rather than a slug of the stand-in, and a notification
  for it names the model type, never the title.
- Everyone else sees the .red listing.
- Link previews (the og card and the page's og:/twitter: tags) on civitai.red show a mature model's
  .red listing, as built meta text only: the title and a description cut to 155 characters, never
  the raw description, so a viewer whose own face is .com is never sent the .red HTML. A signed-out
  page carries that preview pair for crawlers, which cannot be told apart from a signed-out visitor;
  a signed-in viewer's page carries only their own face.
- Under a neutral name the versions carry no stored text either: they are numbered in display
  order, and files and linked components are named by type.
- On civitai.com a mature model never shows its .red description outside the editor read below. It
  shows its .com face only while that face lists it there. Otherwise it shows its own stored title
  with no description, and the rest served as under the neutral name (`servedModelFace` returns
  `title`), but only when `meta.comTitleChecked` records a clean check of exactly that title
  against the managed list in force now (`comTitleChecked.list` is a hash of that list): a model
  never checked, retitled since, or checked before the list last changed, gets the neutral name,
  and so does every model while no managed list is in force. The backfill re-stamps under the
  current list. The neutral name also stays when
  `isComTitleHeld` reads a hold in `meta`: the listing check's lock or its stored detection while
  nobody has overturned it (lock applied or not), a text-filter record for the
  title (any recorded `profanityMatches` counts, a conservative read of legacy rows with no
  per-field marker), or a removed .com face. Every hold fails closed. A title that passed the
  managed filter at save time is shown unless one of those holds applies, whichever scan rated the
  model mature. A save stamps a title
  only when the filter it read is the moderators' managed list; the shipped list (flag off or
  flag service unreachable), a fallback or a stale copy stamps nothing. feed-go mirrors the rule
  (`modelface.TitleHeld`, with the list hash from `profanity.Checker.ListVersion`; one shared
  vector table pins both hashes).
- The owner and moderators see the same face as anyone else on the model page. The model editor
  asks `model.getById` with `forEditor: true`, and only then do they get both.

`servedModelFace` in `src/shared/utils/model-sfw-face.ts` is the rule, from the host, the viewer's
`showsSfwFace(browsingLevel)` and whether it is an editor read or a link preview. A server caller
with no viewer (no browsing level) keeps the .red face.

## Storage

Four nullable columns on `Model`:

| Column            | Meaning                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `sfwName`         | The .com title. Set means the face is on; `NULL` means off.                                                                |
| `sfwDescription`  | The .com description. `NULL` while the face is on means .com shows none; the .red description is never shown in its place. |
| `coverImageId`    | The creator's pick for the .red cover.                                                                                     |
| `sfwCoverImageId` | The .com cover: one of the creator's own images rated PG or PG-13.                                                         |

The `sfw*` names follow `UserProfile.sfwBio` / `sfwCoverImageId`. They are unrelated to
`Model.sfwOnly`, which restricts what a resource may generate.

The cover columns have no foreign key: a deleted image falls back to the derived cover, which is
the first image of the creator's latest version.

## Listing a mature model on civitai.com

A model marked mature (`nsfw = true`) normally has its `nsfwLevel` forced to the mature levels,
so no .com browsing level matches it. Once its .com face is complete (a .com title and a valid
.com cover), `updateModelNsfwLevels` adds the cover's own level to the model's. The model then
matches .com in the feed, both metric tables and search, with no filter changes. Its `nsfw` flag
and its .red standing do not change.

The cover only counts while it is a scanned, unflagged image on one of the creator's published
posts on a published version of the model. The level is recomputed when the face or a cover is
saved, when one of the creator's images or posts on the model is deleted, blocked or otherwise
moderated, when a version is unpublished, and when an image's rating changes. When the cover stops
qualifying, the model leaves .com again.

The editor's .com tab says "Not listed on civitai.com" when a saved cover does not count, with what
to change (`comCoverState` in `src/shared/utils/model-sfw-face.ts`). Any review or moderation state
on the image reads the same as a flag.

For a mature model shown through its face, the feed sends .com viewers only its PG/PG-13 images.

`hasSfwFace` on model responses and search documents marks a complete face. The client-side drop
of mature models on .com and the model page's redirect to .red both exempt it.

Version levels are not changed, so mature versions do not appear in SFW-only contexts such as the
generator's resource picker.

## Content check

Saving a .com title or description runs it through the text-scan, the same classifier, prompts and
model that decide whether a model is marked mature, asking only for its nsfw rating. A field rated
above PG-13, or a check that could not run, is refused. The preview (`text-scan/preview.ts`)
registers no callback and names no entity, so it writes no moderation record. The editor runs the same check as the creator
types (`model.checkSfwFace`) and shows the result above each field, with the classifier's rating
and reason. It also checks version names
and trigger words, which .com shows unchanged.

The .com fields are never fed to the automatic checks that set `Model.nsfw`; those keep reading the
.red title and description.

A .com face is also refused when the model's own listing (.red title, description and trigger
words) fails the listing check. The refusal names those fields; the check's reason is kept for
moderators and never sent to the owner. A check that could not run says so, separately.

The listing check's verdict is stored on the model (`meta.comFaceIntent`, server-owned, hidden from
clients) with a hash of the text it read, and reused while that text is unchanged, so a repeat
attempt is not judged again. A detection means the model is made for sexual content: when it was
read from the model's stored listing and the model is marked mature, the nsfw rating is locked
(`model-com-face-intent.service.ts`, marker source `com-face-intent`). A model that is not marked
mature keeps listing by its images and is refused a face without a lock; if it is later marked
mature, the stored detection locks it on the next attempt, unless a moderator has ruled on its
rating since. A text-scan rating marker the lock replaces is kept on the verdict and put back when
the lock is lifted. The refusal offers the dispute only while the lock is the listing check's. A
rating marked mature by the text scan alone carries no lock, so the owner can still add a face, but
the owner cannot unmark it, or remove the face that listed it, without editing the text.

A model whose .red text the text scan reads as mature is not marked mature while it has a complete
.com face whose text passed the check (`meta.sfwFaceCheckedAt`, a stamp of what was checked and the
prompt version that checked it; a new prompt version re-checks the face). The verdict is held on
the model (`meta.comFaceHeldVerdict`) and applied in the same transaction as any write that takes
the face away: the model is marked mature and the owner gets the rating notice; an already-mature
model gets the text scan's marker; where the rating is held (minor, POI, Private, SFW-only lock), it
waits as a moderator's lead. This holds even when the same save edits the .red title or
description: the rescan that follows a lost face reads the new text, and if it is no longer mature
it releases the marker, so the owner can change the rating. While a verdict is held, the owner of a
model already marked mature cannot unmark it, as for the scan's marker; a rescan that reads edited
text as not mature drops the held verdict.

### Dispute

The .com tab of the editor explains the lock and offers **Dispute**, which files a locked-setting
review of the nsfw lock tagged `dispute: comFaceIntent`, only when it names that lock alone and no
moderator has ruled on it (a rejected review included) since it was set. A job (`com-face-intent-disputes`, every
10 minutes) re-checks each one with a slower pass. If that allows it, the review is approved as
the system: the lock and its marker go, the stored detection is marked overturned, and the owner
is told. Anything else stays in the moderators' lock-review queue, marked with what the re-check
found. A moderator who approves any review lifting the nsfw lock also overturns the detection.
Each re-check is logged with the first verdict, as a sample for tuning the check. Creator Studio's
Make Safe shows a refused model with a **Dispute** link to the editor.

Creator Studio's models page counts the creator's published mature models with no face, no nsfw
lock and no flag ruling a face out, in a banner that opens the "Can be listed on civitai.com"
filter (`comFaceReadySql`), where Make Safe drafts their faces in bulk.

## Listing re-check

When the owner saves the face, edits the .red title, description, version names or trigger words,
or adds a version to a model with a .com face, a job (`model-com-face-recheck.service.ts`) checks it again. The version names and
trigger words, which .com shows unchanged, are rated as the .com title is; a mature rating takes the
face off .com: the .com cover is cleared, the .com title and description stay, and
`meta.comFaceRemoved` records it. A civitai.red viewer with no mature levels then gets the neutral name
too, as on .com. The editor shows the owner a notice on both tabs; for a non-mature model, which stays
on .com, it says only that the .com cover was removed.

The marker goes when the owner sets a .com cover again (through the save checks), turns the face
off, or edits the listing so that it passes both checks. That edit gets one check, once the owner has
stopped editing for two minutes; no verdict keeps the marker. The old cover is not put back.
Creator Studio's Make Safe can draft a removed face again.

## Draft action

"Draft a civitai.com version" (`model.draftSfwFace`) asks the orchestrator's chat completion to
rewrite the current title and description for .com. If the check still flags the draft, it gets
one revision. Nothing is saved until the creator saves.

## Where it is read

- The model page (`getModelHandler`) and link previews (`/api/og`).
- The model feed and everything built on it (`getModelsRaw`): browse, home blocks, collections and
  API v1 lists.
- Search hits, resolved in the card, autocomplete, quick search and the generator picker.

Code: `src/shared/utils/model-sfw-face.ts`, `src/server/services/model-sfw-face.service.ts`,
`src/server/services/model-cover.service.ts`, `src/components/Resource/Forms/ModelListingTabs.tsx`.
