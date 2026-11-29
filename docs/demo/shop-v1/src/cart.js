// Shopping cart helpers
export const TAX_RATE = 0.07;

export function subtotal(items) {
  let total = 0;
  for (const item of items) {
    total += item.price * item.qty;
  }
  return total;
}

export function tax(items) {
  return subtotal(items) * TAX_RATE;
}

export function total(items) {
  return subtotal(items) + tax(items);
}

export function format(amount) {
  return "$" + amount.toFixed(2);
}

export function isEmpty(items) {
  return items.length == 0;
}
