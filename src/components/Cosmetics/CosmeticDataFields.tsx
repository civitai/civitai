import {
  ColorInput,
  Group,
  Input,
  LoadingOverlay,
  NumberInput,
  Paper,
  Select,
  Slider,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from '@mantine/core';
import { Dropzone } from '@mantine/dropzone';
import { IconPhoto, IconTrash, IconUpload, IconX } from '@tabler/icons-react';
import { useState } from 'react';
import { CosmeticOffsetInputs } from '~/components/Cosmetics/CosmeticOffsetInputs';
import { validateCosmeticImage } from '~/components/CreatorShop/creator-shop.validation';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useCFImageUpload } from '~/hooks/useCFImageUpload';
import { constants } from '~/server/common/constants';
import { isCssFrameGradient } from '~/server/schema/cosmetic.schema';
import type { CosmeticOffsets } from '~/server/schema/creator-shop.schema';
import { MODERATOR_OFFSET_LIMIT } from '~/server/schema/creator-shop.schema';
import { IMAGE_MIME_TYPE } from '~/shared/constants/mime-types';
import { CosmeticType, MediaType } from '~/shared/utils/prisma/enums';
import { formatBytes } from '~/utils/number-helpers';
import { showErrorNotification } from '~/utils/notifications';

export type CosmeticData = Record<string, unknown>;

const ZERO_OFFSETS: CosmeticOffsets = { top: 0, right: 0, bottom: 0, left: 0 };
export const DEFAULT_GLOW = { color: '#22b8cf', intensity: 0.6, animated: false };

const animatedDescription = (type: CosmeticType) =>
  type === CosmeticType.Sticker
    ? 'Toggle on for animated WebP sources. Animated PNG is accepted but its frame count and rate are not checked.'
    : 'Toggle on for animated GIF/APNG sources';

/**
 * The per-type controls for a cosmetic's `data`, one per key in `keys`. Shared by the shop's inline
 * creator and the moderator cosmetic editor, so both build the same shapes.
 */
