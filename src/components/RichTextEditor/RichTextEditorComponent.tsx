import type { InputWrapperProps, MantineSize } from '@mantine/core';
import { Group, Input, Text } from '@mantine/core';
import { openContentDialog } from '~/components/Dialog/Common/ContentDialog';
import type { RichTextEditorProps } from '@mantine/tiptap';
import { Link, RichTextEditor as RTE } from '@mantine/tiptap';
import { IconAlertTriangle, IconUnlink } from '@tabler/icons-react';
import { TextStyleKit } from '@tiptap/extension-text-style';
import { Placeholder, Selection } from '@tiptap/extensions';
import type { Editor, Extensions } from '@tiptap/react';
import { Extension, nodePasteRule, useEditor } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import StarterKit from '@tiptap/starter-kit';
import dynamic from 'next/dynamic';
import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { InsertEmbedControl } from '~/components/RichTextEditor/InsertEmbedControl';
import { constants } from '~/server/common/constants';
import { validateThirdPartyUrl } from '~/utils/string-helpers';
import { trpc } from '~/utils/trpc';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { ImageSizeMenu } from './ImageSizeMenu';
import { InsertImageControl, InsertImageControlLegacy } from './InsertImageControl';
import { getSuggestions } from './suggestion';
import classes from './RichTextEditorComponent.module.scss';
import clsx from 'clsx';
import { EdgeMediaEditNode } from '~/components/TipTap/EdgeMediaNode';
import { CustomHeading } from '~/shared/tiptap/custom-heading.node';
import { MentionNode } from '~/components/TipTap/MentionNode';
import { InstagramNode } from '~/components/TipTap/InstagramNode';
import { StrawPollNode } from '~/components/TipTap/StrawPollNode';
import type { MediaType } from '~/shared/utils/prisma/enums';
import { CustomImage } from '~/libs/tiptap/extensions/CustomImage';
import { CustomYoutubeNode } from '~/shared/tiptap/custom-youtube-node';
import { EmbedNode } from '~/shared/tiptap/embed.node';
import { SizedImageEditNode } from './SizedImageEditNode';
import { TimestampEditNode } from '~/components/TipTap/TimestampNode';
import { WithheldMediaEditNode } from '~/components/TipTap/WithheldMediaNode';
import { withWithheldHref } from '~/shared/tiptap/withheld-link';
import { StickerEditNode } from '~/components/TipTap/StickerNode';
import { useOwnedSticker } from '~/components/Sticker/sticker.util';
import { InsertStickerControl } from '~/components/RichTextEditor/InsertStickerControl';
import { STICKER_SURFACES } from '~/shared/utils/sticker-token';
import type { StickerSurface } from '~/shared/utils/sticker-token';
import { InsertTimestampControl } from '~/components/RichTextEditor/InsertTimestampControl';
import { TextColorControl } from './TextColorControl';
import { TextAlignControl } from '~/components/RichTextEditor/TextAlignControl';
import { markdownTableExtensions } from '~/shared/tiptap/markdown-table';
import { articleBlockExtensions } from '~/shared/tiptap/article-blocks';
import { TextAlignExtension } from '~/shared/tiptap/text-align';
import { InsertBlurbControl } from '~/components/RichTextEditor/InsertBlurbControl';
import { openBlurbManager } from '~/components/Dialog/triggers/blurb-manager';
import { insertBlurb } from '~/components/RichTextEditor/blurb.util';
import { BlurbEditNode, BlurbEditorProvider } from '~/components/TipTap/BlurbNode';
import { CivitaiEmbedEditNode } from '~/components/TipTap/CivitaiEmbedEditNode';
import { SpoilerBlockNode, SpoilerMark } from '~/shared/tiptap/spoiler.node';
import {
  SpoilerBlockControl,
  SpoilerTextControl,
} from '~/components/RichTextEditor/InsertSpoilerControl';

import { CleanPaste } from '~/components/RichTextEditor/article-tools/clean-paste';
import { useArticleToolLabels } from '~/components/RichTextEditor/article-tools/article-tool-labels';
import { withRemoveButton } from '~/components/RichTextEditor/article-tools/removable-embed';

