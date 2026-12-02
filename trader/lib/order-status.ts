/** Presentation only. Never infer confirmation from colour or requested size. */
export function orderStatus(o: { order_status: string; filled_lots?: number; pending_lots?: number }) {
  const filled = Number(o.filled_lots ?? 0), pending = Number(o.pending_lots ?? 0);
  if (o.order_status === 'rejected') return { label: 'Rejected', tone: 'negative' };
  if (pending > 0) return { label: filled > 0 ? 'Partially filled · confirming' : 'Awaiting confirmation', tone: 'pending' };
  if (o.order_status === 'filled') return { label: 'Filled', tone: 'confirmed' };
  if (o.order_status === 'cancelled') return { label: filled > 0 ? 'Partially filled · rest cancelled' : 'Cancelled', tone: 'muted' };
  if (o.order_status === 'expired') return { label: filled > 0 ? 'Partially filled · rest expired' : 'Expired', tone: 'muted' };
  if (filled > 0) return { label: 'Partially filled', tone: 'pending' };
  return { label: o.order_status === 'open' ? 'Open · awaiting a match' : o.order_status, tone: 'muted' };
}
export const tradeStatus = (status: string) => status === 'confirmed' ? { label: 'Filled', tone: 'confirmed' } : status === 'matched' ? { label: 'Awaiting confirmation', tone: 'pending' } : status === 'reverted' ? { label: 'Reverted', tone: 'negative' } : { label: status, tone: 'muted' };

/** An order response can contain planned/matched legs before receipt. Only
 * settled order bookkeeping AND matching confirmed trade rows are final.
 * A confirmed zero-lot/clipped leg has no trade row, so terminal order state
 * (pending=0, filled=0) is also needed to resolve that case. */
export function closeExecution(
  orderId: string | null,
  fillIds: string[],
  orders: { order_id: string; order_status: string; filled_lots: number; pending_lots: number }[],
  trades: { fill_id: string; status: string; lots: number; price: number }[],
): { state: 'pending' | 'confirmed' | 'none' | 'reverted'; filled: number; amount: number } {
  if (!fillIds.length) return { state: 'none', filled: 0, amount: 0 };
  const order = orders.find(o => o.order_id === orderId);
  const pending = { state: 'pending' as const, filled: 0, amount: 0 };
  if (!order || Number(order.pending_lots) > 0 || !['filled', 'cancelled', 'expired', 'rejected'].includes(order.order_status)) return pending;
  const rows = trades.filter(t => fillIds.includes(t.fill_id));
  if (rows.some(t => t.status === 'matched')) return pending;
  const actual = rows.filter(t => t.status === 'confirmed' && Number(t.lots) > 0);
  const filled = actual.reduce((n, t) => n + Number(t.lots), 0);
  if (filled !== Number(order.filled_lots)) return pending;
  return {
    state: filled > 0 ? 'confirmed' : rows.some(t => t.status === 'reverted') ? 'reverted' : 'none',
    filled,
    amount: actual.reduce((n, t) => n + Number(t.lots) * Number(t.price), 0) / 100,
  };
}
