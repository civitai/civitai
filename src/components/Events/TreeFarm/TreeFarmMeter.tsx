import clsx from 'clsx';
import styles from './TreeFarm.module.scss';

export function TreeFarmMeter({
  fraction,
  label,
  className,
}: {
  fraction: number;
  label: string;
  className?: string;
}) {
  const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={clsx(styles.meterTrack, 'h-2.5 w-full overflow-hidden rounded-full', className)}
    >
      <div className={clsx(styles.meterFill, 'h-full rounded-full')} style={{ width: `${pct}%` }} />
    </div>
  );
}
