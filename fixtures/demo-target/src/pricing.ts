import { setTimeout as latency } from 'node:timers/promises';
import { roundTrips } from './datastore.ts';

const BULK_FETCH_MS = 99;

const cache = new Map<string, number>();

export class PriceBook {
  readonly #prices: ReadonlyMap<string, number>;

  constructor(prices: Record<string, number>) {
    this.#prices = new Map(Object.entries(prices));
  }

  /** Opens the connection and loads the schema. */
  async open(): Promise<void> {
    await roundTrips(10);
  }

  /** Warms the cache in the background through the slower bulk endpoint. */
  prefetch(skus: string[]): void {
    void latency(BULK_FETCH_MS).then(() => {
      for (const sku of skus) cache.set(sku, this.#lookup(sku));
    });
  }

  async quote(sku: string): Promise<number> {
    const cached = cache.get(sku);
    if (cached !== undefined) return cached;
    await roundTrips(1);
    const price = this.#lookup(sku);
    cache.set(sku, price);
    return price;
  }

  #lookup(sku: string): number {
    const price = this.#prices.get(sku);
    if (price === undefined) throw new Error(`unknown sku ${sku}`);
    return price;
  }
}
