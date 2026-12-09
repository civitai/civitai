import { Group, Text } from '@mantine/core';
import { IconChartLine } from '@tabler/icons-react';
import type { ChartOptions } from 'chart.js';
import {
  Chart as ChartJS,
  LinearScale,
  LineElement,
  PointElement,
  TimeScale,
  Tooltip as ChartTooltip,
} from 'chart.js';
import 'chartjs-adapter-dayjs-4/dist/chartjs-adapter-dayjs-4.esm';
import { useMemo } from 'react';
import { Line } from 'react-chartjs-2';
import { SpotlightBorderCard } from '~/components/SpotlightCard/SpotlightBorderCard';
import { numberWithCommas } from '~/utils/number-helpers';
import { useTreeFarmTreesPerHour } from './tree-farm.data';

ChartJS.register(TimeScale, LinearScale, PointElement, LineElement, ChartTooltip);

// Mantine yellow-5: the canvas cannot read a CSS variable.
const GOLD = '#fcc419';

const options: ChartOptions<'line'> = {
  responsive: true,
  maintainAspectRatio: false,
  interaction: { mode: 'index', intersect: false },
  elements: { point: { radius: 0 } },
  scales: {
    x: {
      type: 'time',
      time: { unit: 'hour', tooltipFormat: 'MMM D, h A' },
      grid: { display: false },
      ticks: { maxTicksLimit: 8 },
    },
    y: { beginAtZero: true, ticks: { precision: 0 }, grid: { color: 'rgba(128,128,128,0.15)' } },
  },
  plugins: { legend: { display: false } },
};

/** Trees shipped in each hour of the event, under the trees on the line. */
export function TreeFarmTreesPerHour() {
  const series = useTreeFarmTreesPerHour();
  const data = useMemo(
    () => ({
      datasets: [
        {
          label: 'Trees shipped',
          data: (series ?? []).map(({ hour, shipped }) => ({ x: `${hour}:00:00Z`, y: shipped })),
          borderColor: GOLD,
          backgroundColor: GOLD,
          borderWidth: 2,
          tension: 0.3,
        },
      ],
    }),
    [series]
  );
  if (!series?.length) return null;
  const last = series[series.length - 1];
  // After the end the series stops, so its last hour is no longer this one.
  const thisHour = last.hour === new Date().toISOString().slice(0, 13) ? last.shipped : null;

  return (
    <SpotlightBorderCard color="var(--mantine-color-yellow-5)" size={320}>
      <div className="flex flex-col gap-2 p-4">
        <Group justify="space-between">
          <Group gap={6}>
            <IconChartLine size={18} />
            <Text fw={700}>Trees shipped per hour</Text>
          </Group>
          {thisHour != null && (
            <Text size="sm" fw={700} c="yellow">
              {numberWithCommas(thisHour)} this hour
            </Text>
          )}
        </Group>
        <div className="relative h-[200px] @md:h-[260px]">
          <Line options={options} data={data} />
        </div>
      </div>
    </SpotlightBorderCard>
  );
}