export function CosmeticDataFields({
  type,
  keys,
  value,
  onChange,
  removableImage,
}: {
  type: CosmeticType;
  keys: string[];
  value: CosmeticData;
  onChange: (next: CosmeticData) => void;
  /** The inline creator can clear its image; the editor can only replace one. */
  removableImage?: boolean;
}) {
  const set = (key: string, next: unknown) => onChange({ ...value, [key]: next });
  const glow = { ...DEFAULT_GLOW, ...(value.glow as Partial<typeof DEFAULT_GLOW> | undefined) };
  const gradient = (value.gradient ?? {}) as { from?: string; to?: string; deg?: number };
  const texture = value.texture as
    | { url: string; size: { width: number; height: number } }
    | undefined;

  return (
    <Stack gap="sm">
      {keys.includes('url') && (
        <CosmeticImageField
          type={type}
          url={typeof value.url === 'string' ? value.url : null}
          onChange={(url) => set('url', url ?? undefined)}
          removable={removableImage}
        />
      )}
      {keys.includes('variant') && (
        <Select
          label="Style"
          data={[
            { value: 'text', label: 'Text colour' },
            { value: 'gradient', label: 'Gradient' },
          ]}
          value={typeof value.variant === 'string' ? value.variant : null}
          onChange={(variant) => variant && set('variant', variant)}
          allowDeselect={false}
        />
      )}
      {keys.includes('gradient') && (
        <Group grow align="flex-end">
          <ColorInput
            label="Gradient from"
            format="hex"
            value={gradient.from ?? ''}
            onChange={(from) => set('gradient', { ...gradient, from })}
          />
          <ColorInput
            label="Gradient to"
            format="hex"
            value={gradient.to ?? ''}
            onChange={(to) => set('gradient', { ...gradient, to })}
          />
          <NumberInput
            label="Angle"
            suffix="°"
            min={0}
            max={360}
            allowDecimal={false}
            value={gradient.deg ?? ''}
            onChange={(deg) =>
              set('gradient', { ...gradient, deg: typeof deg === 'number' ? deg : undefined })
            }
          />
        </Group>
      )}
      {keys.includes('cssFrame') && (
        <Textarea
          label="Gradient"
          description="CSS gradients only, such as linear-gradient(45deg, #ffc146 5%, #eb4338 95%)"
          autosize
          minRows={2}
          value={typeof value.cssFrame === 'string' ? value.cssFrame : ''}
          error={
            typeof value.cssFrame === 'string' &&
            !isCssFrameGradient(value.cssFrame) &&
            'Only gradients of colours, angles, positions and sizes'
          }
          onChange={(e) => set('cssFrame', e.currentTarget.value || undefined)}
          onBlur={(e) =>
            set('cssFrame', e.currentTarget.value.trim().replace(/;$/, '').trim() || undefined)
          }
        />
      )}
      {keys.includes('texture') && (
        <Group grow align="flex-start">
          <TextInput
            label="Texture"
            placeholder="url('https://image.civitai.com/.../texture.png')"
            value={texture?.url ?? ''}
            onChange={(e) =>
              set(
                'texture',
                e.currentTarget.value
                  ? { url: e.currentTarget.value, size: texture?.size ?? { width: 16, height: 16 } }
                  : undefined
              )
            }
          />
          {texture && (
            <Group grow>
              {(['width', 'height'] as const).map((side) => (
                <NumberInput
                  key={side}
                  label={side === 'width' ? 'Tile width' : 'Tile height'}
                  suffix="px"
                  min={1}
                  max={64}
                  allowDecimal={false}
                  value={texture.size[side]}
                  onChange={(px) =>
                    set('texture', {
                      ...texture,
                      size: { ...texture.size, [side]: typeof px === 'number' ? px : 1 },
                    })
                  }
                />
              ))}
            </Group>
          )}
        </Group>
      )}
      {(keys.includes('color') || keys.includes('brightness')) && (
        <Group grow>
          {keys.includes('color') && (
            <Select
              label="Lights colour"
              data={['red', 'green', 'blue', 'yellow']}
              value={typeof value.color === 'string' ? value.color : null}
              onChange={(color) => set('color', color ?? undefined)}
              clearable
            />
          )}
          {keys.includes('brightness') && (
            <Select
              label="Lights brightness"
              data={['0.25', '0.5', '0.75', '1']}
              value={typeof value.brightness === 'number' ? String(value.brightness) : null}
              onChange={(brightness) =>
                set('brightness', brightness ? Number(brightness) : undefined)
              }
              clearable
            />
          )}
        </Group>
      )}
      {keys.includes('glow') && type === CosmeticType.ContentDecoration && (
        <Switch
          label="Glow"
          checked={value.glow === true}
          onChange={(e) => set('glow', e.currentTarget.checked)}
        />
      )}
      {keys.includes('glow') && type !== CosmeticType.ContentDecoration && (
        <Stack gap="sm">
          <ColorInput
            label="Glow colour"
            format="hex"
            value={glow.color}
            onChange={(color) => set('glow', { ...glow, color })}
            withAsterisk
          />
          <Input.Wrapper label="Intensity">
            <Slider
              min={0}
              max={1}
              step={0.05}
              value={glow.intensity}
              onChange={(intensity) => set('glow', { ...glow, intensity })}
            />
          </Input.Wrapper>
          <Switch
            label="Animated"
            description="Pulses the glow"
            checked={glow.animated}
            onChange={(e) => set('glow', { ...glow, animated: e.currentTarget.checked })}
          />
        </Stack>
      )}
      {keys.includes('offsets') && (
        <Input.Wrapper
          label="Fit adjustment"
          description={`Pixel offset per edge (−${MODERATOR_OFFSET_LIMIT} to ${MODERATOR_OFFSET_LIMIT}); negative extends the frame outside the avatar.`}
        >
          <CosmeticOffsetInputs
            value={(value.offsets as CosmeticOffsets | undefined) ?? ZERO_OFFSETS}
            onChange={(side, px) =>
              set('offsets', {
                ...((value.offsets as CosmeticOffsets) ?? ZERO_OFFSETS),
                [side]: px,
              })
            }
            limit={MODERATOR_OFFSET_LIMIT}
          />
        </Input.Wrapper>
      )}
      {keys.includes('animated') && (
        <Switch
          label="Animated"
          description={animatedDescription(type)}
          checked={value.animated === true}
          onChange={(e) => set('animated', e.currentTarget.checked)}
        />
      )}
    </Stack>
  );
}

