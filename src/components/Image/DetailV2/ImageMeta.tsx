import { Divider, Text, Badge, UnstyledButton } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { IconCheck, IconCopy } from '@tabler/icons-react';
import clsx from 'clsx';
import React, { useMemo } from 'react';
import { LineClamp } from '~/components/LineClamp/LineClamp';
import { CopyButton } from '~/components/CopyButton/CopyButton';
import { songPromptOf } from '~/components/Music/song-prompt';
import { useMetadataCopy } from '~/hooks/useMetadataCopy';
import { getSurface } from '@civitai/shared/basemodel2';
import { surfaceOfParams } from '~/shared/form-graph/generation/base-model';
import { useImageGenerationData } from '~/components/Image/DetailV2/useImageGenerationData';
import { useClientDisplayKeys } from '~/components/Image/DetailV2/useClientDisplayKeys';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';

/** The picker name of the surface a song's saved base model (an older one's ecosystem key) is under. */
function surfaceNameOf(params: Record<string, unknown>): string | undefined {
  const key = surfaceOfParams(params);
  return key ? getSurface(key)?.name : undefined;
}

export function ImageMeta({ imageId }: { imageId: number }) {
  const { data } = useImageGenerationData(imageId);
  return <GenerationMeta data={data} />;
}

type GenerationData = ReturnType<typeof useImageGenerationData>['data'];

/** An image's generation data (`image.getGenerationData`): prompts, generator and other metadata. */
export function GenerationMeta({ data }: { data: GenerationData }) {
  const { meta, onSite, process } = data ?? {};
  const { copy: copyAll, copied: copiedAll } = useMetadataCopy(meta);
  const clientDisplayKeys = useClientDisplayKeys(data);

  const simpleMeta = useMemo(() => {
    if (!data) return null;

    const meta: Record<string, any> = data.meta ?? {};
    if (!meta) return null;
    const { prompt, negativePrompt, ...restMeta } = meta;

    // On-site generations: only the keys that are real generator inputs, as the
    // generation graph resolves them (`displayKeys`). The server sends them, or
    // `null` when the graph cannot resolve the meta (show all keys); when the
    // response omits them (`undefined`) the client computes them with the same
    // function. Until that module loads, no badges (badges that then vanish would
    // shift the layout, and the server render shows none either, so hydration
    // matches). Off-site/foreign metadata has no graph mapping, so show all of it.
    const allKeys = Object.keys(restMeta);
    let candidateKeys: string[];
    if (!data.onSite) candidateKeys = allKeys;
    else if (data.displayKeys) candidateKeys = data.displayKeys;
    else if (clientDisplayKeys.status === 'loading') candidateKeys = [];
    else if (clientDisplayKeys.status === 'ready')
      candidateKeys = clientDisplayKeys.keys ?? allKeys;
    else candidateKeys = allKeys;

    // The comfy workflow chip is display-only (not a graph input node) — always
    // surface it when present.
    const keySet = new Set(candidateKeys.filter((key) => key !== 'comfy'));
    if (restMeta.comfy) keySet.add('comfy');

    const keys = [...keySet].filter(
      (key) =>
        // prompt/negativePrompt render in their own sections, not as badges
        key !== 'prompt' &&
        key !== 'negativePrompt' &&
        // drop capitalized external-tool fields (A1111-style: Size, Model,
        // Schedule type, Unprompted, etc.)
        !/^[A-Z]/.test(key) &&
        meta[key] != null
    );

    function getSimpleMetaContent(key: string) {
      if (!meta) return null;
      switch (key) {
        case 'comfy':
          const comfy = meta['comfy'];
          const nodeCount: number = comfy?.workflow?.nodes?.length ?? 0;
          const nodeText =
            nodeCount === 1 ? `${nodeCount} Node` : `${nodeCount > 0 ? nodeCount : ''} Nodes`;

          return comfy ? (
            <CopyButton value={() => JSON.stringify(comfy.workflow)}>
              {({ copy, copied, Icon, color }) => (
                <UnstyledButton
                  className={clsx('flex items-center gap-1 rounded-lg', color && 'text-teal-500')}
                  onClick={copy}
                >
                  {!copied ? nodeText.trim() : 'Copied'}
                  <Icon size={14} />
                </UnstyledButton>
              )}
            </CopyButton>
          ) : null;
        default: {
          const content = meta[key];
          // omit boolean values from badges
          if (!content || typeof content === 'object' || typeof content === 'boolean') return null;
          return <span>{content}</span>;
        }
      }
    }

    return keys
      .map((key) => ({ label: key, content: getSimpleMetaContent(key) }))
      .filter(({ content }) => content !== null);
  }, [data, clientDisplayKeys]);

  if (!meta || !simpleMeta) return null;
  if (data?.type === 'audio')
    return <SongMeta meta={meta} model={data.resources[0]} onSite={onSite} />;

  const software = meta.software ?? (onSite ? 'Civitai Generator' : 'External Generator');
  const { prompt, negativePrompt } = meta;
  const hasSimpleMeta = !!simpleMeta.length;

  return (
    <>
      {prompt ? (
        <div className="flex flex-col">
          <div className="flex items-center justify-between">
            <div className="flex flex-wrap items-center gap-1">
              <Text className="text-lg font-semibold">Prompt</Text>
              <Badge size="xs" radius="sm">
                {software}
              </Badge>
              <Badge size="xs" radius="sm">
                {process}
              </Badge>
            </div>
            <div className="flex items-center gap-1">
              <CopyButton value={prompt}>
                {({ copy, copied, Icon, color }) => (
                  <Tooltip label={copied ? 'Copied' : 'Copy prompt'}>
                    <LegacyActionIcon onClick={copy} color={color}>
                      <Icon size={16} />
                    </LegacyActionIcon>
                  </Tooltip>
                )}
              </CopyButton>
              <Tooltip label={copiedAll ? 'Copied' : 'Copy all metadata'}>
                <LegacyActionIcon onClick={copyAll} color={copiedAll ? 'teal' : undefined}>
                  {copiedAll ? <IconCheck size={16} /> : <IconCopy size={16} />}
                </LegacyActionIcon>
              </Tooltip>
            </div>
          </div>
          <LineClamp c="dimmed" className="text-sm">
            {prompt}
          </LineClamp>
        </div>
      ) : (
        <div className="flex gap-1">
          <Badge size="xs" radius="sm">
            {software}
          </Badge>
          <Badge size="xs" radius="sm">
            {process}
          </Badge>
        </div>
      )}
      {negativePrompt && (
        <div className="flex flex-col">
          <div className="flex items-center justify-between">
            <Text className="font-semibold">Negative prompt</Text>
            <CopyButton value={negativePrompt}>
              {({ copy, copied, Icon, color }) => (
                <Tooltip label={copied ? 'Copied' : 'Copy negative prompt'}>
                  <LegacyActionIcon onClick={copy} color={color}>
                    <Icon size={16} />
                  </LegacyActionIcon>
                </Tooltip>
              )}
            </CopyButton>
          </div>
          <LineClamp c="dimmed" className="text-sm">
            {negativePrompt}
          </LineClamp>
        </div>
      )}
      {hasSimpleMeta && (
        <>
          <Divider />
          <div className="flex flex-col">
            <div className="flex items-center justify-between">
              <Text className="font-semibold">Other metadata</Text>
            </div>
            <div className="flex flex-wrap gap-2">
              {simpleMeta.map(({ label, content }) => (
                <Badge key={label} classNames={{ label: 'flex gap-1 items-center leading-snug' }}>
                  <span>{label}:</span>
                  {content}
                </Badge>
              ))}
            </div>
          </div>
        </>
      )}
    </>
  );
}

