import type { MantineSize, TextProps } from '@mantine/core';
import { Group, Loader, Text } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { BuzzDeltaPop } from '~/components/Buzz/BuzzDeltaPop';
import { useQueryBuzz } from '~/components/Buzz/useBuzz';
import { CustomNumberFlow } from '~/components/Metrics/CustomNumberFlow';
import { buzzSpendTypes } from '~/shared/constants/buzz.constants';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import {
  createBuzzDistributionGradient,
  createBuzzDistributionLabel,
  getBuzzDistributionEdgeColors,
  getBuzzTypeDistribution,
} from '~/utils/buzz';
import { abbreviateNumber } from '~/utils/number-helpers';
import classes from './UserBuzz.module.scss';
import clsx from 'clsx';
import { BuzzBoltSvg } from '~/components/User/BuzzBoltSvg';
import { Currency } from '~/shared/utils/prisma/enums';
import { getCurrencyConfig } from '~/shared/constants/currency.constants';
import { useAvailableBuzz } from '~/components/Buzz/useAvailableBuzz';

type Props = TextProps & {
  iconSize?: number;
  /** Space between the bolt and the number, in px. */
  iconGap?: number;
  textSize?: MantineSize;
  withTooltip?: boolean;
  withAbbreviation?: boolean;
  /** Roll the digits when the balance changes. */
  animated?: boolean;
  /** Show the "-N" that rolls out of the counter, under its digits. */
  withDeltaPop?: boolean;
  accountId?: number;
  accountTypes?: BuzzSpendType[];
  theme?: string;
};

export function UserBuzz({
  iconSize = 20,
  iconGap = 4,
  textSize = 'md',
  withTooltip,
  withAbbreviation = true,
  animated = false,
  withDeltaPop = false,
  accountId,
  accountTypes,
  ...textProps
}: Props) {
  const availableTypes = useAvailableBuzz(['blue']);
  accountTypes ??= availableTypes;
  const {
    data: { accounts, total },
    isLoading,
  } = useQueryBuzz(accountTypes);

  const balance = total;
  const baseAccountType = accounts[0]?.type;
  const config = getCurrencyConfig({ currency: Currency.BUZZ, type: baseAccountType });
  const Icon = config.icon;
  const typeDistribution = getBuzzTypeDistribution({
    accounts,
    buzzAmount: balance,
  });
  const gradient = createBuzzDistributionGradient({
    typeDistribution,
    direction: 'bottom',
  });
  // The rolling digits paint the gradient as an image layer, so a lone colour becomes a flat gradient.
  const paint = gradient || config.color;
  const edges = getBuzzDistributionEdgeColors(typeDistribution);
  const label = createBuzzDistributionLabel({
    typeDistribution,
  });
  // A text-clipped background paints every descendant glyph where it sits before transforms, so on
  // an ancestor of the rolling digits it draws each digit stack's "0" row behind the real digit.
  // The animated counter paints its own text instead.
  const clipText = !!gradient && !animated;

  const content = isLoading ? (
    <Group gap={iconGap} wrap="nowrap">
      <Icon size={iconSize} color={config.color} fill={config.color} />
      <Loader color={config.color} type="dots" size="xs" />
    </Group>
  ) : (
    <Text
      component="div"
      c={config.color}
      tt="uppercase"
      style={{
        '--buzz-gradient': paint,
        '--buzz-gradient-image': paint.startsWith('linear-gradient')
          ? paint
          : `linear-gradient(${paint}, ${paint})`,
        '--buzz-gradient-top': edges?.top ?? config.color,
        '--buzz-gradient-bottom': edges?.bottom ?? config.color,
        ...textProps.style,
      }}
      className={clsx(classes.userBuzz, clipText && classes.withGradient, textProps.className)}
      {...textProps}
    >
      <Group gap={iconGap} wrap="nowrap">
        <BuzzBoltSvg
          size={iconSize}
          color={gradient ? undefined : config.color}
          fill={gradient ? undefined : config.color}
          gradient={gradient}
        />
        <Text
          size={textSize}
          fw={600}
          lh={0}
          // Anchor the pop to the digits, not the padded counter, or it overhangs by the padding.
          className={clsx(
            classes.buzzText,
            clipText && classes.withGradient,
            withDeltaPop && 'relative'
          )}
          span
        >
          {balance === null ? (
            <Loader
              size="sm"
              type="dots"
              color={gradient ? undefined : config.color}
              className={clsx(classes.buzzLoader, gradient && classes.withGradient)}
            />
          ) : animated ? (
            <AnimatedBalance
              balance={balance}
              abbreviate={withAbbreviation}
              gradient={!!gradient}
            />
          ) : withAbbreviation ? (
            abbreviateNumber(balance, { floor: true, decimals: 1 })
          ) : (
            balance.toLocaleString()
          )}
          {withDeltaPop && <BuzzDeltaPop accountTypes={accountTypes} />}
        </Text>
      </Group>
    </Text>
  );

  return withTooltip ? <Tooltip label={label}>{content}</Tooltip> : content;
}

function AnimatedBalance({
  balance,
  abbreviate,
  gradient,
}: {
  balance: number;
  abbreviate: boolean;
  gradient: boolean;
}) {
  if (!abbreviate) return <CustomNumberFlow value={balance} gradient={gradient} />;

  // Floored like the non-animated branch; a compact `format` on CustomNumberFlow would round instead.
  const text = abbreviateNumber(balance, { floor: true, decimals: 1 });
  const match = /^(-?\d+(?:\.\d+)?)([kmbt]?)$/.exec(text);
  const textClass = clsx(classes.buzzText, gradient && classes.withGradient);
  if (!match) return <span className={textClass}>{text}</span>;

  return (
    <span className="inline-flex items-center leading-none">
      <CustomNumberFlow value={Number(match[1])} gradient={gradient} />
      {match[2] && <span className={textClass}>{match[2]}</span>}
    </span>
  );
}
