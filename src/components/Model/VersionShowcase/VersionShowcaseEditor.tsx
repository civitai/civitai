import { ActionIcon, Alert, Button, Loader, Modal, Tabs, Text } from '@mantine/core';
import { IconArrowLeft, IconChevronDown, IconPlus } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { Menu } from '~/components/MantineOverlays';
import { useHistoryLayer } from '~/hooks/useHistoryLayer';
import { useIsMobile } from '~/hooks/useIsMobile';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  SHOWCASE_SONGS,
  VERSION_SHOWCASE_LIMIT,
  versionShowcaseSites,
  type ShowcaseOpensOn,
  type VersionShowcaseSite,
} from '~/shared/constants/version-showcase.constants';
import { isComSafeLevel } from '~/shared/utils/model-sfw-face';
import type { RouterOutput } from '~/types/router';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';
import { ShowcaseBrowse } from './ShowcaseBrowse';
import { ShowcaseFilledIn, ShowcasePicks } from './ShowcasePicks';
import { useShowcaseCandidates } from './useShowcaseCandidates';
import {
  addPick,
  canBeCover,
  draftRows,
  feedItem,
  inheritedSite,
  isPicked,
  isSong,
  movePick,
  removePick,
  savedDraft,
  setCover,
  siteLabel,
  type Draft,
  type EditorData,
  type Item,
  type ShowcaseKind,
} from './version-showcase.utils';

type Props = {
  modelVersionId: number;
  /** Opened from "Feature in showcase": this image is added to the picks. */
  addImageId?: number;
};

const modalClassNames = {
  content: 'flex flex-col overflow-hidden',
  header: 'shrink-0',
  title: 'min-w-0 flex-1',
  body: 'flex min-h-0 flex-1 flex-col p-0',
};

export default function VersionShowcaseEditor({ modelVersionId, addImageId }: Props) {
  const dialog = useDialogContext();
  const { data, error } = trpc.versionShowcase.getEditor.useQuery({ modelVersionId });
  const added = trpc.image.get.useQuery({ id: addImageId ?? 0 }, { enabled: !!addImageId });
  const failure = error ?? added.error;

  if (data && (!addImageId || added.data)) return <Editor data={data} added={added.data} />;
  return (
    <Modal {...dialog} title="Edit showcase" size={920}>
      {failure ? (
        <Alert color="yellow">
          <Text size="sm">{failure.message}</Text>
        </Alert>
      ) : (
        <div className="flex justify-center p-8">
          <Loader />
        </div>
      )}
    </Modal>
  );
}