const ArticleToolbar = dynamic(() =>
  import('./article-tools/ArticleToolbar').then((m) => m.ArticleToolbar)
);
const ArticleStatusBar = dynamic(() =>
  import('./article-tools/ArticleToolbar').then((m) => m.ArticleStatusBar)
);
const InsertMarkdownControl = dynamic(() =>
  import('./InsertMarkdownControl').then((m) => m.InsertMarkdownControl)
);

// const mapEditorSizeHeight: Omit<Record<MantineSize, string>, 'xs'> = {
//   sm: '30px',
//   md: '50px',
//   lg: '70px',
//   xl: '90px',
// };
const mapEditorSize: Omit<Record<MantineSize, CSSProperties>, 'xs'> = {
  sm: {
    minHeight: 30,
    fontSize: 14,
  },
  md: {
    minHeight: 50,
  },
  lg: {
    minHeight: 70,
  },
  xl: {
    minHeight: 90,
  },
};

function openLinkWhitelistRequestModal() {
  return openContentDialog({
    title: (
      <Group gap="xs">
        <IconAlertTriangle color="gold" />
        <Text size="lg">Blocked URL</Text>
      </Group>
    ),
    children: (
      <Text>
        The URL you entered is not allowed. You can submit a request to add it to the whitelist.
        Please follow{' '}
        <Text
          component="a"
          href="https://forms.gle/MzMCVA4mq3r4osv6A"
          target="_blank"
          rel="nofollow noreferrer"
        >
          this link
        </Text>{' '}
        to do so.
      </Text>
    ),
  });
}

const LinkWithValidation = Link.extend({
  onUpdate() {
    const url = this.editor.getAttributes('link')?.href;

    if (url) {
      const valid = validateThirdPartyUrl(url);
      if (!valid) {
        this.editor.chain().focus().extendMarkRange('link').unsetLink().run();
        openLinkWhitelistRequestModal();
      }
    }
  },
}).configure({
  validate: (url) => {
    const valid = validateThirdPartyUrl(url);
    if (!valid) openLinkWhitelistRequestModal();

    return valid;
  },
});

