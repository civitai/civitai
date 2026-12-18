import { Checkbox, Input, Stack, Textarea } from '@mantine/core';
import { FieldCorrectionNote } from './FieldCorrectionNote';
import { ChoiceGroup } from '~/libs/form/components/ChoiceGroup';
import { AccordionLayout } from '~/components/generation_v2/AccordionLayout';
import { Controller, MultiController, useField } from 'form-graph/react';

import { GenerationTextEditor } from '~/components/Generate/Input/GenerationTextEditor';
import { PromptEditorShell } from '~/components/Generate/Input/PromptEditorShell';
import { ImageUploadMultipleInput } from '~/components/generation_v2/inputs/ImageUploadMultipleInput';
import { ResourceAlerts } from '~/components/generation_v2/ResourceAlerts';
import { SeedInput } from '~/components/generation_v2/inputs/SeedInput';
import { SelectInput } from '~/components/generation_v2/inputs/SelectInput';
import { SliderInput } from '~/components/generation_v2/inputs/SliderInput';
import { audioHub } from '~/shared/form-graph/generation/audio/hub.graph';
import { yue2ScorePlanningInfo } from '~/shared/constants/yue2.constants';

import { ControllerLabel, PromptLabel, VersionGroupSelector, ModelCardInput } from './form-helpers';
import { GateRuleWarnings } from './GateRuleWarnings';
import type { GenerationStore } from './store';

/**
 * The AUDIO generation form — one `<Controller graph={audioHub}>` per field.
 * The graph decides which fields apply to the selected ecosystem, so
 * this holds the superset of audio fields. `title` exists in the Ace graph but has no
 * control.
 */

