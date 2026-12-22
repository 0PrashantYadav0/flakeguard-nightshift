import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Checkout, Warehouse } from '../src/checkout.ts';

test('confirms the parcel for a placed order', async () => {
  const checkout = new Checkout(new Warehouse());
  const receipt = await checkout.place('1001');
  assert.deepEqual(receipt, { orderId: '1001', parcel: 'PCL-1001' });
  assert.deepEqual(checkout.ledger, ['1001']);
});
