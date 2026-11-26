import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  billingNote,
  cadenceChipLabel,
  priceWithPeriod,
  proPlanHint,
  yearlySavingsPercent,
} from '../billing/priceCopy';

const monthly = { priceString: '$9.99', price: 9.99, currencyCode: 'USD' };
const yearly = { priceString: '$69.99', price: 69.99, currencyCode: 'USD', pricePerMonthString: '$5.83' };

describe('priceCopy', () => {
  it('always shows the billing period next to the price', () => {
    assert.equal(priceWithPeriod(yearly, 'yearly'), '$69.99 / year');
    assert.equal(priceWithPeriod(monthly, 'monthly'), '$9.99 / month');
    assert.equal(priceWithPeriod(undefined, 'monthly'), '');
  });

  it('gives the monthly equivalent of the yearly plan', () => {
    assert.equal(billingNote(yearly, 'yearly'), 'That’s $5.83 a month, billed yearly.');
    assert.equal(billingNote(monthly, 'monthly'), 'Billed monthly. Cancel anytime.');
    // No store-formatted figure: worked out from the price.
    const computed = billingNote({ priceString: '$69.99', price: 69.99, currencyCode: 'USD' }, 'yearly');
    assert.match(computed, /5\.83 a month, billed yearly\.$/);
    assert.equal(billingNote({ priceString: '$69.99' }, 'yearly'), 'Billed yearly. Cancel anytime.');
  });

  it('rounds the yearly saving down, and hides it when unknown or small', () => {
    assert.equal(yearlySavingsPercent(monthly, yearly), 41); // 41.6% → 41
    assert.equal(cadenceChipLabel('yearly', 41), 'Yearly · Save 41%');
    assert.equal(cadenceChipLabel('yearly', null), 'Yearly');
    assert.equal(cadenceChipLabel('monthly', 41), 'Monthly');
    assert.equal(yearlySavingsPercent(monthly, { ...yearly, currencyCode: 'AED' }), null);
    assert.equal(yearlySavingsPercent(monthly, { priceString: '$115', price: 115 }), null); // 4%
    assert.equal(yearlySavingsPercent(undefined, yearly), null);
  });

  it('leads the Pro card with the natural voice', () => {
    assert.equal(proPlanHint(100), 'Natural-voice Talk · 100 asks a day · Unlimited Things');
  });
});
