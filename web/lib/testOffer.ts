/**
 * The strikes of a short test position, set from the spot its offer opened at.
 *
 * No imports on purpose: the tests run this file directly.
 */

/** Where a test strike sits: just out of the money, or 1% in it. */
export type Place = "out" | "in";

/**
 * Just out of the money the collateral should come back; 1% in, the position
 * should be assigned. A test fixing is minutes away, so one further out pays
 * nothing and one nearer could end either way.
 */
export function testStrike(side: "put" | "call", place: Place, spot: number) {
  if (place === "out") return side === "put" ? Math.floor(spot / 100) * 100 - 100 : Math.ceil(spot / 100) * 100 + 100;
  return side === "put" ? Math.ceil((spot * 1.01) / 100) * 100 : Math.floor((spot * 0.99) / 100) * 100;
}

/**
 * Whether spot has reached or crossed an out-of-the-money strike. The desk
 * quotes only strictly out of the money (desk/quote.ts assertListed), and these
 * strikes sit $100 to $200 from spot, so this happens within one offer's life.
 */
export const strikePassed = (side: "put" | "call", strike: number, spot: number) =>
  side === "put" ? strike >= spot : strike <= spot;
