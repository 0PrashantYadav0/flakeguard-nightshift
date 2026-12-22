import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shipping, subtotal, total } from '../src/totals.ts';

const lines = [
  { sku: 'kettle', unitPence: 2500, quantity: 1 },
  { sku: 'mug', unitPence: 600, quantity: 2 },
];

test('adds up the order lines', () => {
  assert.equal(subtotal(lines), 3700);
});

test('charges shipping below the free threshold only', () => {
  assert.equal(shipping(4999), 399);
  assert.equal(shipping(5000), 0);
});

test('includes shipping in the total', () => {
  assert.equal(total(lines), 4099);
});

test('rejects a non-positive quantity', () => {
  assert.throws(() => total([{ sku: 'mug', unitPence: 600, quantity: 0 }]), RangeError);
});
