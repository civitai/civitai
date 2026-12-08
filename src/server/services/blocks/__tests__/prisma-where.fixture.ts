/**
 * An in-memory reading of the Prisma `where` subset the block services write (OR, AND, NOT, `in`,
 * `notIn`, `contains`, `startsWith`, `gt`, `gte`, `lt`, `not`, equality), so a test can run a real
 * `where` against rows and assert which rows it hits instead of pinning the object's shape. A key
 * it does not know reads as equality, so an unsupported operator matches nothing rather than
 * everything.
 *
 * ⚠️ TWO-VALUED: a NULL column fails every operator, and `NOT` simply negates. SQL is three-valued
 * (`NOT (NULL LIKE …)` is NULL, which selects nothing), so a `NOT` over a nullable column reads
 * here as matching where Postgres would not. Name the NULL case explicitly in such a `where`; the
 * build gate's own test (`review-build-gate.rules.test.ts`) evaluates its queries three-valued.
 */
export type Where = Record<string, unknown>;

export function matches(row: object, where: Where): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Where[]).some((w) => matches(row, w));
    if (key === 'AND') return (cond as Where[]).every((w) => matches(row, w));
    if (key === 'NOT') {
      const list = Array.isArray(cond) ? (cond as Where[]) : [cond as Where];
      return list.every((w) => !matches(row, w));
    }
    const value = (row as Record<string, unknown>)[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as {
        in?: unknown[];
        notIn?: unknown[];
        gt?: Date;
        gte?: Date;
        lt?: Date;
        not?: unknown;
        contains?: string;
        startsWith?: string;
      };
      if (c.in) return c.in.includes(value);
      if (c.notIn) return value != null && !c.notIn.includes(value);
      if (c.contains !== undefined) return typeof value === 'string' && value.includes(c.contains);
      if (c.startsWith !== undefined)
        return typeof value === 'string' && value.startsWith(c.startsWith);
      if (c.gt) return value instanceof Date && value.getTime() > c.gt.getTime();
      if (c.gte) return value instanceof Date && value.getTime() >= c.gte.getTime();
      if (c.lt) return value instanceof Date && value.getTime() < c.lt.getTime();
      if ('not' in c) return value !== c.not;
    }
    return value === cond;
  });
}