export function RichTextEditor({
  id,
  label,
  labelProps,
  description,
  withAsterisk,
  error,
  placeholder,
  value,
  onChange,
  includeControls = ['formatting'],
  disabled = false,
  hideToolbar = false,
  editorSize = 'sm',
  reset = 0,
  autoFocus,
  defaultSuggestions,
  innerRef,
  onSuperEnter,
  withLinkValidation,
  withoutBlockContainers = false,
  stickyToolbar,
  toolbarOffset = 0,
  inputClasses,
  compactToolbar = false,
  headingLevels = [1, 2, 3],
  articleTools = false,
  stickerSurface = 'comment',
  ...props
}: Props) {
  const articleToolLabels = useArticleToolLabels();
  const addHeading = includeControls.includes('heading');
  const addFormatting = includeControls.includes('formatting');
  const addColors = addFormatting && includeControls.includes('colors');
  const addList = includeControls.includes('list');
  const addLink = includeControls.includes('link');
  const addVideo = includeControls.includes('video');
  const addImages = includeControls.includes('media');
  const addMedia = addImages || addVideo;
  const addMentions = includeControls.includes('mentions');
  const addPolls = includeControls.includes('polls');
  const addTimestamp = includeControls.includes('timestamp');
  const addStickers = includeControls.includes('sticker');
  const addBlurbs = includeControls.includes('blurb');
  // Needs the addVideo branch: only it registers the image nodes that carry `size`.
  const addImageSize = addVideo && includeControls.includes('imageSize');
  const addAlign = includeControls.includes('align');
  const addMarkdown = includeControls.includes('markdown');
  const addSpoilers = includeControls.includes('spoiler');
  const addArticleBlocks = includeControls.includes('articleBlocks');
  const civitaiCardPaste =
    !!useFeatureFlags().articleCivitaiCards && includeControls.includes('civitaiEmbed');

  // Autocomplete and the input rule are insertion paths just like the picker, so
  // they answer to the same flag. StickerPicker gates itself at its own mount
  // point; this is the equivalent for the two that don't go through it.
  // An article offers them in its new toolbar only; the node below is registered either way, so a
  // save without that toolbar keeps the stickers.
  const stickersEnabled =
    !!useFeatureFlags().stickers && addStickers && (stickerSurface !== 'article' || articleTools);
  const stickersConsume = STICKER_SURFACES[stickerSurface].consumes;
  // Latched on first focus: autocomplete and the `:slug:` input rule need the author in the
  // editor, and every comment section mounts one.
  const [stickerDataWanted, setStickerDataWanted] = useState(false);
  const loadStickerData = stickersEnabled && stickerDataWanted;
  const { sticker: ownedStickers } = useOwnedSticker({ enabled: loadStickerData });
  const { data: stickerBalances } = trpc.cosmetic.getStickerBalances.useQuery(undefined, {
    enabled: loadStickerData && stickersConsume,
  });
  // Exhausted stickers stay out of autocomplete and the input rule — offering
  // one from a menu that never mentions the balance just fails at submit.
  const availableStickers = useMemo(() => {
    if (!stickersEnabled) return [];
    if (!stickersConsume) return ownedStickers.map((x) => ({ ...x, remaining: undefined }));
    const loaded = !!stickerBalances;
    const balances = new Map((stickerBalances ?? []).map((b) => [b.cosmeticId, b.remaining]));
    return ownedStickers
      .filter((x) => balances.get(x.id) !== 0)
      .map((x) => ({ ...x, remaining: loaded ? balances.get(x.id) ?? null : undefined }));
  }, [stickersEnabled, stickersConsume, ownedStickers, stickerBalances]);

  const currentUser = useCurrentUser();
  const blurbsEnabled = !!useFeatureFlags().textBlurbs && addBlurbs;
  const [hasOrphanedBlurb, setHasOrphanedBlurb] = useState(false);
  // Not also "the document holds a chip": `blurb.getMine` is behind the same flag, so a fetch
  // without it is a guaranteed 403 rather than the orphan detection it used to buy.
  const blurbsQuery = trpc.blurb.getMine.useQuery(undefined, {
    enabled: !!currentUser && blurbsEnabled,
  });
  const blurbs = useMemo(() => blurbsQuery.data ?? [], [blurbsQuery.data]);
  const blurbEditorState = useMemo(
    () => ({ blurbs, resolved: blurbsQuery.isSuccess }),
    [blurbs, blurbsQuery.isSuccess]
  );

  const accepts = useMemo(() => {
    const accepts: MediaType[] = [];
    if (addVideo) accepts.push('video');
    if (addImages) accepts.push('image');
    return accepts;
  }, [addImages, addVideo]);

  // A key, not the array: callers pass a fresh array each render, and the editor rebuilds on change.
  const headingLevelsKey = headingLevels.join(',');
  const extensions = useMemo(() => {
    const embed = articleTools ? withRemoveButton : <T,>(node: T) => node;
    const arr: Extensions = [
      Placeholder.configure({ placeholder }),
      StarterKit.configure({
        // heading: !addHeading ? false : { levels: [1, 2, 3] },
        heading: false,
        bulletList: !addList ? false : undefined,
        orderedList: !addList ? false : undefined,
        bold: !addFormatting ? false : undefined,
        italic: !addFormatting ? false : undefined,
        strike: !addFormatting ? false : undefined,
        code: !addFormatting ? false : undefined,
        blockquote: !addFormatting || withoutBlockContainers ? false : undefined,
        codeBlock: !addFormatting || withoutBlockContainers ? false : undefined,
        dropcursor: !addMedia ? false : undefined,
        underline: !addFormatting ? false : undefined,
        link: false,
      }),
    ];
    // if (addFormatting) arr.push(Underline);
    if (addColors) arr.push(TextStyleKit);
    if (addLink) {
      const linkExtension = withLinkValidation ? LinkWithValidation : Link;
      arr.push(withWithheldHref(linkExtension));
    }
    if (addHeading) arr.push(CustomHeading.configure({ levels: headingLevels }));
    if (onSuperEnter)
      arr.push(
        Extension.create({
          name: 'onSubmitShortcut',
          addKeyboardShortcuts: () => ({
            'Mod-Enter': () => {
              onSuperEnter();
              return true; // Dunno why they want a boolean here
            },
          }),
        })
      );
    if (addVideo) {
      arr.push(
        EdgeMediaEditNode.configure({ accepts, inline: true, resizable: addImageSize }),
        SizedImageEditNode.configure({ inline: true, resizable: addImageSize })
      );
    } else if (addImages) {
      arr.push(CustomImage.configure({ inline: true }));
    }
    if (addMedia) {
      arr.push(
        embed(
          CustomYoutubeNode.extend({
            addPasteRules() {
              return [
                nodePasteRule({
                  find: /^(https?:\/\/)?(www\.|music\.)?(youtube\.com|youtu\.be)(?!.*\/channel\/)(?!\/@)(.+)?$/g,
                  type: this.type,
                  getAttributes: (match) => ({ src: match.input }),
                }),
              ];
            },
          })
        ),
        embed(InstagramNode),
        embed(EmbedNode)
      );
    }
    if (addMentions)
      arr.push(MentionNode.configure({ suggestion: getSuggestions({ defaultSuggestions }) }));
    if (addPolls) arr.push(embed(StrawPollNode));
    // Always register the timestamp node so pasting/typing `<t:...>` converts
    // anywhere; the toolbar insert button is gated by the `timestamp` control.
    arr.push(TimestampEditNode, WithheldMediaEditNode);
    // Only editors whose save keeps stickers (comments and articles) pass the `sticker` control.
    // Elsewhere, dropping a pasted sticker on parse beats rendering it and having it vanish on save.
    if (addStickers) arr.push(StickerEditNode);
    if (addBlurbs) arr.push(BlurbEditNode);
    if (addAlign) arr.push(TextAlignExtension);
    if (addMarkdown) arr.push(...markdownTableExtensions);
    if (addSpoilers) arr.push(SpoilerMark, SpoilerBlockNode);
    // Registered with or without `articleTools`, so a save without them keeps the blocks.
    if (addArticleBlocks) arr.push(...articleBlockExtensions);
    // Selection: keeps the selected text marked while a toolbar popover has the focus.
    if (articleTools) arr.push(CleanPaste, Selection);
    // Registered everywhere, like the timestamp node, so content holding cards survives a save.
    arr.push(CivitaiEmbedEditNode.configure({ pasteToCard: civitaiCardPaste }));

    return arr;
  }, [
    civitaiCardPaste,
    addStickers,
    addBlurbs,
    addAlign,
    addMarkdown,
    addSpoilers,
    addArticleBlocks,
    articleTools,
    addList,
    addFormatting,
    withoutBlockContainers,
    addColors,
    addLink,
    withLinkValidation,
    addHeading,
    headingLevelsKey,
    onSuperEnter,
    addMedia,
    addMentions,
    addPolls,
    accepts,
  ]);

  const editor = useEditor({
    extensions,
    content: value?.startsWith('{') ? JSON.parse(value) : value,
    onUpdate: onChange ? ({ editor }) => onChange(editor.getHTML()) : undefined,
    editable: !disabled,
    immediatelyRender: false,
    // onDelete: (props) => console.log(props), // TODO - handle image/video delete from s3 bucket
    shouldRerenderOnTransaction: true,
  });

  const editorRef = useRef<Editor>();

  // Sync `value` -> editor content on prop changes. Three cases:
  //   1. `value` cleared (e.g. after a form submission) -> wipe editor.
  //   2. Editor was still empty when `value` arrived later (an async
  //      seed pattern: parent mounts the editor with `''`, then
  //      `useEffect`s in real HTML from a `useQuery` result). Without
  //      this branch the editor never picks up the seeded value and
  //      the user sees an empty body — `useEditor({ content })` only
  //      reads `content` on mount. Bit `/3d-models/[id]/edit.tsx` -> the
  //      description silently vanished on Save.
  //   3. Everything else (user has been typing): leave the editor
  //      alone so we don't stomp on their cursor / undo stack.
  useEffect(() => {
    if (!editor) return;
    if (!value) {
      editor.commands.clearContent();
      return;
    }
    if (editor.isEmpty && editor.getHTML() !== value) {
      editor.commands.setContent(value);
    }
  }, [editor, value]);

  useEffect(() => {
    if (reset > 0 && editor && value && editor.getHTML() !== value) {
      editor.commands.setContent(value);
    }
  }, [reset]); //eslint-disable-line

  useEffect(() => {
    if (editor && autoFocus) editor.commands.focus('end', { scrollIntoView: true });
  }, [editor, autoFocus]);

  // isFocused: autoFocus can focus the editor before this listener attaches.
  useEffect(() => {
    if (!editor || !stickersEnabled || stickerDataWanted) return;
    if (editor.isFocused) {
      setStickerDataWanted(true);
      return;
    }
    const want = () => setStickerDataWanted(true);
    editor.on('focus', want);
    return () => {
      editor.off('focus', want);
    };
  }, [editor, stickersEnabled, stickerDataWanted]);

  useEffect(() => {
    if (editor && !editorRef.current) editorRef.current = editor;
  }, [editor]);

  // Written into per-editor storage rather than passed as an extension option:
  // ownership loads async, and changing the extension array rebuilds the editor.
  useEffect(() => {
    if (!editor) return;
    // No early return on the flag: availableStickers is already [] when it's off,
    // and skipping the write would leave stale availability in storage if the flag
    // flips mid-session, keeping both insertion paths alive.
    const storage = editor.extensionStorage.sticker;
    if (storage) storage.available = availableStickers;
  }, [editor, availableStickers]);

  useEffect(() => {
    const storage = editor?.extensionStorage.blurb;
    if (!storage) return;
    storage.available = blurbs;
    storage.loading = blurbsQuery.isLoading;
    storage.enabled = blurbsEnabled;
    storage.onManage = () =>
      openBlurbManager({
        onInsert: (blurb) => {
          if (editor) insertBlurb(editor, blurb);
        },
      });
    storage.refresh?.();
  }, [editor, blurbs, blurbsQuery.isLoading, blurbsEnabled]);

  useEffect(() => {
    if (!editor || !addBlurbs) return;
    const known = blurbsQuery.isSuccess ? new Set(blurbs.map((blurb) => blurb.id)) : null;
    const scan = () => {
      let orphaned = false;
      editor.state.doc.descendants((node) => {
        if (node.type.name !== 'blurb') return true;
        if (known && !known.has(node.attrs.id)) orphaned = true;
        return false;
      });
      setHasOrphanedBlurb(orphaned);
    };
    scan();
    editor.on('update', scan);
    return () => {
      editor.off('update', scan);
    };
  }, [editor, addBlurbs, blurbs, blurbsQuery.isSuccess]);

  // Used to call editor commands outside the component via a ref
  useImperativeHandle(innerRef, () => ({
    insertContentAtCursor: (value) => {
      if (editorRef.current && innerRef) {
        const currentPosition = editorRef.current.state.selection.$anchor.pos;
        editorRef.current.commands.insertContentAt(currentPosition, value);
      }
    },
    // Composers that hide the toolbar mount the picker themselves, so they need
    // the command without the control. Same command the toolbar control calls.
    insertSticker: (attributes) => {
      editorRef.current?.chain().focus().setSticker(attributes).run();
    },
    focus: () => {
      if (editorRef.current && innerRef) {
        editorRef.current.commands.focus('end');
      }
    },
  }));

  const editorSizeStyles = mapEditorSize[editorSize] || mapEditorSize.sm;

  return (
    <BlurbEditorProvider value={blurbEditorState}>
      <Input.Wrapper
        id={id}
        label={label}
        labelProps={labelProps}
        description={description}
        withAsterisk={withAsterisk}
        error={error}
        className={inputClasses}
      >
        <RTE
          {...props}
          {...(articleTools && { labels: articleToolLabels })}
          editor={editor}
          id={id}
          classNames={{
            ...props.classNames,
            content: clsx(
              classes.richTextEditor,
              addImageSize && classes.sizedImages,
              props.classNames && 'content' in props.classNames
                ? props.classNames.content
                : undefined
            ),
            toolbar: clsx(
              'border-l border-l-gray-4 dark:border-l-dark-4',
              props.classNames && 'toolbar' in props.classNames
                ? props.classNames.toolbar
                : undefined
            ),
          }}
          style={
            {
              '--editor-min-height': editorSizeStyles.minHeight
                ? `${editorSizeStyles.minHeight}px`
                : undefined,
              '--editor-font-size': editorSizeStyles.fontSize
                ? `${editorSizeStyles.fontSize}px`
                : undefined,
            } as React.CSSProperties
          }
        >
          {!hideToolbar && articleTools && (
            <ArticleToolbar
              accepts={accepts}
              snippets={blurbsEnabled && <InsertBlurbControl />}
              stickers={stickersEnabled && <InsertStickerControl surface={stickerSurface} />}
              stickyToolbar={stickyToolbar}
              toolbarOffset={toolbarOffset}
            />
          )}
          {!hideToolbar && !articleTools && (
            <RTE.Toolbar sticky={stickyToolbar} stickyOffset={toolbarOffset}>
              {addHeading && (
                <RTE.ControlsGroup>
                  {headingLevels.includes(1) && <RTE.H1 />}
                  {headingLevels.includes(2) && <RTE.H2 />}
                  {headingLevels.includes(3) && <RTE.H3 />}
                </RTE.ControlsGroup>
              )}

              {addFormatting && (
                <RTE.ControlsGroup>
                  <RTE.Bold />
                  <RTE.Italic />
                  {!compactToolbar && (
                    <>
                      <RTE.Underline />
                      <RTE.Strikethrough />
                      <RTE.ClearFormatting />
                      {!withoutBlockContainers && <RTE.CodeBlock />}
                    </>
                  )}
                  {addColors && <TextColorControl colors={constants.richTextEditor.presetColors} />}
                </RTE.ControlsGroup>
              )}

              {addList && (
                <RTE.ControlsGroup>
                  <RTE.BulletList />
                  <RTE.OrderedList />
                </RTE.ControlsGroup>
              )}

              {addMarkdown && (
                <RTE.ControlsGroup>
                  <InsertMarkdownControl />
                </RTE.ControlsGroup>
              )}

              {addAlign && (
                <RTE.ControlsGroup>
                  <TextAlignControl />
                </RTE.ControlsGroup>
              )}

              {addLink && (
                <RTE.ControlsGroup>
                  <RTE.Link />
                  {!compactToolbar && <RTE.Unlink />}
                </RTE.ControlsGroup>
              )}

              {addMedia && (
                <RTE.ControlsGroup>
                  {addVideo && addImages ? (
                    <InsertImageControl accepts={accepts} />
                  ) : addImages ? (
                    <InsertImageControlLegacy maxFileSize={constants.richTextEditor.maxFileSize} />
                  ) : null}
                  <InsertEmbedControl />
                </RTE.ControlsGroup>
              )}
              {addPolls && !addMedia && (
                <RTE.ControlsGroup>
                  <InsertEmbedControl />
                </RTE.ControlsGroup>
              )}
              {addSpoilers && (
                <RTE.ControlsGroup>
                  <SpoilerTextControl />
                  <SpoilerBlockControl />
                </RTE.ControlsGroup>
              )}
              {addTimestamp && (
                <RTE.ControlsGroup>
                  <InsertTimestampControl />
                </RTE.ControlsGroup>
              )}
              {stickersEnabled && (
                <RTE.ControlsGroup>
                  <InsertStickerControl surface={stickerSurface} />
                </RTE.ControlsGroup>
              )}
              {blurbsEnabled && (
                <RTE.ControlsGroup>
                  <InsertBlurbControl />
                </RTE.ControlsGroup>
              )}
            </RTE.Toolbar>
          )}

          {editor && (
            // Not for images, to prevent setting them as headings, etc. Not for a blurb either:
            // its words live on the blurb's own row, so every control here would be offering
            // formatting that the next save discards.
            <BubbleMenu
              editor={editor}
              shouldShow={({ editor }) =>
                !editor.state.selection.empty &&
                !editor.isActive('image') &&
                !editor.isActive('media') &&
                !editor.isActive('blurb')
              }
              className={classes.bubbleTooltip}
            >
              <RTE.ControlsGroup>
                {addHeading ? (
                  <>
                    {headingLevels.includes(1) && <RTE.H1 />}
                    {headingLevels.includes(2) && <RTE.H2 />}
                    {headingLevels.includes(3) && <RTE.H3 />}
                  </>
                ) : null}
                {addFormatting ? (
                  <>
                    <RTE.Bold />
                    <RTE.Italic />
                  </>
                ) : null}
                {addList ? <RTE.BulletList /> : null}
                {addLink ? <RTE.Link /> : null}
                {addSpoilers ? <SpoilerTextControl /> : null}
              </RTE.ControlsGroup>
            </BubbleMenu>
          )}

          {editor && addImageSize && <ImageSizeMenu editor={editor} />}

          <RTE.Content />
          {articleTools && <ArticleStatusBar />}

          {hasOrphanedBlurb && (
            <Group gap={8} wrap="nowrap" className="m-3 rounded-sm bg-red-1 p-2.5 dark:bg-red-8/20">
              <IconUnlink size={14} stroke={1.5} className="shrink-0 text-red-6" />
              <Text size="xs">
                This snippet was deleted. The words stay — save and they become ordinary text.
              </Text>
            </Group>
          )}
        </RTE>
      </Input.Wrapper>
    </BlurbEditorProvider>
  );
}

