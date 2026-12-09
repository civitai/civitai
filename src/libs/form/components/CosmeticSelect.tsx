import type { InputWrapperProps, SimpleGridProps } from '@mantine/core';
import {
  Center,
  Indicator,
  Input,
  Paper,
  SimpleGrid,
  Stack,
  Text,
  UnstyledButton,
} from '@mantine/core';
import { IconBan, IconBuildingStore } from '@tabler/icons-react';
import { useState } from 'react';
import type { SimpleCosmetic, WithClaimKey } from '~/server/selectors/cosmetic.selector';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import { CosmeticSample } from '~/components/Shop/CosmeticSample';
import classes from './CosmeticSelect.module.scss';
import clsx from 'clsx';

export function CosmeticSelect<TData extends CosmeticItem>({
  data,
  value = null,
  onChange,
  gridProps,
  nothingFound,
  shopUrl,
  onShopClick,
  onItemHover,
  withNone,
  getBlockedReason,
  ...props
}: Props<TData>) {
  // The item last refused; its message is re-derived so it goes once the conflict is fixed elsewhere.
  const [refused, setRefused] = useState<TData>();
  const notice =
    refused && !(value?.id === refused.id && value.claimKey === refused.claimKey)
      ? getBlockedReason?.(refused)
      : undefined;
  const handleClick = (value: TData | null) => {
    setRefused(undefined);
    onChange?.(value);
  };

  const hasItems = data.length > 0;
  // The "In use" label straddles the top edge of its tile; clear it so it can't cover the description.
  const hasInUseLabel = data.some((item) => item.inUse);

  return (
    <Input.Wrapper {...props}>
      <SimpleGrid
        spacing="xs"
        pt={hasInUseLabel ? 'xs' : undefined}
        cols={{
          base: 2,
          xs: 3,
          sm: 4,
          md: 5,
        }}
        {...gridProps}
        onMouseLeave={onItemHover ? () => onItemHover(null) : undefined}
      >
        {withNone && (
          <UnstyledButton
            p="sm"
            className={clsx(classes.decoration, !value && classes.selected)}
            aria-pressed={!value}
            onClick={() => handleClick(null)}
          >
            <Stack gap={4} align="center" justify="center">
              <IconBan size={24} />
              <Text size="sm" fw={500}>
                None
              </Text>
            </Stack>
          </UnstyledButton>
        )}
        {shopUrl && (
          <Link href={shopUrl}>
            <UnstyledButton p="sm" className={classes.decoration} onClick={onShopClick}>
              <Stack gap={4} align="center" justify="center">
                <IconBuildingStore size={24} />
                <Text size="sm" fw={500}>
                  Shop
                </Text>
              </Stack>
            </UnstyledButton>
          </Link>
        )}
        {hasItems ? (
          data.map((item) => {
            const isSelected = value && value.id === item.id && value.claimKey === item.claimKey;
            const blockedReason = isSelected ? undefined : getBlockedReason?.(item);

            return (
              <Indicator
                key={`${item.id}:${item.claimKey}`}
                label="In use"
                position="top-center"
                disabled={!item.inUse}
                color="gray.1"
                styles={{
                  indicator: { color: '#222', height: 'auto !important', fontWeight: 500 },
                }}
                inline
              >
                <UnstyledButton
                  className={clsx(
                    classes.decoration,
                    isSelected && classes.selected,
                    blockedReason && classes.blocked
                  )}
                  p="sm"
                  title={blockedReason}
                  aria-disabled={blockedReason ? true : undefined}
                  onClick={() =>
                    blockedReason ? setRefused(item) : handleClick(!isSelected ? item : null)
                  }
                  onMouseEnter={onItemHover ? () => onItemHover(item) : undefined}
                  onFocus={onItemHover ? () => onItemHover(item) : undefined}
                  onBlur={onItemHover ? () => onItemHover(null) : undefined}
                >
                  <CosmeticSample cosmetic={item} />
                </UnstyledButton>
              </Indicator>
            );
          })
        ) : (
          <Paper
            className={clsx(classes.noContent, {
              [classes.noContentNoUrl]: !shopUrl,
            })}
            p="sm"
            radius="md"
          >
            <Stack h="100%" justify="center">
              <Center>{nothingFound ? nothingFound : <Text size="xs">No decorations</Text>}</Center>
            </Stack>
          </Paper>
        )}
      </SimpleGrid>
      {notice && (
        <Text size="xs" c="orange" role="status" mt="xs">
          {notice}
        </Text>
      )}
    </Input.Wrapper>
  );
}

type CosmeticItem = WithClaimKey<
  Pick<
    SimpleCosmetic,
    'id' | 'type' | 'name' | 'equippedToId' | 'equippedToType' | 'inUse' | 'obtainedAt'
  >
> & { data: MixedObject };
type Props<TData extends CosmeticItem> = Omit<InputWrapperProps, 'onChange' | 'children'> & {
  data: TData[];
  shopUrl?: string;
  onChange?: (value: TData | null) => void;
  value?: TData | null;
  nothingFound?: React.ReactNode;
  gridProps?: SimpleGridProps;
  onShopClick?: () => void;
  /** The item under the pointer or keyboard focus, null when it leaves. */
  onItemHover?: (item: TData | null) => void;
  /** Shows a "None" tile first, selected when nothing is chosen. */
  withNone?: boolean;
  /** Why an item can't be picked; it is greyed out and clicking it shows the reason. */
  getBlockedReason?: (item: TData) => string | undefined;
};
