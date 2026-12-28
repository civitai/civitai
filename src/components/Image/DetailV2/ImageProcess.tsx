import type { MantineColor } from '@mantine/core';
import { Card, Text, Badge, UnstyledButton } from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { IconChartBubble, IconMessage } from '@tabler/icons-react';
import { LineClamp } from '~/components/LineClamp/LineClamp';
import { slugit } from '~/utils/string-helpers';
import { useImageProcessData } from '~/components/Image/DetailV2/useImageProcessData';
import { NextLink as Link } from '~/components/NextLink/NextLink';

const toolPriorityColor: Record<number, MantineColor> = {
  1: 'teal.3',
  2: 'yellow.4',
  3: 'gray.4',
  4: 'orange.5',
};

type ProcessData = NonNullable<ReturnType<typeof useImageProcessData>['data']>;

/** Whether an image has a process to show: the rule the Process card and tab both use. */
export function hasImageProcess(data: ProcessData | undefined): data is ProcessData {
  return !!data && (data.tools.length > 0 || data.techniques.length > 0);
}

export function ImageProcess({ imageId }: { imageId: number }) {
  const { data } = useImageProcessData(imageId);
  if (!hasImageProcess(data)) return null;

  return (
    <Card className="flex flex-col gap-3 rounded-xl">
      <Text className="flex items-center gap-2 text-xl font-semibold">
        <IconChartBubble />
        <span>Process</span>
      </Text>
      <ImageProcessBody data={data} />
    </Card>
  );
}

/** Tools and techniques, without a card (the "How it was made" Process tab). */
export function ImageProcessBody({ data: { tools, techniques } }: { data: ProcessData }) {
  return (
    <>
      {!!tools.length && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <Text className="font-semibold">Tools</Text>
          </div>
          <div className="flex flex-wrap gap-2">
            {tools.map(({ id, name, notes, priority }) => {
              const color = priority ? toolPriorityColor[priority] : undefined;

              return (
                <Badge
                  key={id}
                  size="lg"
                  className={`rounded-full border border-blue-8/30 ${notes ? 'pr-2' : ''}`}
                  color={color}
                  classNames={{ root: 'flex gap-1 h-full' }}
                >
                  <Link
                    href={`/tools/${slugit(name)}?tools=${id}`}
                    as={`/tools/${slugit(name)}`}
                    data-activity={`tool-click:${id}`}
                  >
                    {name}
                  </Link>
                  {notes && (
                    <>
                      <div className="h-full border-l border-blue-8/30 "></div>
                      <Popover width={300} withinPortal>
                        <Popover.Target>
                          <UnstyledButton>
                            <IconMessage size={18} className="text-blue-6 dark:text-blue-2" />
                          </UnstyledButton>
                        </Popover.Target>
                        <Popover.Dropdown>
                          <Text size="sm">{notes}</Text>
                        </Popover.Dropdown>
                      </Popover>
                    </>
                  )}
                </Badge>
              );
            })}
          </div>
        </div>
      )}
      {!!techniques.length && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <Text className="font-semibold">Techniques</Text>
          </div>
          <ul className="flex list-none flex-col gap-2">
            {techniques.map(({ id, name, notes }) => (
              <li key={id}>
                <Text>{name}</Text>
                {notes && (
                  <LineClamp lineClamp={1} c="dimmed">
                    {notes}
                  </LineClamp>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
