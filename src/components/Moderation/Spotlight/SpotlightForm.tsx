import { Badge, Button, Card, Group, List, Loader, SimpleGrid, Stack, Text } from '@mantine/core';
import { IconPhotoOff } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ClipboardEvent } from 'react';
import { useEffect, useRef, useState } from 'react';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import type {
  SpotlightContent,
  SpotlightRow,
  SpotlightSurface,
} from '~/components/Moderation/Spotlight/spotlight.api';
import {
  spotlightFormSchema,
  spotlightFormValues,
} from '~/components/Moderation/Spotlight/spotlight.api';
import { useSpotlightLink } from '~/components/Moderation/Spotlight/useSpotlightLink';
import { Form } from '~/libs/form/components/Form';
import { useForm } from '~/libs/form/hooks/useForm';
import { InputCheckbox } from '~/libs/form/inputs/InputCheckbox';
import { InputText } from '~/libs/form/inputs/InputText';
import type { ResolvedSpotlight, SpotlightImage } from '~/server/schema/landing-spotlight.schema';
import { SPOTLIGHT_HOOK_MAX, SPOTLIGHT_TITLE_MAX } from '~/server/schema/landing-spotlight.schema';

type Props = {
  surface: SpotlightSurface;
  row?: SpotlightRow;
  submitLabel: string;
  /** Resolves true when the write took, which resets a create form. */
  onSubmit: (content: SpotlightContent) => Promise<boolean>;
  onCancel?: () => void;
};

const LINK_LABEL: Record<SpotlightSurface, string> = { Models: 'Model link', Music: 'Song link' };
const LINK_PLACEHOLDER: Record<SpotlightSurface, string> = {
  Models: 'https://civitai.com/models/<id>',
  Music: 'https://civitai.com/images/<id>',
};

