import { ActionIcon, Button, Group, Input, Select, Stack, Text, TextInput } from '@mantine/core';
import { IconPlus, IconTrash } from '@tabler/icons-react';
import { useState } from 'react';
import type { SimpleImageUploadState } from '~/libs/form/components/SimpleImageUpload';
import { SimpleImageUpload } from '~/libs/form/components/SimpleImageUpload';
import type {
  SpotlightCardContent,
  SpotlightCardRow,
  SpotlightSurface,
} from '~/components/Moderation/Spotlight/spotlight-card.api';
import type {
  SpotlightCardBadge,
  SpotlightCardButton,
  SpotlightColor,
} from '~/server/schema/landing-spotlight-card.schema';
import {
  SPOTLIGHT_COLORS,
  SPOTLIGHT_BUTTON_VARIANTS,
  SPOTLIGHT_DEFAULT_COLOR,
  SPOTLIGHT_CARD_LABEL_MAX,
  SPOTLIGHT_CARD_MAX_BADGES,
  SPOTLIGHT_CARD_MAX_BUTTONS,
  SPOTLIGHT_HOOK_MAX,
  SPOTLIGHT_TITLE_MAX,
  createSpotlightCardSchema,
} from '~/server/schema/landing-spotlight-card.schema';
import { IMAGE_MIME_TYPE, VIDEO_MIME_TYPE } from '~/shared/constants/mime-types';
import { maxVideoFileSize } from '~/server/common/constants';
import type { ImageReferenceInput } from '~/server/schema/image.schema';

type Props = {
  surface: SpotlightSurface;
  card?: SpotlightCardRow;
  submitLabel: string;
  /** Resolves true when the write took. */
  onSubmit: (content: SpotlightCardContent) => Promise<boolean>;
  onCancel?: () => void;
};

/** What the server validates, without the surface: the form checks with the write's own rules. */
const contentSchema = createSpotlightCardSchema.omit({ surface: true });

type Cover = Pick<ImageReferenceInput, 'id' | 'url' | 'type' | 'width' | 'height' | 'hash'>;

const COLOR_OPTIONS = SPOTLIGHT_COLORS.map((color) => ({ value: color, label: color }));
const VARIANT_OPTIONS = SPOTLIGHT_BUTTON_VARIANTS.map((variant) => ({
  value: variant,
  label: variant,
}));

