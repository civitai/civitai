import { readFileSync } from 'node:fs';
import { notificationCategories } from '@civitai/notifications';
import { describe, expect, it } from 'vitest';

const ddl = readFileSync(
  new URL('../../../../../containers/notification-db/docker-init/01_all_ddl.sql', import.meta.url),
  'utf8'
);

describe('NotificationCategory', () => {
  // A category the database type lacks passes the contract, then fails the insert.
  it('has the same members in the contract and the database type', () => {
    const body = ddl.match(/CREATE TYPE public\."NotificationCategory" AS ENUM \(([^)]*)\)/)?.[1];
    const members = [...(body ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(members).toEqual([...notificationCategories]);
  });
});
