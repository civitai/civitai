import { Alert, Button, Text } from '@mantine/core';
import * as z from 'zod';
import { IconLock } from '@tabler/icons-react';
import clsx from 'clsx';
import { useRouter } from 'next/router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSectionMute } from '~/components/CommentsV3/useSectionMute';
import {
  useSongComments,
  useSongTimeChoice,
} from '~/components/Music/TimedComments/SongCommentsContext';
import { SongTimeChip } from '~/components/Music/TimedComments/TimedCommentChips';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { EditorCommandsRef } from '~/components/RichTextEditor/RichTextEditorComponent';
import { StickerPicker } from '~/components/Sticker/StickerPicker';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { Form } from '~/libs/form/components/Form';
import { InputRTE } from '~/libs/form/inputs/InputRTE';
import { useForm } from '~/libs/form/hooks/useForm';
import { commentContentSchema, commentSectionSchema } from '~/server/schema/commentv3.schema';
import { removeDuplicates } from '~/utils/array-helpers';
import { useCommentSection } from './CommentSectionContext';
import type { CommentV3Comment } from './types';
import { useCommentMutations } from './useCommentMutations';
import classes from '~/components/CommentsV3/CommentComposer.module.scss';

const contentSchema = z.object({ content: commentContentSchema });

/**
 * The editor. Writes a new top-level comment, a reply under `parent`, or an edit of `editing`.
 * The toolbar is hidden, so the sticker picker sits in the footer once the editor has focus.
 */
export function CommentEditor({
  parent,
  editing,
  autoFocus,
  onDone,
}: {
  parent?: CommentV3Comment;
  editing?: CommentV3Comment;
  autoFocus?: boolean;
  onDone?: () => void;
}) {
  const { byId, borderless } = useCommentSection();
  const mutations = useCommentMutations();
  // A new top-level comment on a song may sit at a time in it; replies and edits never do.
  const song = useSongComments();
  const timed = song && !parent && !editing ? song : null;
  const timeChoice = useSongTimeChoice(timed);
  const editorRef = useRef<EditorCommandsRef | null>(null);
  const [focused, setFocused] = useState(!!autoFocus);
  const form = useForm({
    schema: contentSchema,
    defaultValues: { content: editing?.content ?? '' },
    shouldUnregister: false,
    // Not onBlur: pressing Cancel blurs the editor, which flashed "cannot be empty" before it closed.
    mode: 'onSubmit',
  });

  // Mention suggestions: the people already in this conversation.
  const suggestions = useMemo(
    () =>
      removeDuplicates(
        [...byId.values()].flatMap((c) =>
          c.user ? [{ id: c.user.id, label: c.user.username ?? '' }] : []
        ),
        'id'
      ).filter((s) => s.label),
    [byId]
  );

  const close = () => {
    if (!autoFocus) setFocused(false);
    form.reset({ content: editing?.content ?? '' });
    onDone?.();
  };

  const saved = useRef(false);
  const submit = async ({ content }: { content: string }) => {
    try {
      if (editing) await mutations.edit(editing, content);
      else
        await mutations.create(
          content,
          parent ? { id: parent.id, depth: parent.depth } : null,
          timed ? timeChoice.timestampSec() : undefined
        );
      saved.current = true;
    } catch {
      // The adapter has already shown the error.
    }
  };
  // Reset only once handleSubmit has finished: it marks the form submitted after `submit` returns,
  // so a reset inside `submit` is undone and the emptied editor re-validates as "cannot be empty".
  const { isSubmitSuccessful } = form.formState;
  useEffect(() => {
    if (!isSubmitSuccessful || !saved.current) return;
    saved.current = false;
    close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSubmitSuccessful]);

  return (
    <Form form={form} onSubmit={submit} className="flex min-w-0 flex-1 flex-col gap-4">
      <InputRTE
        innerRef={editorRef}
        name="content"
        disabled={mutations.saving}
        includeControls={['formatting', 'link', 'mentions', 'sticker']}
        defaultSuggestions={suggestions}
        placeholder={byId.size ? 'Type your comment...' : 'Be the first to leave a comment...'}
        autoFocus={focused}
        onFocus={!autoFocus ? () => setFocused(true) : undefined}
        onSuperEnter={() => form.handleSubmit(submit)()}
        classNames={{
          root: clsx('rounded-3xl', borderless && 'border-none'),
          content: clsx(classes.content, 'rounded-3xl'),
        }}
        data-testid="comment-form"
        inputClasses="break-words"
        hideToolbar
      />
      {focused && (
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <StickerPicker
              position="top-start"
              onSelect={(sticker) => {
                editorRef.current?.insertSticker({ id: sticker.id, slug: sticker.slug });
                void form.trigger('content');
              }}
            />
            {timed && timed.durationSec > 0 && <SongTimeChip choice={timeChoice} />}
          </div>
          <div className="flex items-center gap-2.5">
            <Button variant="default" size="xs" onClick={close}>
              Cancel
            </Button>
            <Button
              type="submit"
              size="xs"
              loading={mutations.saving}
              disabled={!form.formState.isDirty}
            >
              {editing ? 'Save' : 'Comment'}
            </Button>
          </div>
        </div>
      )}
    </Form>
  );
}

/**
 * The composer with the states a reader can be in: signed out, read-only, without permission,
 * locked or muted (the section's mute control stays reachable in both), or writing. Top-level, or
 * a standing reply box under `parent` (a thread dialog's root).
 */
export function CommentComposer({ parent }: { parent?: CommentV3Comment } = {}) {
  const router = useRouter();
  const currentUser = useCurrentUser();
  const { entityType, entityId, isMuted, isReadonly, forceLocked, focusedThread, ...section } =
    useCommentSection();
  const locked = section.locked || (!!parent && (parent.locked || !!focusedThread?.locked));
  const target = commentSectionSchema.safeParse({ entityType, entityId });
  const sectionMute = useSectionMute({
    target: target.success ? target.data : undefined,
    enabled: true,
  });

  if (!currentUser)
    return (
      <Alert>
        <Text size="sm" ta="center">
          You must{' '}
          <Text
            c="blue.4"
            component={Link}
            href={`/login?returnUrl=${router.asPath}`}
            rel="nofollow"
            inline
          >
            sign in
          </Text>{' '}
          to add a comment
        </Text>
      </Alert>
    );
  if (forceLocked)
    return (
      <Alert color="yellow" classNames={{ message: 'text-center' }}>
        You do not have permissions to add comments.
      </Alert>
    );
  if (isReadonly)
    return (
      <Alert color="yellow" icon={<IconLock />} classNames={{ message: 'text-center' }}>
        Civitai is currently in read-only mode
      </Alert>
    );
  if (locked || isMuted)
    return (
      <div className="flex items-center gap-3">
        <Alert
          color="yellow"
          icon={<IconLock />}
          className="flex-1"
          classNames={{ message: 'text-center' }}
        >
          {isMuted
            ? 'You cannot add comments because you have been muted'
            : 'This thread has been locked'}
        </Alert>
        {sectionMute.control}
      </div>
    );

  return (
    <div className="flex items-start gap-3">
      <UserAvatar user={currentUser} size="md" />
      <CommentEditor parent={parent} />
      {sectionMute.control}
    </div>
  );
}
