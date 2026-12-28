// Per-tab random capability. Never store customer details or Checkout URLs.
export const BOOKING_PREVIEW_KEY = "sirley-sandbox-booking-request";
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function readBookingPreviewKey(): string | null {
  const key=sessionStorage.getItem(BOOKING_PREVIEW_KEY);
  if (key===null) return null;
  if (!requestId.test(key)) throw new Error("INVALID_PREVIEW_KEY");
  return key;
}
export function checkoutPreviewUrl(value: unknown) {
  if (typeof value!=="string") throw new Error("INVALID_CHECKOUT");
  const url=new URL(value);
  if (url.origin!=="https://checkout.stripe.com" || url.username || url.password ||
      !/^cs_test_[A-Za-z0-9_]+$/.test(url.pathname.split("/").at(-1)??""))
    throw new Error("INVALID_CHECKOUT");
  return url.href;
}