export type EditorCommandsRef = {
  insertContentAtCursor: (value: string) => void;
  insertSticker: (attributes: { id: number; slug?: string }) => void;
  focus: () => void;
};

type ControlType =
  | 'heading'
  | 'formatting'
  | 'list'
  | 'link'
  | 'media'
  | 'video'
  | 'mentions'
  | 'polls'
  | 'colors'
  | 'timestamp'
  | 'sticker'
  | 'blurb'
  | 'imageSize'
  | 'align'
  | 'markdown'
  | 'civitaiEmbed'
  | 'spoiler'
  | 'articleBlocks';
export type Props = Omit<RichTextEditorProps, 'editor' | 'children' | 'onChange'> &
  Pick<InputWrapperProps, 'label' | 'labelProps' | 'description' | 'withAsterisk' | 'error'> & {
    value?: string;
    includeControls?: ControlType[];
    onChange?: (value: string) => void;
    disabled?: boolean;
    hideToolbar?: boolean;
    editorSize?: 'sm' | 'md' | 'lg' | 'xl';
    reset?: number;
    autoFocus?: boolean;
    defaultSuggestions?: Array<{ id: number; label: string }>;
    innerRef?: React.ForwardedRef<EditorCommandsRef>;
    onSuperEnter?: () => void;
    withLinkValidation?: boolean;
    /**
     * Drops blockquote and code block from the `formatting` group. For a surface whose stored
     * allowlist omits them: a control offering markup the save discards promises something it
     * cannot keep.
     */
    withoutBlockContainers?: boolean;
    stickyToolbar?: boolean;
    toolbarOffset?: number;
    inputClasses?: string;
    /**
     * A short toolbar at every width, to fit one row on a phone: bold, italic and the link control only (an empty address in the link
     * popover removes the link), for a surface that offers little markup.
     */
    compactToolbar?: boolean;
    /** The heading levels `heading` offers, for a surface whose stored allowlist omits some. */
    headingLevels?: Array<1 | 2 | 3 | 4>;
    /** The article editor's own toolbar, with paste cleanup. Expects every article control. */
    articleTools?: boolean;
    /** Where the `sticker` control's stickers go: whether placing one spends a use. */
    stickerSurface?: StickerSurface;
  };
