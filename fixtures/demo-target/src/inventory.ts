import { roundTrips } from './datastore.ts';

export class Inventory {
  readonly #stock: Map<string, number>;

  constructor(stock: Record<string, number>) {
    this.#stock = new Map(Object.entries(stock));
  }

  available(sku: string): number {
    return this.#stock.get(sku) ?? 0;
  }

  async reserve(sku: string, quantity: number): Promise<boolean> {
    const onHand = this.available(sku);
    if (onHand < quantity) return false;
    await this.#authorisePayment();
    this.#stock.set(sku, onHand - quantity);
    return true;
  }

  async #authorisePayment(): Promise<void> {
    await roundTrips(10);
  }
}
