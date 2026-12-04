import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { inlineSqlValues } from '~/server/utils/sql-inline';

describe('inlineSqlValues', () => {
  it('writes integers and booleans in place of their parameters, $10 included', () => {
    const values = Array.from({ length: 10 }, (_, i) => i + 1);
    const sql = Prisma.sql`SELECT ${Prisma.join(values)}, ${true}`;
    expect(inlineSqlValues(sql)).toBe('SELECT 1,2,3,4,5,6,7,8,9,10, TRUE');
  });

  // Stored SQL runs through $queryRawUnsafe: a value that would need quoting must never reach it.
  it.each([
    ['a string', "x' OR '1'='1"],
    ['a fraction', 1.5],
    ['a date', new Date(0)],
    ['null', null],
  ])('refuses %s', (_, value) => {
    expect(() => inlineSqlValues(Prisma.sql`SELECT ${value}`)).toThrow(/cannot inline \$1/);
  });
});
