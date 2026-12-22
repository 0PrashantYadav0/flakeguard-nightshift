import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Inventory } from '../src/inventory.ts';

test('sells the last unit only once', async () => {
  const inventory = new Inventory({ lamp: 1 });
  const first = inventory.reserve('lamp', 1);
  // The second shopper clicks "buy" a moment later.
  await delay(99);
  const second = inventory.reserve('lamp', 1);
  assert.deepEqual(await Promise.all([first, second]), [true, false]);
  assert.equal(inventory.available('lamp'), 0);
});

test('refuses to reserve more than is on hand', async () => {
  const inventory = new Inventory({ lamp: 2 });
  assert.equal(await inventory.reserve('lamp', 3), false);
  assert.equal(inventory.available('lamp'), 2);
});

test('takes reserved units out of stock', async () => {
  const inventory = new Inventory({ lamp: 5 });
  assert.equal(await inventory.reserve('lamp', 2), true);
  assert.equal(await inventory.reserve('lamp', 3), true);
  assert.equal(inventory.available('lamp'), 0);
});