function Editor({ data, added }: { data: EditorData; added?: RouterOutput['image']['get'] }) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const isMobile = useIsMobile({ type: 'media' });
  const { modelVersionId, makesAudio } = data;

  // On civitai.com only the civitai.com showcase is edited, and no mature image is shown.
  const { canViewNsfw } = useFeatureFlags();
  const [site, setSite] = useState<VersionShowcaseSite>(canViewNsfw ? 'red' : 'com');
  const [drafts, setDrafts] = useState<Partial<Record<VersionShowcaseSite, Draft>>>({});
  const [opensOnDraft, setOpensOnDraft] = useState<ShowcaseOpensOn | null>();
  const opensOn = opensOnDraft === undefined ? data.opensOn : opensOnDraft;
  const [kind, setKind] = useState<ShowcaseKind>(
    makesAudio && (!added || isSong(feedItem(added))) ? 'audio' : 'visuals'
  );
  const [browsing, setBrowsing] = useState(false);
  const onPhoneBrowse = !!isMobile && browsing;
  useHistoryLayer(onPhoneBrowse, () => setBrowsing(false));

  const draftOf = (s: VersionShowcaseSite) => drafts[s] ?? savedDraft(data, s);
  const draft = draftOf(site);
  const edit = (change: (draft: Draft) => Draft) =>
    setDrafts((current) => ({
      ...current,
      [site]: change(current[site] ?? savedDraft(data, site)),
    }));

  const refusal = (item: Item) => {
    if (draft.items.some((row) => row.imageId === item.imageId && row.source === 'Owner'))
      return null;
    if (data.removedImageIds.includes(item.imageId))
      return 'This was removed from your showcase, so it can’t be added again.';
    if (site === 'com' && item.nsfwLevel !== undefined && !isComSafeLevel(item.nsfwLevel))
      return 'civitai.com only shows items rated PG or PG-13.';
    if (!makesAudio && isSong(item)) return 'This version’s showcase takes images and videos.';
    if (draft.items.filter((row) => row.source === 'Community').length >= VERSION_SHOWCASE_LIMIT)
      return `You can feature up to ${VERSION_SHOWCASE_LIMIT} items by other creators.`;
    return null;
  };

  useEffect(() => {
    if (!added) return;
    const item = feedItem(added);
    const reason = refusal(item);
    if (reason) showErrorNotification({ title: 'Could not add it', error: new Error(reason) });
    else edit((current) => addPick(current, item));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const payload = (d: Draft) => JSON.stringify(draftRows(d, makesAudio));
  const changes = versionShowcaseSites.flatMap((s) => {
    const next = drafts[s];
    if (!next) return [];
    const saved = savedDraft(data, s);
    const cover = next.cover !== saved.cover;
    // An inherited showcase has no rows on this site yet, and a community cover needs its row.
    const items = payload(next) !== payload(saved) || (cover && !!inheritedSite(data, s));
    return items || cover ? [{ site: s, draft: next, items, cover }] : [];
  });
  const opensOnChanged = opensOn !== data.opensOn;
  const dirty = changes.length > 0 || opensOnChanged;

  const setItems = trpc.versionShowcase.set.useMutation();
  const setSiteCover = trpc.versionShowcase.setCover.useMutation();
  const setOpensOn = trpc.versionShowcase.setOpensOn.useMutation();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    try {
      for (const change of changes) {
        // The server takes a featured image as the cover only once it is saved in the showcase.
        if (change.items)
          await setItems.mutateAsync({
            modelVersionId,
            site: change.site,
            items: draftRows(change.draft, makesAudio),
          });
        if (change.cover)
          await setSiteCover.mutateAsync({
            modelId: data.modelId,
            site: change.site,
            imageId: change.draft.cover,
          });
      }
      if (opensOnChanged) await setOpensOn.mutateAsync({ modelVersionId, opensOn });
      showSuccessNotification({ message: 'Showcase saved' });
      dialog.onClose();
    } catch (error) {
      showErrorNotification({ title: 'Could not save', error: error as Error });
    } finally {
      setSaving(false);
      await Promise.all([
        utils.versionShowcase.getEditor.invalidate({ modelVersionId }),
        utils.image.getInfinite.invalidate(),
        opensOnChanged && utils.model.getById.invalidate({ id: data.modelId }),
      ]);
    }
  };

  const feed = useShowcaseCandidates({ data, site, kind });
  const ofKind = (item: Item) => !makesAudio || isSong(item) === (kind === 'audio');
  const mine = draft.items.filter(ofKind);
  const picks = mine.filter((item) => !item.excluded);
  const takenOut = mine.filter((item) => item.excluded);
  const audio = kind === 'audio';
  const listed = new Set(mine.map((item) => item.imageId));
  const filledIn = audio
    ? feed.fill
        .filter((song) => !listed.has(song.id))
        .slice(0, Math.max(0, SHOWCASE_SONGS - picks.length))
    : [];

  const inherited = drafts[site] ? null : inheritedSite(data, site);
  const cover = draft.items.find((item) => item.imageId === draft.cover);
  const losesListing =
    site === 'com' && data.listedOnComByOwnCover && !audio && cover?.source === 'Community';

  const addTitle = audio ? 'Add songs made with this version' : 'Add images made with this version';
  const browse = (
    <ShowcaseBrowse
      key={`${site}-${kind}`}
      kind={kind}
      feed={feed}
      takenOut={takenOut}
      isPicked={(imageId) => isPicked(draft, imageId)}
      refusal={refusal}
      onToggle={(item) =>
        edit((current) =>
          isPicked(current, item.imageId)
            ? removePick(current, item.imageId)
            : addPick(current, item)
        )
      }
    />
  );

  const picksPane = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4 scrollbar-thin">
      {inherited && (
        <Text size="xs" c="dimmed" mb="xs">
          Same as {siteLabel[inherited]} until you change it.
        </Text>
      )}
      {losesListing && (
        <Alert color="yellow" p="xs" mb="xs">
          <Text size="xs">
            This mature model is listed on civitai.com through your own cover. With another
            creator&apos;s image as the cover, it leaves the civitai.com listings.
          </Text>
        </Alert>
      )}
      <ShowcasePicks
        kind={kind}
        picks={picks}
        cover={data.isLatestPublished ? draft.cover : null}
        canCover={(item) => canBeCover(data, site, item)}
        onMove={(activeId, overId) => edit((current) => movePick(current, activeId, overId))}
        onRemove={(imageId) => edit((current) => removePick(current, imageId))}
        onCover={(imageId) => edit((current) => setCover(current, imageId))}
      />
      {!audio && data.isLatestPublished && draft.cover !== null && (
        <Button
          variant="subtle"
          size="compact-xs"
          mt="xs"
          onClick={() => edit((current) => setCover(current, null))}
        >
          Use the default cover
        </Button>
      )}
      {filledIn.length > 0 && (
        <>
          <PaneTitle count={filledIn.length} className="pt-4">
            Filled in for you
          </PaneTitle>
          <Text size="xs" c="dimmed" mb={4}>
            Most-reacted songs. Keep one to fix its place.
          </Text>
          <ShowcaseFilledIn
            songs={filledIn}
            onKeep={(item) => {
              const reason = refusal(item);
              if (reason)
                return showErrorNotification({
                  title: 'Could not keep it',
                  error: new Error(reason),
                });
              edit((current) => addPick(current, item));
            }}
          />
        </>
      )}
    </div>
  );

  return (
    <Modal
      {...dialog}
      onClose={onPhoneBrowse ? () => setBrowsing(false) : dialog.onClose}
      size={920}
      fullScreen={isMobile}
      padding="md"
      withCloseButton={!onPhoneBrowse}
      closeOnClickOutside={!dirty}
      closeOnEscape={dialog.closeOnEscape && !dirty}
      classNames={modalClassNames}
      styles={isMobile ? undefined : { content: { height: 'min(720px, 85dvh)' } }}
      title={
        onPhoneBrowse ? (
          <div className="flex items-center gap-2">
            <ActionIcon
              variant="subtle"
              color="gray"
              size="lg"
              aria-label="Back to your picks"
              onClick={() => setBrowsing(false)}
            >
              <IconArrowLeft size={20} />
            </ActionIcon>
            <Text fw={600}>{audio ? 'Add songs' : 'Add images'}</Text>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pr-2">
            <div className="min-w-0">
              <Text fw={600}>Edit showcase</Text>
              <Text size="xs" c="dimmed" truncate>
                {data.versionName}
              </Text>
            </div>
            <div className="flex max-sm:-ml-2">
              {makesAudio && (
                <HeaderMenu
                  label="Opens on"
                  note={`What visitors see first${canViewNsfw ? ', on both sites' : ''}`}
                  value={opensOn}
                  options={[
                    {
                      value: null,
                      label: 'Automatic',
                      description: data.isOfficial
                        ? 'Audio, as this is an official model'
                        : 'Audio if you’ve added or picked any, otherwise images & videos',
                    },
                    { value: 'audio', label: 'Audio' },
                    { value: 'visuals', label: 'Images & videos' },
                  ]}
                  onChange={setOpensOnDraft}
                />
              )}
              {canViewNsfw && (
                <HeaderMenu
                  label="Site"
                  value={site}
                  options={(['red', 'com'] as const).map((s) => ({
                    value: s,
                    label: siteLabel[s],
                  }))}
                  onChange={setSite}
                />
              )}
            </div>
          </div>
        )
      }
    >
      {makesAudio && !onPhoneBrowse && (
        <Tabs
          value={kind}
          onChange={(value) => setKind(value as ShowcaseKind)}
          className="shrink-0 px-4"
        >
          <Tabs.List>
            <Tabs.Tab value="audio">Audio</Tabs.Tab>
            <Tabs.Tab value="visuals">Images & videos</Tabs.Tab>
          </Tabs.List>
        </Tabs>
      )}
      <div className="flex min-h-0 flex-1">
        {!onPhoneBrowse && (
          <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="Your picks">
            <div className="flex items-center justify-between px-4">
              <PaneTitle count={picks.length} className="py-3">
                Your picks
              </PaneTitle>
              {isMobile && (
                <Button
                  size="xs"
                  leftSection={<IconPlus size={14} />}
                  onClick={() => setBrowsing(true)}
                >
                  {audio ? 'Add songs' : 'Add images'}
                </Button>
              )}
            </div>
            {picksPane}
          </section>
        )}
        {(!isMobile || browsing) && (
          <section
            className="flex min-h-0 min-w-0 flex-1 flex-col border-0 border-solid border-gray-3 sm:border-l dark:border-dark-4"
            aria-label={addTitle}
          >
            {!isMobile && (
              <div className="px-4">
                <PaneTitle className="py-3">{addTitle}</PaneTitle>
              </div>
            )}
            {browse}
          </section>
        )}
      </div>
      <footer className="flex shrink-0 items-center gap-2 border-0 border-t border-solid border-gray-3 px-4 py-3 dark:border-dark-4">
        <Text size="sm" c="dimmed" className="mr-auto" aria-live="polite">
          {onPhoneBrowse ? `${picks.length} picked` : dirty ? 'Unsaved changes' : ''}
        </Text>
        {onPhoneBrowse ? (
          <Button onClick={() => setBrowsing(false)}>Done</Button>
        ) : (
          <>
            <Button variant="default" onClick={dialog.onClose}>
              Cancel
            </Button>
            <Button disabled={!dirty} loading={saving} onClick={save}>
              Save
            </Button>
          </>
        )}
      </footer>
    </Modal>
  );
}

function HeaderMenu<T extends string | null>({
  label,
  note,
  value,
  options,
  onChange,
}: {
  label: string;
  note?: string;
  value: T;
  options: { value: T; label: string; description?: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <Menu withinPortal position="bottom-end">
      <Menu.Target>
        <Button
          size="compact-sm"
          variant="subtle"
          color="gray"
          className="text-black dark:text-white"
          rightSection={<IconChevronDown size={14} />}
        >
          {label}: {options.find((option) => option.value === value)?.label}
        </Button>
      </Menu.Target>
      <Menu.Dropdown maw={300}>
        {note && <Menu.Label>{note}</Menu.Label>}
        {options.map((option) => (
          <Menu.Item
            key={option.label}
            onClick={() => onChange(option.value)}
            fw={option.value === value ? 600 : undefined}
          >
            <div>
              {option.label}
              {option.description && (
                <Text size="xs" c="dimmed">
                  {option.description}
                </Text>
              )}
            </div>
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

function PaneTitle({
  count,
  className,
  children,
}: {
  count?: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <h3 className={`m-0 text-sm font-semibold ${className ?? ''}`}>
      {children}
      {count !== undefined && <span className="text-dimmed ml-2 font-normal">{count}</span>}
    </h3>
  );
}
