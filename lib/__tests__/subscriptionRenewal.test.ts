import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { daysUntilRenewal, nextRenewsOn } from '../subscriptions';

const now = new Date(2026, 11, 22, 15, 0); // 22 Dec 2026, afternoon

describe('nextRenewsOn', () => {
  it('keeps a renewal that is today or later', () => {
    assert.equal(nextRenewsOn({ renewsOn: '2026-12-22', cycle: 'monthly' }, now), '2026-12-22');
    assert.equal(nextRenewsOn({ renewsOn: '2027-01-05', cycle: 'monthly' }, now), '2027-01-05');
  });

  it('rolls a passed monthly renewal to the next month', () => {
    assert.equal(nextRenewsOn({ renewsOn: '2026-12-01', cycle: 'monthly' }, now), '2027-01-01');
    assert.equal(nextRenewsOn({ renewsOn: '2026-09-25', cycle: 'monthly' }, now), '2026-12-25');
  });

  it('keeps month-end days across short months', () => {
    const jan31 = new Date(2027, 1, 10);
    assert.equal(nextRenewsOn({ renewsOn: '2027-01-31', cycle: 'monthly' }, jan31), '2027-02-28');
    const mar = new Date(2027, 2, 1);
    assert.equal(nextRenewsOn({ renewsOn: '2027-01-31', cycle: 'monthly' }, mar), '2027-03-31');
  });

  it('rolls weekly and yearly cycles', () => {
    assert.equal(nextRenewsOn({ renewsOn: '2026-12-15', cycle: 'weekly' }, now), '2026-12-22');
    assert.equal(nextRenewsOn({ renewsOn: '2025-03-10', cycle: 'yearly' }, now), '2027-03-10');
  });

  it('leaves unreadable dates alone', () => {
    assert.equal(nextRenewsOn({ renewsOn: 'soon', cycle: 'monthly' }, now), 'soon');
  });
});

describe('daysUntilRenewal', () => {
  it('counts calendar days from today', () => {
    assert.equal(daysUntilRenewal('2026-12-22', now), 0);
    assert.equal(daysUntilRenewal('2026-12-23', now), 1);
    assert.equal(daysUntilRenewal('2027-01-04', now), 13);
  });
});