export function SpotlightForm({ surface, row, submitLabel, onSubmit, onCancel }: Props) {
  const form = useForm({
    schema: spotlightFormSchema,
    defaultValues: spotlightFormValues(surface, row),
  });
  const [submitting, setSubmitting] = useState(false);
  const [coverImageId, setCoverImageId] = useState(row?.coverImageId ?? null);
  const isModels = surface === 'Models';

  const [url, articleUrl, title] = form.watch(['url', 'articleUrl', 'title']);
  const entity = useSpotlightLink(surface, url ?? '');
  const article = useSpotlightLink(surface, isModels ? articleUrl ?? '' : '', 'article');
  const resolved = entity.result?.kind === 'article' ? null : entity.result;
  const candidates = resolved?.kind === 'model' ? resolved.coverCandidates : [];

  // An edit re-checks the row's own links at once rather than after the debounce.
  const { resolveNow: resolveEntity } = entity;
  const { resolveNow: resolveArticle } = article;
  useEffect(() => {
    const initial = spotlightFormValues(surface, row);
    if (initial.url) resolveEntity(initial.url);
    if (isModels && initial.articleUrl) resolveArticle(initial.articleUrl);
    // Only the values the form opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The title follows the linked entity's name until the moderator writes their own.
  const autoTitle = useRef<string | null>(null);
  const resolvedName = resolved?.name;
  useEffect(() => {
    if (!resolvedName) return;
    const current = form.getValues('title');
    if (current === resolvedName || (current && current !== autoTitle.current)) return;
    autoTitle.current = resolvedName;
    form.setValue('title', resolvedName);
    // Keyed on the name alone: `form` is not referentially stable, and setting the title re-renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedName]);

  const cover = candidates.find((candidate) => candidate.id === coverImageId) ?? null;
  const articleReady = !articleUrl?.trim() || !!article.result?.eligible;
  const canSave = !!resolved?.eligible && articleReady && (!isModels || !!cover) && !!title?.trim();

  const handleSubmit = async () => {
    if (!resolved || !canSave) return;
    const values = form.getValues();
    const content: SpotlightContent = {
      title: values.title,
      hook: values.hook,
      entityId: resolved.entityId,
      ...(resolved.kind === 'model' && {
        modelVersionId: resolved.modelVersionId,
        coverImageId: cover?.id,
        articleId: article.result?.kind === 'article' ? article.result.id : null,
        isLaunch: !!values.isLaunch,
      }),
    };
    setSubmitting(true);
    const ok = await onSubmit(content);
    setSubmitting(false);
    if (ok && !row) {
      form.reset(spotlightFormValues(surface));
      setCoverImageId(null);
    }
  };

  return (
    <Form form={form} onSubmit={handleSubmit}>
      <Stack gap="sm">
        <InputText
          name="url"
          label={LINK_LABEL[surface]}
          placeholder={LINK_PLACEHOLDER[surface]}
          withAsterisk
          onPaste={(e: ClipboardEvent<HTMLInputElement>) =>
            entity.resolveNow(e.clipboardData.getData('text'))
          }
        />
        <LinkPreview
          loading={entity.loading}
          error={entity.error}
          resolved={resolved}
          thumbnail={resolved?.kind === 'song' ? resolved.songCover : cover ?? candidates[0]}
        />
        <InputText name="title" label="Title" withAsterisk maxLength={SPOTLIGHT_TITLE_MAX} />
        <InputText name="hook" label="Hook" maxLength={SPOTLIGHT_HOOK_MAX} />
        {isModels && (
          <>
            {resolved?.kind === 'model' && (
              <CoverPicker
                candidates={candidates}
                selected={coverImageId}
                onSelect={setCoverImageId}
              />
            )}
            <InputText
              name="articleUrl"
              label="Article link"
              placeholder="https://civitai.com/articles/<id>"
              onPaste={(e: ClipboardEvent<HTMLInputElement>) =>
                article.resolveNow(e.clipboardData.getData('text'))
              }
            />
            {articleUrl?.trim() && (
              <ArticleStatus
                loading={article.loading}
                error={article.error}
                result={article.result}
              />
            )}
            <InputCheckbox name="isLaunch" label="New launch" />
          </>
        )}
        <Group gap="xs">
          <Button type="submit" loading={submitting} disabled={!canSave}>
            {submitLabel}
          </Button>
          {onCancel && (
            <Button variant="default" onClick={onCancel} disabled={submitting}>
              Cancel
            </Button>
          )}
        </Group>
      </Stack>
    </Form>
  );
}

function Reasons({ eligible, reasons }: { eligible: boolean; reasons: string[] }) {
  if (eligible)
    return (
      <Text size="sm" c="green">
        Can be featured
      </Text>
    );
  return (
    <List size="sm" c="red" spacing={2}>
      {reasons.map((reason) => (
        <List.Item key={reason}>{reason}</List.Item>
      ))}
    </List>
  );
}

function LinkPreview({
  loading,
  error,
  resolved,
  thumbnail,
}: {
  loading: boolean;
  error: string | null;
  resolved: Exclude<ResolvedSpotlight, { kind: 'article' }> | null;
  thumbnail: SpotlightImage | null | undefined;
}) {
  if (loading) return <Loader size="sm" />;
  if (error)
    return (
      <Text size="sm" c="red">
        {error}
      </Text>
    );
  if (!resolved) return null;
  return (
    <Card withBorder padding="sm" aria-label="Link preview">
      <Group align="flex-start" wrap="nowrap">
        <Thumbnail image={thumbnail} />
        <Stack gap={4} className="min-w-0 flex-1">
          <Group gap="xs">
            <Text fw={600} className="break-words">
              {resolved.name}
            </Text>
            <Badge variant="light" color="gray">
              {resolved.type}
            </Badge>
            <Badge variant="light" color={resolved.status === 'Published' ? 'green' : 'gray'}>
              {resolved.status}
            </Badge>
          </Group>
          <Text size="sm" c="dimmed">
            by {resolved.owner.username ?? `user ${resolved.owner.id}`}
            {resolved.kind === 'model' && resolved.modelVersionId
              ? ` · version ${resolved.modelVersionId}`
              : ''}
          </Text>
          <Reasons eligible={resolved.eligible} reasons={resolved.reasons} />
        </Stack>
      </Group>
    </Card>
  );
}

function ArticleStatus({
  loading,
  error,
  result,
}: {
  loading: boolean;
  error: string | null;
  result: ResolvedSpotlight | null;
}) {
  if (loading) return <Loader size="xs" />;
  if (error)
    return (
      <Text size="sm" c="red">
        {error}
      </Text>
    );
  if (result?.kind !== 'article') return null;
  return (
    <Stack gap={2}>
      <Text size="sm">{result.title}</Text>
      <Reasons eligible={result.eligible} reasons={result.reasons} />
    </Stack>
  );
}

function CoverPicker({
  candidates,
  selected,
  onSelect,
}: {
  candidates: SpotlightImage[];
  selected: number | null | undefined;
  onSelect: (id: number) => void;
}) {
  return (
    <Stack gap={4}>
      <Text size="sm" fw={500}>
        Cover <span className="text-red-6">*</span>
      </Text>
      {candidates.length ? (
        <SimpleGrid cols={{ base: 4, sm: 6 }} spacing="xs">
          {candidates.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              aria-label={`Cover ${candidate.id}`}
              aria-pressed={candidate.id === selected}
              onClick={() => onSelect(candidate.id)}
              className={clsx(
                'aspect-square overflow-hidden rounded-md border-2 border-solid p-0',
                candidate.id === selected ? 'border-blue-6' : 'border-transparent'
              )}
            >
              <Thumbnail image={candidate} fill />
            </button>
          ))}
        </SimpleGrid>
      ) : (
        <Text size="sm" c="dimmed">
          No image on this model can be its cover.
        </Text>
      )}
    </Stack>
  );
}

function Thumbnail({ image, fill }: { image: SpotlightImage | null | undefined; fill?: boolean }) {
  const size = fill ? 'size-full' : 'size-16 shrink-0';
  if (!image)
    return (
      <div
        className={clsx(
          size,
          'flex items-center justify-center rounded-md bg-gray-2 dark:bg-dark-5'
        )}
      >
        <IconPhotoOff size={20} className="text-gray-6" />
      </div>
    );
  return (
    <div className={clsx(size, 'overflow-hidden rounded-md bg-gray-2 dark:bg-dark-5')}>
      <EdgeMedia
        src={image.url}
        type={image.type}
        name={image.id.toString()}
        imageId={image.id}
        width={128}
        anim={false}
        alt=""
        className="size-full object-cover"
        wrapperProps={{ className: 'size-full' }}
      />
    </div>
  );
}
