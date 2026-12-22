export interface Line {
  sku: string;
  unitPence: number;
  quantity: number;
}

export function subtotal(lines: Line[]): number {
  return lines.reduce((sum, line) => sum + line.unitPence * line.quantity, 0);
}

/** Orders of 50 pounds or more ship free. */
export function shipping(subtotalPence: number): number {
  return subtotalPence >= 5000 ? 0 : 399;
}

export function total(lines: Line[]): number {
  if (lines.some((line) => !Number.isInteger(line.quantity) || line.quantity < 1)) {
    throw new RangeError('quantity must be a positive integer');
  }
  const goods = subtotal(lines);
  return goods + shipping(goods);
}
