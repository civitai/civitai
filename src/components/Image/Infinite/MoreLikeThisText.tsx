import { CloseButton, Text, TextInput } from '@mantine/core';
import { useRouter } from 'next/router';
import { useState } from 'react';
import { SEMANTIC_STEER_MAX_LENGTH } from '~/server/schema/semantic-image-search.schema';
import { removeEmpty } from '~/utils/object-helpers';

export type SteerTexts = { steer?: string; steerNot?: string };

/**
 * "More like this" steered by typed text: `?steer=` / `?steerNot=`. A new search is a history
 * entry, so Back undoes it.
 */
export function MoreLikeThisText(texts: SteerTexts) {
  const router = useRouter();
  const setTexts = (next: SteerTexts) =>
    void router.push(
      { pathname: router.pathname, query: removeEmpty({ ...router.query, ...next }) },
      undefined,
      { shallow: true }
    );
  // Keyed on the URL's texts, so Back shows what is searched.
  return <SteerTextRow key={`${texts.steer}\n${texts.steerNot}`} {...texts} onSteer={setTexts} />;
}

/** The More of / Less of inputs. A search runs on Enter only, never per keystroke. */
export function SteerTextRow({
  steer,
  steerNot,
  onSteer,
}: SteerTexts & { onSteer: (texts: SteerTexts) => void }) {
  const [more, setMore] = useState(steer ?? '');
  const [less, setLess] = useState(steerNot ?? '');
  const submit = (next = { more, less }) =>
    onSteer({ steer: next.more.trim() || undefined, steerNot: next.less.trim() || undefined });

  const input = (label: string, value: string, set: (value: string) => void, clear: () => void) => (
    <TextInput
      size="xs"
      className="w-48"
      label={label}
      placeholder={label === 'More of' ? 'e.g. monochrome' : 'e.g. people'}
      value={value}
      maxLength={SEMANTIC_STEER_MAX_LENGTH}
      onChange={(e) => set(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') submit();
      }}
      rightSection={
        value ? <CloseButton size="xs" aria-label={`Clear ${label}`} onClick={clear} /> : null
      }
    />
  );

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-end gap-2">
        {input('More of', more, setMore, () => {
          setMore('');
          submit({ more: '', less });
        })}
        {input('Less of', less, setLess, () => {
          setLess('');
          submit({ more, less: '' });
        })}
      </div>
      <Text size="xs" c="dimmed">
        Press Enter to steer the matches toward or away from what you type.
      </Text>
    </div>
  );
}
