/**
 * Paywall price wording. Pure (no React Native), so it is unit-tested.
 *
 * Prices always come from the store (App Store / Play via RevenueCat), never
 * from here: change them in App Store Connect and this copy follows. This file
 * only adds the billing period (Apple requires it next to the price), the
 * monthly equivalent of the yearly plan, and the yearly saving.
 */

export type Cadence = 'monthly' | 'yearly';

export type PriceInfo = {
  priceString: string;
  price?: number;
  currencyCode?: string;
  /** Store-formatted monthly equivalent (RevenueCat), when known. */
  pricePerMonthString?: string | null;
};

/** One line for the Pro card: what you get, the natural voice first. */
export function proPlanHint(talkDaily: number): string {
  return `Natural-voice Talk · ${talkDaily} asks a day · Unlimited Things`;
}

/** Paywall intro for a new or trial user. */
export const PAYWALL_PITCH =
  'Talk to Saavi in a natural voice. Ask what’s due, add reminders and log expenses hands-free. Pro also keeps Things, reminders and capture unlimited.';

/** "$69.99 / year", "$9.99 / month". Empty while the store price is loading. */
export function priceWithPeriod(offer: PriceInfo | null | undefined, cadence: Cadence): string {
  const price = offer?.priceString?.trim();
  if (!price) return '';
  return `${price} / ${cadence === 'yearly' ? 'year' : 'month'}`;
}

function formatMoney(amount: number, currencyCode: string): string | null {
  try {
    return new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency: currencyCode,
      maximumFractionDigits: 2,
    }).format(amount);
  } catch {
    return null;
  }
}

/** Under the price: "That's $5.83 a month, billed yearly." / "Billed monthly." */
export function billingNote(offer: PriceInfo | null | undefined, cadence: Cadence): string {
  if (!offer?.priceString?.trim()) return '';
  if (cadence === 'monthly') return 'Billed monthly. Cancel anytime.';
  const perMonth =
    offer.pricePerMonthString?.trim() ||
    (typeof offer.price === 'number' && offer.price > 0 && offer.currencyCode
      ? formatMoney(offer.price / 12, offer.currencyCode)
      : null);
  return perMonth ? `That’s ${perMonth} a month, billed yearly.` : 'Billed yearly. Cancel anytime.';
}

/**
 * Whole-percent saving of yearly over 12 monthly payments, rounded DOWN so it
 * never overclaims. Null when it can't be worked out or is under 10%.
 */
export function yearlySavingsPercent(
  monthly: PriceInfo | null | undefined,
  yearly: PriceInfo | null | undefined
): number | null {
  const m = monthly?.price;
  const y = yearly?.price;
  if (typeof m !== 'number' || typeof y !== 'number' || m <= 0 || y <= 0) return null;
  if (monthly?.currencyCode && yearly?.currencyCode && monthly.currencyCode !== yearly.currencyCode) {
    return null;
  }
  const pct = Math.floor((1 - y / (m * 12)) * 100);
  return pct >= 10 ? pct : null;
}

/** "Yearly · Save 41%" on the cadence chip, or just "Yearly". */
export function cadenceChipLabel(cadence: Cadence, savingsPct: number | null): string {
  if (cadence === 'monthly') return 'Monthly';
  return savingsPct ? `Yearly · Save ${savingsPct}%` : 'Yearly';
}
