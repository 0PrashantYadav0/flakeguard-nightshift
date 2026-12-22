import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PriceBook } from '../src/pricing.ts';

test('quotes a price while the catalogue warms up', async () => {
  const book = new PriceBook({ kettle: 2500, toaster: 1800 });
  book.prefetch(['kettle']);
  assert.equal(await book.quote('toaster'), 1800);
});

test('quotes the sale price from the sale price book', async () => {
  const sale = new PriceBook({ kettle: 1999 });
  await sale.open();
  assert.equal(await sale.quote('kettle'), 1999);
});
