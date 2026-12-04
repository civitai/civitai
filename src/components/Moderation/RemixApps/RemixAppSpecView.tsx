import { Badge, Code, Group, Stack, Text } from '@mantine/core';
import type { RemixDeclarativeSpec } from '~/shared/remix-apps/row.schema';

/**
 * A generated app's spec as the mod reads it: every ask, option and step the module was built from.
 * The engine and icon are the row's, shown beside it, never the spec's: submit sets both.
 */
export function RemixAppSpecView({ spec }: { spec: RemixDeclarativeSpec }) {
  return (
    <Stack gap="xs">
      <Text size="sm" fw={600}>
        Asks
      </Text>
      {spec.asks.length === 0 && (
        <Text size="sm" c="dimmed">
          None: it runs on the source image alone.
        </Text>
      )}
      {spec.asks.map((ask) => (
        <Stack
          key={ask.id}
          gap={2}
          className="rounded border border-solid border-gray-3 p-2 dark:border-dark-4"
        >
          <Group gap="xs">
            <Badge size="xs" variant="light">
              {ask.kind}
            </Badge>
            <Code>{ask.kind === 'text' ? `{{${ask.id}}}` : ask.id}</Code>
            <Text size="sm">{ask.prompt}</Text>
            {ask.kind === 'text' && (
              <Text size="xs" c="dimmed">
                up to {ask.maxLength} characters
              </Text>
            )}
            {'optional' in ask && ask.optional && (
              <Text size="xs" c="dimmed">
                optional
              </Text>
            )}
          </Group>
          {ask.kind === 'text' && ask.wrap && (
            <Text size="xs" c="dimmed">
              Put into the prompt as: {ask.wrap.before}
              <i>answer</i>
              {ask.wrap.after}
            </Text>
          )}
          {ask.kind === 'choice' &&
            ask.options.map((option) => (
              <Text key={option.value} size="xs">
                <b>{option.label}</b>
                {Object.entries(option.fragments).map(([key, fragment]) => (
                  <span key={key}>
                    {' '}
                    · {`{{${key}}}`} = {fragment}
                  </span>
                ))}
              </Text>
            ))}
        </Stack>
      ))}
      <Text size="sm" fw={600}>
        Steps
      </Text>
      {spec.steps.map((step, i) => (
        <Stack
          key={i}
          gap={2}
          className="rounded border border-solid border-gray-3 p-2 dark:border-dark-4"
        >
          {step.kind === 'image' ? (
            <>
              <Text size="xs" c="dimmed">
                {i + 1}. image on the {step.input} image · {step.quantity} × {step.aspectRatio}
              </Text>
              <Text size="sm" className="whitespace-pre-wrap">
                {step.prompt}
              </Text>
              {step.references && (
                <Text size="xs" c="dimmed">
                  Also sent to the engine: the images from {step.references.join(', ')}
                </Text>
              )}
            </>
          ) : (
            <Text size="xs" c="dimmed">
              {i + 1}. upscale ×{step.scale}
            </Text>
          )}
        </Stack>
      ))}
    </Stack>
  );
}
