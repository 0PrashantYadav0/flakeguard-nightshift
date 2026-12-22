import { setTimeout as latency } from 'node:timers/promises';

const ROUND_TRIP_MS = 5;

/** Stands in for the network cost of talking to the database: one wait per sequential query. */
export async function roundTrips(count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) await latency(ROUND_TRIP_MS);
}
