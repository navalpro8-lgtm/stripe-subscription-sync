// Unit tests for the EXAMPLE entitlement policy and its grace option (pure functions; no database).
import { describe, expect, test } from 'vitest';
import { createExampleEntitlementPolicy, exampleEntitlementPolicy, type StoredSubscription } from '../src/index.js';

const row = (status: string, id = `sub_${status}`): StoredSubscription => ({
  subscription_id: id,
  user_id: 'user_1',
  customer_id: 'cus_1',
  livemode: false,
  status,
  price_id: 'price_1',
  product_id: 'prod_1',
  quantity: 1,
  current_period_start: '2026-01-01T00:00:00+00:00',
  current_period_end: '2026-02-01T00:00:00+00:00',
  items: [{ id: 'si_1', price_id: 'price_1', product_id: 'prod_1', quantity: 1, current_period_start: 1767225600, current_period_end: 1769904000 }],
  cancel_at_period_end: false,
  cancel_at: null,
  canceled_at: null,
  ended_at: null,
  trial_end: null,
  tombstoned_at: status === 'canceled' ? '2026-01-02T00:00:00+00:00' : null,
  revision: 1,
  read_seq: 1,
  last_event_id: 'evt_1',
  updated_at: '2026-01-01T00:00:00+00:00',
});

describe('exampleEntitlementPolicy', () => {
  test('no_subscriptions_means_none', () => {
    expect(exampleEntitlementPolicy([])).toBe('none');
  });

  test.each(['active', 'trialing'])('%s_subscription_means_active', (status) => {
    expect(exampleEntitlementPolicy([row(status)])).toBe('active');
  });

  test.each(['past_due', 'unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused', 'some_future_status'])(
    '%s_subscription_alone_means_none',
    (status) => {
      expect(exampleEntitlementPolicy([row(status)])).toBe('none');
    },
  );

  test('any_active_subscription_wins_over_others', () => {
    expect(exampleEntitlementPolicy([row('canceled'), row('past_due'), row('active')])).toBe('active');
    expect(exampleEntitlementPolicy([row('canceled', 'a'), row('canceled', 'b')])).toBe('none');
  });

  test('cancel_at_period_end_does_not_end_access_early', () => {
    expect(exampleEntitlementPolicy([{ ...row('active'), cancel_at_period_end: true }])).toBe('active');
  });
});

describe('createExampleEntitlementPolicy (pastDueGraceDays)', () => {
  const NOW = new Date('2026-01-10T00:00:00.000Z');
  const now = () => NOW;
  const pastDue = (since: string | null, id = 'sub_past_due'): StoredSubscription => ({ ...row('past_due', id), past_due_since: since });
  const NONE = { entitlement: 'none', grace: false, graceEndsAt: null };

  test('past_due_without_grace_option_has_no_access', () => {
    const recent = pastDue('2026-01-09T00:00:00+00:00');
    expect(exampleEntitlementPolicy([recent])).toBe('none');
    expect(createExampleEntitlementPolicy({ now })([recent])).toEqual(NONE);
    expect(createExampleEntitlementPolicy({ pastDueGraceDays: 0, now })([recent])).toEqual(NONE);
    // The default keeps every other decision too.
    expect(createExampleEntitlementPolicy({ now })([row('active')])).toEqual({ entitlement: 'active', grace: false, graceEndsAt: null });
  });

  test('past_due_within_grace_window_has_access_with_grace_flag_and_end_time', () => {
    const policy = createExampleEntitlementPolicy({ pastDueGraceDays: 7, now });
    expect(policy([pastDue('2026-01-05T00:00:00+00:00')])).toEqual({ entitlement: 'active', grace: true, graceEndsAt: '2026-01-12T00:00:00.000Z' });
    // Several past_due subscriptions in their windows: the latest end.
    expect(policy([pastDue('2026-01-04T00:00:00+00:00', 'a'), pastDue('2026-01-06T12:00:00+00:00', 'b')])).toMatchObject({ grace: true, graceEndsAt: '2026-01-13T12:00:00.000Z' });
    // An active or trialing subscription is full access, not grace.
    expect(policy([pastDue('2026-01-05T00:00:00+00:00'), row('trialing')])).toEqual({ entitlement: 'active', grace: false, graceEndsAt: null });
    // A fractional number of days works.
    expect(createExampleEntitlementPolicy({ pastDueGraceDays: 0.5, now })([pastDue('2026-01-09T18:00:00+00:00')])).toMatchObject({ grace: true, graceEndsAt: '2026-01-10T06:00:00.000Z' });
  });

  test('past_due_after_grace_window_has_no_access', () => {
    const policy = createExampleEntitlementPolicy({ pastDueGraceDays: 7, now });
    expect(policy([pastDue('2026-01-01T00:00:00+00:00')])).toEqual(NONE);
    expect(policy([pastDue('2026-01-03T00:00:00+00:00')])).toEqual(NONE); // ends exactly now
    expect(policy([pastDue(null)])).toEqual(NONE); // no clock: no grace
    expect(policy([row('past_due')])).toEqual(NONE); // row from a database without past_due_since
  });

  test.each(['unpaid', 'canceled', 'incomplete', 'incomplete_expired', 'paused', 'some_future_status'])('unpaid_and_canceled_ignore_grace_option (%s)', (status) => {
    const policy = createExampleEntitlementPolicy({ pastDueGraceDays: 30, now });
    expect(policy([{ ...row(status), past_due_since: '2026-01-09T00:00:00+00:00' }])).toEqual(NONE);
  });

  test('invalid_grace_days_are_refused', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '7' as unknown as number]) {
      expect(() => createExampleEntitlementPolicy({ pastDueGraceDays: bad })).toThrow(/pastDueGraceDays/);
    }
  });
});
