/**
 * Fetch EVERY row of a Supabase/PostgREST query, page by page.
 *
 * PostgREST silently caps an unpaginated select at 1,000 rows. The
 * cloud loader used to take that truncated copy as the whole books —
 * and the next save replaced each table with it, permanently deleting
 * every row past 1,000. This helper pages with range() until a short
 * page comes back, and (when the server reports an exact count)
 * refuses the load if the collected rows do not match that count, so
 * an incomplete copy can never be saved back over the real books.
 * Callers MUST order by a stable unique key (id) so pages cannot
 * overlap or skip rows.
 */
export interface PageResult<T> {
  data: T[] | null;
  error: { message: string } | null;
  count?: number | null;
}

export const CLOUD_PAGE_SIZE = 1000;

export async function fetchAllPages<T>(
  table: string,
  fetchPage: (from: number, to: number) => Promise<PageResult<T>>,
  pageSize: number = CLOUD_PAGE_SIZE
): Promise<T[]> {
  const rows: T[] = [];
  let expected: number | null = null;
  for (let from = 0; ; from += pageSize) {
    const res = await fetchPage(from, from + pageSize - 1);
    if (res.error) throw new Error(`Could not load ${table}: ${res.error.message}`);
    if (typeof res.count === "number") expected = res.count;
    const page = res.data ?? [];
    rows.push(...page);
    if (page.length < pageSize) break;
  }
  if (expected !== null && rows.length !== expected) {
    throw new Error(
      `Could not load ${table}: got ${rows.length} of ${expected} rows — refusing an incomplete copy so a later save cannot delete the rest.`
    );
  }
  return rows;
}
