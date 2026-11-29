// Shopping cart helpers
export const TAX_RATE = 0.08;

export function subtotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.qty;
  }
  return total;
}

export function tax(items) {
  return Math.round(subtotal(items) * TAX_RATE * 100) / 100;
}

export function total(items) {
  return subtotal(items) + tax(items);
}
