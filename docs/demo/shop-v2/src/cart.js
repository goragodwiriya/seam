// Shopping cart helpers
export const TAX_RATE = 0.07;
export const FREE_SHIPPING_OVER = 50;

export function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.qty, 0);
}

export function tax(items) {
  return subtotal(items) * TAX_RATE;
}

export function shipping(items) {
  return subtotal(items) >= FREE_SHIPPING_OVER ? 0 : 4.99;
}

export function total(items) {
  return subtotal(items) + tax(items) + shipping(items);
}

export function format(amount, currency = "USD") {
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}

export function isEmpty(items) {
  return items.length === 0;
}