/** A song as a moderator gives it: its id, or a link ending in `/images/<id>`. Null when empty, NaN when neither. */
function parseSongId(value: string): number | null {
  const text = value.trim();
  if (!text) return null;
  const match = /^(?:\d+|(?:https?:\/\/[^/]+)?\/images\/(\d+)\/?(?:[?#].*)?)$/.exec(text);
  return match ? Number(match[1] ?? text) : NaN;
}

export function SpotlightCardForm({ surface, card, submitLabel, onSubmit, onCancel }: Props) {
  const [title, setTitle] = useState(card?.title ?? '');
  const [hook, setHook] = useState(card?.hook ?? '');
  const [href, setHref] = useState(card?.href ?? '');
  const [buttons, setButtons] = useState<SpotlightCardButton[]>(card?.buttons ?? []);
  const [badges, setBadges] = useState<SpotlightCardBadge[]>(card?.badges ?? []);
  const [cover, setCover] = useState<Cover | null>(card?.cover ?? null);
  const [color, setColor] = useState<SpotlightColor>(card?.color ?? SPOTLIGHT_DEFAULT_COLOR);
  const [song, setSong] = useState(card?.songId ? String(card.songId) : '');
  const [uploading, setUploading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    const songId = surface === 'Music' ? parseSongId(song) : undefined;
    const badSong = Number.isNaN(songId);
    const parsed = contentSchema.safeParse({
      songId: badSong ? undefined : songId,
      title,
      hook: hook.trim() || null,
      href: href.trim() || null,
      buttons,
      badges,
      color,
      cover: cover ?? undefined,
    });
    if (!parsed.success || badSong) {
      // The first message per field, keyed by its path (`buttons.0.href`).
      const next: Record<string, string> = {};
      for (const issue of parsed.error?.issues ?? []) next[issue.path.join('.')] ??= issue.message;
      if (!cover) next.cover = 'Upload a cover.';
      if (badSong) next.songId = "Enter the song's id or its /images/ link.";
      return setErrors(next);
    }
    setErrors({});
    setSubmitting(true);
    try {
      await onSubmit(parsed.data);
    } finally {
      setSubmitting(false);
    }
  };

  const onUploadState = (state: SimpleImageUploadState) => setUploading(state === 'uploading');

  return (
    <Stack gap="sm">
      <TextInput
        label="Title"
        value={title}
        onChange={(e) => setTitle(e.currentTarget.value)}
        maxLength={SPOTLIGHT_TITLE_MAX}
        error={errors.title}
        withAsterisk
      />
      <TextInput
        label="Hook"
        description="One line under the title."
        value={hook}
        onChange={(e) => setHook(e.currentTarget.value)}
        maxLength={SPOTLIGHT_HOOK_MAX}
        error={errors.hook}
      />
      <SimpleImageUpload
        label="Cover"
        description="An image or a short video, shown at PG once the scanner rates it."
        value={cover ?? undefined}
        onChange={(file) =>
          setCover(
            file
              ? {
                  url: file.url,
                  type: file.type,
                  width: file.width,
                  height: file.height,
                  hash: file.hash,
                }
              : null
          )
        }
        onUploadStateChange={onUploadState}
        maxSize={maxVideoFileSize}
        dropzoneProps={{ accept: [...IMAGE_MIME_TYPE, ...VIDEO_MIME_TYPE] }}
        withNsfwLevel={false}
        error={errors.cover}
        withAsterisk
      />
      {surface === 'Music' && (
        <TextInput
          label="Song"
          description="Puts a play button on the cover: the song's id or its /images/ link. Leave empty for none."
          value={song}
          onChange={(e) => setSong(e.currentTarget.value)}
          error={errors.songId}
        />
      )}
      <TextInput
        label="Card link"
        description="Where the whole card goes: a site path (/models/123) or an https:// link. Leave empty when only the buttons link."
        value={href}
        onChange={(e) => setHref(e.currentTarget.value)}
        error={errors.href}
      />

      <Input.Wrapper
        label="Buttons"
        description="Up to 2. Style and colour default to filled blue for the first, light blue for the second."
      >
        <Stack gap="xs" mt={4}>
          {buttons.map((button, index) => (
            <Stack key={index} gap={4}>
              <Group gap="xs" align="flex-start" wrap="nowrap">
                <TextInput
                  aria-label={`Button ${index + 1} text`}
                  placeholder="Text"
                  value={button.label}
                  maxLength={SPOTLIGHT_CARD_LABEL_MAX}
                  onChange={(e) => {
                    const label = e.currentTarget.value;
                    setButtons((all) => all.map((b, i) => (i === index ? { ...b, label } : b)));
                  }}
                  error={errors[`buttons.${index}.label`]}
                  className="w-40 shrink-0"
                />
                <TextInput
                  aria-label={`Button ${index + 1} link`}
                  placeholder="/path or https://…"
                  value={button.href}
                  onChange={(e) => {
                    const next = e.currentTarget.value;
                    setButtons((all) =>
                      all.map((b, i) => (i === index ? { ...b, href: next } : b))
                    );
                  }}
                  error={errors[`buttons.${index}.href`]}
                  className="min-w-0 flex-1"
                />
                <ActionIcon
                  variant="subtle"
                  color="red"
                  size="lg"
                  aria-label={`Remove button ${index + 1}`}
                  onClick={() => setButtons((all) => all.filter((_, i) => i !== index))}
                >
                  <IconTrash size={16} />
                </ActionIcon>
              </Group>
              <Group gap="xs" wrap="nowrap">
                <Select
                  aria-label={`Button ${index + 1} style`}
                  data={VARIANT_OPTIONS}
                  value={button.variant ?? null}
                  placeholder={`Style: ${index === 0 ? 'filled' : 'light'}`}
                  clearable
                  onChange={(value) =>
                    setButtons((all) =>
                      all.map((b, i) =>
                        i === index
                          ? {
                              ...b,
                              variant: (value ?? undefined) as SpotlightCardButton['variant'],
                            }
                          : b
                      )
                    )
                  }
                  className="w-40 shrink-0"
                />
                <Select
                  aria-label={`Button ${index + 1} colour`}
                  data={COLOR_OPTIONS}
                  value={button.color ?? null}
                  placeholder="Colour: blue"
                  clearable
                  onChange={(value) =>
                    setButtons((all) =>
                      all.map((b, i) =>
                        i === index
                          ? { ...b, color: (value ?? undefined) as SpotlightCardButton['color'] }
                          : b
                      )
                    )
                  }
                  className="w-32 shrink-0"
                />
              </Group>
            </Stack>
          ))}
          {buttons.length < SPOTLIGHT_CARD_MAX_BUTTONS && (
            <Button
              size="xs"
              variant="default"
              leftSection={<IconPlus size={14} />}
              className="self-start"
              onClick={() => setButtons((all) => [...all, { label: '', href: '' }])}
            >
              Add button
            </Button>
          )}
        </Stack>
      </Input.Wrapper>

      <Input.Wrapper label="Badges" description="Up to 3, shown over the cover.">
        <Stack gap="xs" mt={4}>
          {badges.map((badge, index) => (
            <Group key={index} gap="xs" align="flex-start" wrap="nowrap">
              <TextInput
                aria-label={`Badge ${index + 1} text`}
                placeholder="New launch"
                value={badge.label}
                maxLength={SPOTLIGHT_CARD_LABEL_MAX}
                onChange={(e) => {
                  const label = e.currentTarget.value;
                  setBadges((all) => all.map((b, i) => (i === index ? { ...b, label } : b)));
                }}
                error={errors[`badges.${index}.label`]}
                className="min-w-0 flex-1"
              />
              <Select
                aria-label={`Badge ${index + 1} colour`}
                data={COLOR_OPTIONS}
                value={badge.color}
                allowDeselect={false}
                onChange={(value) =>
                  value &&
                  setBadges((all) =>
                    all.map((b, i) =>
                      i === index ? { ...b, color: value as SpotlightCardBadge['color'] } : b
                    )
                  )
                }
                className="w-32 shrink-0"
              />
              <ActionIcon
                variant="subtle"
                color="red"
                size="lg"
                aria-label={`Remove badge ${index + 1}`}
                onClick={() => setBadges((all) => all.filter((_, i) => i !== index))}
              >
                <IconTrash size={16} />
              </ActionIcon>
            </Group>
          ))}
          {badges.length < SPOTLIGHT_CARD_MAX_BADGES && (
            <Button
              size="xs"
              variant="default"
              leftSection={<IconPlus size={14} />}
              className="self-start"
              onClick={() => setBadges((all) => [...all, { label: '', color: 'blue' }])}
            >
              Add badge
            </Button>
          )}
        </Stack>
      </Input.Wrapper>

      <Select
        label="Panel colour"
        description="The hero panel behind this card; it fades to the next card's colour."
        data={COLOR_OPTIONS}
        value={color}
        allowDeselect={false}
        onChange={(value) => value && setColor(value as SpotlightColor)}
        className="w-48"
      />

      {card?.live && (
        <Text size="sm" c="orange">
          Saving takes this card off the hero until it is enabled again.
        </Text>
      )}
      <Group justify="flex-end" gap="xs">
        {onCancel && (
          <Button variant="default" onClick={onCancel} disabled={submitting}>
            Cancel
          </Button>
        )}
        <Button onClick={submit} loading={submitting} disabled={uploading}>
          {submitLabel}
        </Button>
      </Group>
    </Stack>
  );
}
