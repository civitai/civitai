import {
  Badge,
  getPrimaryShade,
  Text,
  useComputedColorScheme,
  useMantineTheme,
} from '@mantine/core';
import { IconArchiveFilled, IconClockDollar, IconLock, IconLockDollar } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ComponentProps, ReactNode } from 'react';
import { useMemo } from 'react';
import cardClasses from '~/components/Cards/Cards.module.css';
import { Tooltip } from '~/components/MantineOverlays';
import { ModelTypeBadge } from '~/components/Model/ModelTypeBadge/ModelTypeBadge';
import {
  SaleDiscountLabel,
  saleDiscountText,
} from '~/components/Model/ModelVersions/ModelVersionSaleBadge';
import { NextLink } from '~/components/NextLink/NextLink';
import { SponsoredBadge } from '~/components/Promotion/SponsoredBadge';
import { NOT_COMMERCIALLY_AVAILABLE_LABEL } from '~/server/common/constants';

type Sale = ComponentProps<typeof SaleDiscountLabel>['sale'];
type TypeBadgeProps = ComponentProps<typeof ModelTypeBadge>;

function ModFlagBadge({ labels }: { labels: string[] }) {
  return (
    <Badge
      className={clsx(cardClasses.infoChip, cardClasses.chip, cardClasses.forMod)}
      variant="light"
      radius="xl"
    >
      {labels.join(' | ')}
    </Badge>
  );
}

const accessChipStyles = { label: { display: 'flex', alignItems: 'center', gap: 4 } } as const;

/**
 * A link, not a labelled `div`: the card header is `pointer-events: none` so its chips fall through
 * to the image link, and making this one hit-testable — which it must be, or the tooltip's trigger
 * is never reached — took that away. An anchor gives the click back.
 *
 * `pointer-events-auto` is load-bearing: the header is `pointer-events: none` and the `.chip` this
 * card uses never turns it back on, so without it the chip takes neither the hover nor the click.
 *
 * The name comes from ARIA because the content is an abstract glyph, and a merged discount has to
 * ride in the name too: `aria-label` overrides the subtree, so the drawn "20% off" reaches no
 * screen reader on its own.
 */
function AccessChip({
  label,
  icon,
  href,
  sale,
}: {
  label: string;
  icon: ReactNode;
  href: string;
  sale?: Sale;
}) {
  const theme = useMantineTheme();
  // `circle` sizes the width from the badge size while `.chip` pins height at 26px, so both axes
  // are set here.
  // Green rather than the `success` teal, which sits close enough to the recency chip's blue at
  // chip size to read as one colour.
  const style = {
    backgroundColor: theme.colors.green[7],
    ...(sale ? { paddingInline: 8 } : { width: 26, height: 26, padding: 0 }),
  };

  return (
    <Tooltip
      label={label}
      position="right"
      withinPortal
      withArrow
      openDelay={0}
      zIndex={10000}
      // No `touch`: the chip is a link, so a tap navigates before the label can be read. Hover and
      // focus are the two that reach anyone.
      events={{ hover: true, focus: true, touch: false }}
    >
      <Badge
        component={NextLink}
        href={href}
        className={clsx(cardClasses.chip, 'pointer-events-auto')}
        variant="filled"
        radius="xl"
        data-status-badge="access"
        aria-label={sale ? `${label}, ${saleDiscountText(sale)}` : label}
        {...(sale ? {} : { circle: true })}
        styles={accessChipStyles}
        style={style}
      >
        {icon}
        {sale && (
          <Text c="white" size="xs" tt="capitalize">
            <SaleDiscountLabel sale={sale} />
          </Text>
        )}
      </Badge>
    </Tooltip>
  );
}

/** The chips along the top of a model card, in one wrapping row so none covers another. */
export function ModelCardChips({
  sponsored,
  modFlagLabels,
  isPrivate,
  type,
  baseModel,
  baseModels,
  sale,
  isNew,
  isUpdated,
  isEarlyAccess,
  isPaidAccess,
  isNonCommercial,
  isArchived,
  href,
}: {
  sponsored?: boolean;
  modFlagLabels: string[];
  isPrivate: boolean;
  type: TypeBadgeProps['type'];
  baseModel: TypeBadgeProps['baseModel'];
  baseModels: TypeBadgeProps['baseModels'];
  sale?: Sale;
  isNew: boolean;
  isUpdated: boolean;
  isEarlyAccess: boolean;
  isPaidAccess: boolean;
  isNonCommercial: boolean;
  isArchived: boolean;
  href: string;
}) {
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');
  const recencyBadgeStyle = useMemo(
    () => ({ backgroundColor: theme.colors.blue[getPrimaryShade(theme, colorScheme)] }),
    [theme, colorScheme]
  );

  return (
    <div className="flex flex-wrap gap-1">
      {sponsored && (
        <SponsoredBadge kind="model" className="pointer-events-auto flex h-[26px] items-center" />
      )}
      {modFlagLabels.length > 0 && <ModFlagBadge labels={modFlagLabels} />}
      {isPrivate && (
        <Badge className={clsx(cardClasses.infoChip, cardClasses.chip)} variant="light" radius="xl">
          <IconLock size={16} />
        </Badge>
      )}
      <ModelTypeBadge
        className={clsx(cardClasses.infoChip, cardClasses.chip)}
        type={type}
        baseModel={baseModel}
        baseModels={baseModels}
      />

      {sale && !isPaidAccess && !isEarlyAccess && (
        <Badge className={cardClasses.chip} variant="filled" radius="xl" color="green">
          <Text c="white" size="xs" tt="capitalize">
            <SaleDiscountLabel sale={sale} />
          </Text>
        </Badge>
      )}

      {(isNew || isUpdated) && (
        <Badge
          className={cardClasses.chip}
          variant="filled"
          radius="xl"
          data-status-badge="recency"
          style={recencyBadgeStyle}
        >
          <Text c="white" size="xs" tt="capitalize">
            {isUpdated ? 'Updated' : 'New'}
          </Text>
        </Badge>
      )}
      {isEarlyAccess ? (
        <AccessChip
          label={isNonCommercial ? NOT_COMMERCIALLY_AVAILABLE_LABEL : 'Early Access'}
          icon={<IconClockDollar size={16} color="white" />}
          href={href}
          sale={sale}
        />
      ) : isPaidAccess ? (
        <AccessChip
          label={isNonCommercial ? NOT_COMMERCIALLY_AVAILABLE_LABEL : 'Paid'}
          icon={<IconLockDollar size={16} color="white" />}
          href={href}
          sale={sale}
        />
      ) : null}
      {isArchived && (
        <Badge className={clsx(cardClasses.infoChip, cardClasses.chip)} variant="light" radius="xl">
          <IconArchiveFilled size={16} />
        </Badge>
      )}
    </div>
  );
}
