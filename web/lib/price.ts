// CCA prices: the auction keeps a Q96 price in currency base units per unit base unit; people read
// currency per whole unit. Pure, for the server and the bid panel alike.
import { formatUnits } from "viem";

const Q96 = 1n << 96n;
const DIGITS = 9n;

/** Currency per whole unit, rounded to the nearest of nine places. */
export function q96ToPrice(q96: bigint, unitDecimals: number, currencyDecimals: number): string {
  const divisor = Q96 * 10n ** BigInt(currencyDecimals);
  const scaled = (q96 * 10n ** (BigInt(unitDecimals) + DIGITS) + divisor / 2n) / divisor;
  return formatUnits(scaled, Number(DIGITS));
}

/** The Q96 price of a decimal price per whole unit, rounded down; null when it is not one. */
export function priceToQ96(price: string, unitDecimals: number, currencyDecimals: number): bigint | null {
  const m = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(price.trim());
  if (!m) return null;
  const scaled = BigInt(m[1]) * 10n ** DIGITS + BigInt((m[2] ?? "").padEnd(Number(DIGITS), "0"));
  return (scaled * Q96 * 10n ** BigInt(currencyDecimals)) / 10n ** (BigInt(unitDecimals) + DIGITS);
}

/** A max price snapped down to the auction's tick grid, as the auction requires. */
export const snapToTick = (q96: bigint, spacing: bigint) => (spacing > 0n ? q96 - (q96 % spacing) : q96);

/** For chart scales only: a Q96 price as a float per whole unit. */
export const q96ToNumber = (q96: bigint, unitDecimals: number, currencyDecimals: number) => Number(q96ToPrice(q96, unitDecimals, currencyDecimals));
