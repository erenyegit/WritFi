/** The short form used everywhere on the page, and by the board, which has no other. */
export const shortWallet = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
