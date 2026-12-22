import { EventEmitter, once } from 'node:events';
import { roundTrips } from './datastore.ts';

const PICK_AND_PACK_MS = 99;
const CONFIRMATION_TIMEOUT_MS = 300;

export class Warehouse extends EventEmitter {
  dispatch(orderId: string): void {
    setTimeout(() => this.emit(`packed:${orderId}`, { orderId, parcel: `PCL-${orderId}` }), PICK_AND_PACK_MS);
  }
}

export interface Receipt {
  orderId: string;
  parcel: string;
}

export class Checkout {
  readonly ledger: string[] = [];
  readonly #warehouse: Warehouse;

  constructor(warehouse: Warehouse) {
    this.#warehouse = warehouse;
  }

  async place(orderId: string): Promise<Receipt> {
    this.#warehouse.dispatch(orderId);
    await this.#record(orderId);
    return this.#confirmation(orderId);
  }

  async #record(orderId: string): Promise<void> {
    // Customer, stock, tax, payment and audit rows are written one after another.
    await roundTrips(10);
    this.ledger.push(orderId);
  }

  async #confirmation(orderId: string): Promise<Receipt> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CONFIRMATION_TIMEOUT_MS);
    try {
      const [receipt] = await once(this.#warehouse, `packed:${orderId}`, { signal: abort.signal });
      return receipt as Receipt;
    } catch (error) {
      throw new Error(`no packing confirmation for order ${orderId}`, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }
}