function CosmeticImageField({
  type,
  url,
  onChange,
  removable,
}: {
  type: CosmeticType;
  url: string | null;
  onChange: (url: string | null) => void;
  removable?: boolean;
}) {
  const { uploadToCF, files, resetFiles } = useCFImageUpload();
  // A fresh upload shows from its local object url; a stored one from its key.
  const [preview, setPreview] = useState<{ url: string; src: string } | null>(null);
  const uploading = files[0] && files[0].progress < 100;

  const handleDrop = async ([file]: File[]) => {
    if (!file) return;
    const maxSize = constants.mediaUpload.maxImageFileSize;
    if (file.size > maxSize) {
      showErrorNotification({
        title: 'File too large',
        error: new Error(`File should not exceed ${formatBytes(maxSize)}`),
      });
      return;
    }
    // Client-side only: this catches the mistake, the server checks the artwork.
    if (type === CosmeticType.Sticker) {
      const { checks, allRequiredPassed } = await validateCosmeticImage(file, type, maxSize);
      if (!allRequiredPassed) {
        showErrorNotification({
          title: 'Artwork does not meet sticker requirements',
          error: new Error(
            checks
              .filter((c) => !c.passed)
              .map((c) => `${c.label}${c.detail ? ` (got ${c.detail})` : ''}`)
              .join('; ')
          ),
        });
        return;
      }
    }
    const result = await uploadToCF(file);
    setPreview({ url: result.id, src: result.objectUrl ?? result.id });
    onChange(result.id);
  };

  const src = url && preview?.url === url ? preview.src : url;

  return (
    <div>
      <Text fw={500} size="sm" mb={4}>
        Image <span style={{ color: 'var(--mantine-color-red-6)' }}>*</span>
      </Text>
      {uploading ? (
        <Paper style={{ position: 'relative', width: '100%', height: 150 }} withBorder>
          <LoadingOverlay visible />
        </Paper>
      ) : (
        <Group align="flex-start">
          {src && (
            <div style={{ position: 'relative', display: 'inline-block' }}>
              {removable && (
                <LegacyActionIcon
                  size="sm"
                  variant="filled"
                  color="red"
                  onClick={() => {
                    resetFiles();
                    setPreview(null);
                    onChange(null);
                  }}
                  className="absolute right-1 top-1 z-[1]"
                  aria-label="Remove image"
                >
                  <IconTrash size={14} />
                </LegacyActionIcon>
              )}
              <Paper withBorder p="sm" radius="md">
                <EdgeMedia
                  src={src}
                  type={MediaType.image}
                  width={120}
                  style={{ width: 120, height: 120, objectFit: 'contain' }}
                  anim
                />
              </Paper>
            </div>
          )}
          {(!src || !removable) && (
            <Dropzone
              accept={IMAGE_MIME_TYPE}
              onDrop={handleDrop}
              maxFiles={1}
              style={{ maxWidth: 400 }}
            >
              <Dropzone.Accept>
                <Group justify="center" gap="xs">
                  <IconUpload size={32} stroke={1.5} className="text-blue-6 dark:text-blue-4" />
                  <Text c="dimmed">Drop image here</Text>
                </Group>
              </Dropzone.Accept>
              <Dropzone.Reject>
                <Group justify="center" gap="xs">
                  <IconX size={32} stroke={1.5} className="text-red-6 dark:text-red-4" />
                  <Text>File not accepted</Text>
                </Group>
              </Dropzone.Reject>
              <Dropzone.Idle>
                <Group justify="center" gap="xs" p="sm">
                  <IconPhoto size={32} stroke={1.5} />
                  <Text c="dimmed">
                    {src
                      ? 'Drop a replacement or click to browse'
                      : 'Drop image here or click to browse'}
                  </Text>
                </Group>
              </Dropzone.Idle>
            </Dropzone>
          )}
        </Group>
      )}
    </div>
  );
}