export function AudioGenerationForm({ store }: { store: GenerationStore }) {
  const ecosystem = useField<string>(store, 'ecosystem')?.value;
  return (
    <Stack gap="sm">
      <Controller
        graph={audioHub}
        name="model"
        render={({ value, meta, onChange }) => {
          const defaultModelId = meta?.defaultModelId;
          return (
            <>
              <ModelCardInput
                value={value}
                onChange={onChange}
                buttonLabel="Select Model"
                modalTitle="Select Model"
                options={meta?.options}
                allowRemove={false}
                allowSwap={!meta?.modelLocked}
                onRevertToDefault={
                  defaultModelId
                    ? () => onChange({ id: defaultModelId, model: { type: 'Checkpoint' } })
                    : undefined
                }
              >
                {meta?.versions ? (
                  <VersionGroupSelector
                    versions={meta.versions}
                    modelId={value?.id}
                    onChange={onChange}
                  />
                ) : null}
              </ModelCardInput>
            </>
          );
        }}
      />
      <MultiController
        graph={audioHub}
        names={['model'] as const}
        render={({ values }) => <ResourceAlerts model={values.model} />}
      />
      <GateRuleWarnings />
      <Controller
        graph={audioHub}
        name="generateCover"
        render={({ value, onChange }) => (
          <Checkbox
            label="Generate cover image"
            description="Auto-generate an album cover using AI"
            checked={value}
            onChange={(e) => onChange(e.currentTarget.checked)}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="images"
        render={({ value, meta, onChange, error }) => (
          <ImageUploadMultipleInput
            label="Cover image"
            value={value}
            onChange={onChange}
            max={meta?.max}
            aspectRatios={meta?.aspectRatios as `${number}:${number}`[] | undefined}
            error={error?.message}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="musicMode"
        render={({ value, meta, onChange }) => (
          <div className="flex flex-col gap-1">
            <Input.Label>Mode</Input.Label>
            <ChoiceGroup
              value={value}
              onChange={(v) => onChange(v as typeof value)}
              data={meta?.options?.map((o) => ({ label: o.label, value: o.value })) ?? []}
            />
          </div>
        )}
      />
      <Controller
        graph={audioHub}
        name="instrumental"
        render={({ value, meta, onChange }) => (
          <Checkbox
            label={meta?.label ?? 'Instrumental'}
            description={meta?.description}
            checked={value}
            onChange={(e) => onChange(e.currentTarget.checked)}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="soniloOperation"
        render={({ value, meta, onChange }) => (
          <div className="flex flex-col gap-1">
            <Input.Label>Generate</Input.Label>
            <ChoiceGroup
              value={value}
              onChange={(v) => onChange(v as typeof value)}
              data={meta?.options?.map((o) => ({ label: o.label, value: o.value })) ?? []}
            />
          </div>
        )}
      />
      <Controller
        graph={audioHub}
        name="prompt"
        render={({ value, meta, onChange, error }) => (
          <PromptEditorShell
            label={
              <PromptLabel
                store={store}
                prompt={value}
                label={meta && 'label' in meta ? meta.label : 'Prompt'}
                info={
                  meta && 'info' in meta
                    ? meta.info
                    : 'Describe the song concept in plain English — a chat model drafts the music description and lyrics for you.'
                }
                required={meta?.required}
              />
            }
            error={error?.message}
            triggerWords={meta?.triggerWords}
          >
            <GenerationTextEditor
              value={value}
              onChange={onChange}
              triggerWords={meta?.triggerWords}
              placeholder={
                meta && 'placeholder' in meta
                  ? meta.placeholder
                  : 'Describe the song you want to generate...'
              }
              minRows={2}
              className="!border-0 !bg-transparent"
            />
          </PromptEditorShell>
        )}
      />
      <Controller
        graph={audioHub}
        name="lyrics"
        render={({ value, onChange, error }) => (
          <Textarea
            label="Lyrics"
            description="Structured lyrics with section markers like [Verse], [Chorus], [Bridge]"
            placeholder={
              "[Verse]\nBreaking through the walls tonight\nNothing's gonna stop this fight\n\n[Chorus]\nRock and roll forever\nWe're in this together"
            }
            value={value}
            onChange={(e) => onChange(e.currentTarget.value)}
            error={error?.message}
            autosize
            minRows={4}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="speechText"
        render={({ value, onChange, error }) => (
          <Textarea
            label="Words to speak"
            description="The words the voice says, as you write them."
            placeholder="The garden remembers every season, even the ones we forget."
            value={value}
            onChange={(e) => onChange(e.currentTarget.value)}
            error={error?.message}
            withAsterisk
            autosize
            minRows={3}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="yue2Mode"
        render={({ value, meta, onChange }) => (
          <div className="flex flex-col gap-1">
            <ControllerLabel label="Score planning" info={yue2ScorePlanningInfo} />
            <ChoiceGroup
              value={value}
              onChange={(v) => onChange(v as typeof value)}
              data={[...(meta?.options ?? [])]}
            />
          </div>
        )}
      />
      <Controller
        graph={audioHub}
        name="yue2Abc"
        render={({ value, onChange, error }) => (
          <Textarea
            label="ABC score (optional)"
            description="Supply a score to skip automatic composition. Leave blank to compose from your style and lyrics."
            placeholder={'X:1\nM:4/4\nL:1/4\nQ:1/4=105\nK:C\nC D E G |'}
            value={value}
            onChange={(e) => onChange(e.currentTarget.value)}
            error={error?.message}
            autosize
            minRows={3}
          />
        )}
      />

      <Controller
        graph={audioHub}
        name="bpm"
        render={({ value, meta, onChange }) => (
          <SliderInput
            label="BPM"
            value={value}
            onChange={onChange}
            min={meta?.min ?? 40}
            max={meta?.max ?? 200}
            step={meta?.step ?? 1}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="key"
        render={({ value, meta, onChange }) => (
          <SelectInput
            label={
              <ControllerLabel
                label="Key"
                info="Auto picks a key that fits your description and lyrics."
              />
            }
            value={value}
            onChange={onChange}
            options={[...(meta?.options ?? [])]}
            searchable
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="instrumentalWeight"
        render={({ value, meta, onChange }) => (
          <SliderInput
            label="Instrumental Weight"
            value={value}
            onChange={onChange}
            min={meta?.min ?? 0}
            max={meta?.max ?? 1}
            step={meta?.step ?? 0.1}
            precision={1}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="vocalWeight"
        render={({ value, meta, onChange }) => (
          <SliderInput
            label="Vocal Weight"
            value={value}
            onChange={onChange}
            min={meta?.min ?? 0}
            max={meta?.max ?? 1}
            step={meta?.step ?? 0.1}
            precision={1}
          />
        )}
      />
      <Controller
        graph={audioHub}
        name="duration"
        render={({ value, meta, onChange }) => (
          <SliderInput
            label={
              ecosystem === 'YuE2' || ecosystem === 'MiniMaxMusic3'
                ? 'Maximum duration (seconds)'
                : 'Duration (seconds)'
            }
            description={
              ecosystem === 'MiniMaxMusic3'
                ? 'The model picks the length, up to this limit.'
                : ecosystem === 'SeedAudio'
                ? 'The model aims for this length. You pay for what it makes, never more than this.'
                : undefined
            }
            value={value}
            onChange={onChange}
            min={meta?.min ?? 1}
            max={meta?.max ?? 300}
            step={meta && 'step' in meta ? meta.step : 1}
          />
        )}
      />
      <AccordionLayout label="Advanced" storeKey="form-graph-audio-advanced">
        <Controller
          graph={audioHub}
          name="cfgScale"
          render={({ value, meta, onChange }) => (
            <SliderInput
              label="CFG Scale"
              value={value}
              onChange={onChange}
              min={meta?.min ?? 0.5}
              max={meta?.max ?? 10}
              step={meta?.step ?? 0.5}
            />
          )}
        />
        <Controller
          graph={audioHub}
          name="steps"
          render={({ value, meta, onChange }) => (
            <SliderInput
              label="Steps"
              value={value}
              onChange={onChange}
              min={meta?.min ?? 1}
              max={meta?.max ?? 100}
              step={meta?.step ?? 1}
            />
          )}
        />
        <Controller
          graph={audioHub}
          name="seed"
          render={({ value, meta, onChange, note }) => (
            <div className="flex flex-col gap-1">
              <SeedInput value={value} onChange={onChange} label="Seed" max={meta?.max} />
              <FieldCorrectionNote note={note} />
            </div>
          )}
        />
      </AccordionLayout>
    </Stack>
  );
}