/**
 * A song's generation data: its style or prompt and the settings that tell it apart. Lyrics show in
 * the player, and the generator's duration is a cap rather than the song's length, so neither is
 * listed; nor are the workflow and ecosystem keys, which the model name already says.
 */
export function SongMeta({
  meta,
  model,
  onSite,
}: {
  meta: Record<string, unknown>;
  model?: { modelName?: string | null; versionName?: string | null };
  onSite?: boolean;
}) {
  const { copy: copyAll, copied: copiedAll } = useMetadataCopy(meta);
  const { label: promptLabel, text: promptText } = songPromptOf(meta);
  const details = [
    {
      label: 'Model',
      // A song made on-site often has no resource row; its base model (an older one's ecosystem
      // key) names the model.
      value:
        [model?.modelName, model?.versionName].filter(Boolean).join(' ') || surfaceNameOf(meta),
    },
    {
      label: 'Seed',
      value:
        typeof meta.seed === 'number' || typeof meta.seed === 'string'
          ? String(meta.seed)
          : undefined,
    },
  ].filter((detail): detail is { label: string; value: string } => !!detail.value);

  return (
    <>
      <div className="flex flex-col">
        <div className="flex items-center justify-between">
          <div className="flex flex-wrap items-center gap-1">
            <Text className="text-lg font-semibold">{promptLabel}</Text>
            <Badge size="xs" radius="sm">
              {typeof meta.software === 'string'
                ? meta.software
                : onSite
                ? 'Civitai Generator'
                : 'External Generator'}
            </Badge>
          </div>
          <div className="flex items-center gap-1">
            {promptText && (
              <CopyButton value={promptText}>
                {({ copy, copied, Icon, color }) => (
                  <Tooltip label={copied ? 'Copied' : `Copy ${promptLabel.toLowerCase()}`}>
                    <LegacyActionIcon onClick={copy} color={color}>
                      <Icon size={16} />
                    </LegacyActionIcon>
                  </Tooltip>
                )}
              </CopyButton>
            )}
            <Tooltip label={copiedAll ? 'Copied' : 'Copy all metadata'}>
              <LegacyActionIcon onClick={copyAll} color={copiedAll ? 'teal' : undefined}>
                {copiedAll ? <IconCheck size={16} /> : <IconCopy size={16} />}
              </LegacyActionIcon>
            </Tooltip>
          </div>
        </div>
        {promptText ? (
          <LineClamp c="dimmed" className="text-sm">
            {promptText}
          </LineClamp>
        ) : (
          <Text c="dimmed" className="text-sm">
            No style prompt
          </Text>
        )}
      </div>
      {!!details.length && (
        <>
          <Divider />
          <dl className="m-0 flex flex-col gap-1 text-sm">
            {details.map(({ label, value }) => (
              <div key={label} className="flex justify-between gap-3">
                <dt className="text-dimmed">{label}</dt>
                <dd className="m-0 text-right">{value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </>
  );
}
