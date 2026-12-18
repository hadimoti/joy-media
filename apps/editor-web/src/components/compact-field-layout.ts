/** Keep related triplets intact and avoid a one-control trailing row. */
export function compactFieldRows(count: number): readonly number[] {
  if (!Number.isInteger(count) || count < 0) throw new RangeError('Invalid field count');
  if (count < 4) return count === 0 ? [] : [count];
  const rows: number[] = [];
  let remaining = count;
  while (remaining > 4) {
    rows.push(3);
    remaining -= 3;
  }
  if (remaining === 4) rows.push(2, 2);
  else rows.push(remaining);
  return rows;
}

/** Widths are measured CSS pixels, including each field's text and affordances. */
export function compactGroupMinimum(
  widths: readonly number[],
  rows: readonly number[],
  gap: number,
): number {
  let index = 0;
  let minimum = 0;
  for (const count of rows) {
    const row = widths.slice(index, index + count);
    minimum = Math.max(
      minimum,
      row.reduce((sum, width) => sum + width, 0) + Math.max(0, count - 1) * gap,
    );
    index += count;
  }
  return Math.ceil(minimum);
}
