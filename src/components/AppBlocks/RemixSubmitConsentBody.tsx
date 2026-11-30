import { Alert, List, Stack, Text } from '@mantine/core';
import type { RemixSubmitConsentCopy } from '~/components/AppBlocks/remixCreatorGate';

/** What a `SUBMIT_REMIX_APP` publishes under the viewer's name, from the host-validated spec. */
export function RemixSubmitConsentBody({ copy }: { copy: RemixSubmitConsentCopy }) {
  return (
    <Stack gap="xs">
      <Text size="sm">
        <b>{copy.appName}</b> wants to submit this remix app as yours, at <b>{copy.slug}</b>. A
        moderator reviews it before anyone else can run it.
      </Text>
      {copy.replaces && <Alert color="orange">{copy.replaces}</Alert>}
      <Text size="sm" fw={600}>
        {copy.listing.title}{' '}
        <Text span size="xs" c="dimmed">
          (icon {copy.listing.icon})
        </Text>
      </Text>
      {copy.listing.description && <Text size="sm">{copy.listing.description}</Text>}
      {copy.asks.length > 0 && (
        <>
          <Text size="sm" fw={600}>
            It asks
          </Text>
          <List size="sm">
            {copy.asks.map((ask, i) => (
              <List.Item key={i}>
                {ask.prompt}
                {ask.wrap && (
                  <Text size="xs" c="dimmed">
                    An answer goes into the prompt as: {ask.wrap.before}…{ask.wrap.after}
                  </Text>
                )}
                {ask.options.map((option) => (
                  <Text key={option.label + option.fragments.length} size="xs">
                    <b>{option.label}</b>
                    {option.fragments.map((f) => ` · {{${f.key}}} = ${f.text}`).join('')}
                  </Text>
                ))}
              </List.Item>
            ))}
          </List>
        </>
      )}
      <Text size="sm" fw={600}>
        Its prompts
      </Text>
      <List size="sm">
        {copy.stepPrompts.map((prompt, i) => (
          <List.Item key={i} className="whitespace-pre-wrap">
            {prompt}
          </List.Item>
        ))}
      </List>
    </Stack>
  );
}
