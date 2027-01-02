import { describe, expect, it } from 'vitest';
import { MODEL_VIEW_SOURCES } from '@civitai/shared';
import {
  SOURCE_STYLES,
  bucketSources,
  withUnrecorded,
  type SourcePoint,
} from '$lib/analytics/model-view-sources';

// 2026-12-01 is a Tuesday.
const range = { from: '2026-12-01', to: '2026-12-31' };

describe('withUnrecorded', () => {
  it('makes every day add up to its page views, and never subtracts', () => {
    const recorded: SourcePoint[] = [
      { date: '2026-12-02', source: 'search', views: 3 },
      { date: '2026-12-02', source: 'home', views: 2 },
      { date: '2026-12-03', source: 'home', views: 5 },
    ];
    const out = withUnrecorded(recorded, [
      { date: '2026-12-01', views: 4 },
      { date: '2026-12-02', views: 9 },
      { date: '2026-12-03', views: 4 },
    ]);
    expect(out.slice(3)).toEqual([
      { date: '2026-12-01', source: 'unrecorded', views: 4 },
      { date: '2026-12-02', source: 'unrecorded', views: 4 },
    ]);
  });
});

describe('bucketSources', () => {
  const points: SourcePoint[] = [
    { date: '2026-12-01', source: 'search', views: 1 },
    { date: '2026-12-06', source: 'search', views: 2 },
    { date: '2026-12-07', source: 'search', views: 4 },
  ];

  it('starts weeks on Monday and labels the cut first week by the first of the month', () => {
    const weekly = bucketSources(points, { range, through: '2026-12-15', interval: 'week' });
    expect(weekly.buckets).toEqual([
      '2026-12-01',
      '2026-12-07',
      '2026-12-14',
      '2026-12-21',
      '2026-12-28',
    ]);
    expect(weekly.valuesFor('search')).toEqual([3, 4, 0, null, null]);
  });

  it('leaves a source blank before anything was recorded', () => {
    const daily = bucketSources(
      [
        { date: '2026-12-01', source: 'unrecorded', views: 9 },
        { date: '2026-12-03', source: 'home', views: 2 },
      ],
      { range, through: '2026-12-04', interval: 'day' }
    );
    expect(daily.valuesFor('search').slice(0, 5)).toEqual([null, null, 0, 0, null]);
    expect(daily.valuesFor('unrecorded').slice(0, 5)).toEqual([9, 0, 0, 0, null]);
  });

  it('gives a quiet day zero and a day still to come nothing', () => {
    const daily = bucketSources(points, { range, through: '2026-12-08', interval: 'day' });
    expect(daily.buckets).toHaveLength(31);
    expect(daily.valuesFor('search').slice(0, 9)).toEqual([1, 0, 0, 0, 0, 2, 4, 0, null]);
  });
});

it('has a style for every recorded source, each telling itself apart', () => {
  const keys = SOURCE_STYLES.map((s) => s.key);
  expect([...keys].sort()).toEqual([...MODEL_VIEW_SOURCES, 'unrecorded'].sort());
  expect(new Set(SOURCE_STYLES.map((s) => s.color)).size).toBe(SOURCE_STYLES.length);
});
