// past_due_since: set when a write moves the row into past_due (from the event's created time),
// kept while it stays past_due, cleared when it leaves. Written only by apply_subscription_snapshot,
// on the usual claim + compare-and-swap path.
import { describe, expect, test } from 'vitest';
import { createExampleEntitlementPolicy, getEntitlement, reconcileSubscription } from '../src/index.js';
import { DAY, event, invoice, subscription, T0, USER_A } from './support/builders.js';
import { ADAPTERS, linkCustomer, setupSuite, subscriptionRow, syncDeps, worker, type WorkerOptions } from './support/harness.js';

const at = (unix: number) => new Date(unix * 1000);

describe.each(ADAPTERS)('past_due_since (%s adapter)', (adapter) => {
  const ctx = setupSuite();
  const w = (o: Partial<WorkerOptions> = {}) => worker({ adapter, client: ctx.a, fake: ctx.fake, ...o });

  /** Stripe now shows `status` for `sub`; an event created at `created` is delivered (now). */
  async function deliverAt(status: string, created: number, o: { sub?: string; type?: string; id?: string; outcome?: string } = {}) {
    const sub = o.sub ?? 'sub_1';
    const type = o.type ?? 'customer.subscription.updated';
    ctx.fake.set(subscription({ id: sub, status }));
    const e = { ...event(type, type.startsWith('invoice.') ? invoice(sub) : { id: sub }, o.id), created };
    expect(await w().deliver(e)).toMatchObject({ status: 200, body: { outcome: o.outcome ?? 'succeeded' } });
    return e;
  }

  test('entering_past_due_sets_past_due_since_from_event_created_time', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'active', past_due_since: null });

    // The renewal fails 31 days in. The event is delivered now, months after it was created:
    // the clock starts at the event's created time, not at delivery.
    await deliverAt('past_due', T0 + 31 * DAY, { type: 'invoice.payment_failed' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 31 * DAY), revision: 2 });

    // A first write that is already past_due (the insert branch) starts it too.
    await deliverAt('past_due', T0 + 2 * DAY, { sub: 'sub_2', type: 'customer.subscription.created' });
    expect(await subscriptionRow(ctx.a, 'sub_2')).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 2 * DAY), revision: 1 });
  });

  test('repeated_past_due_event_does_not_move_past_due_since', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });
    const failed = await deliverAt('past_due', T0 + 31 * DAY, { type: 'invoice.payment_failed' });

    // The same event again: a duplicate, nothing written.
    await deliverAt('past_due', T0 + 31 * DAY, { type: 'invoice.payment_failed', id: failed.id, outcome: 'duplicate' });
    // Stripe's next retry fails too: a newer event, written, and the clock stays.
    await deliverAt('past_due', T0 + 34 * DAY, { type: 'invoice.payment_failed' });
    await deliverAt('past_due', T0 + 34 * DAY + 60, { type: 'customer.subscription.updated' });

    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 31 * DAY), revision: 4 });
  });

  test('late_older_past_due_event_does_not_move_past_due_since_later', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });
    await deliverAt('past_due', T0 + 31 * DAY, { type: 'invoice.payment_failed' });

    // An event created before the failure arrives late (e.g. a Stripe redelivery). Its fetch shows
    // past_due; the row is written, but the clock neither moves to now nor to the older time.
    await deliverAt('past_due', T0 + 30 * DAY, { type: 'customer.subscription.updated' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 31 * DAY), revision: 3 });
  });

  test('leaving_past_due_clears_past_due_since', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    for (const status of ['active', 'trialing', 'unpaid', 'canceled']) {
      const sub = `sub_${status}`;
      await deliverAt('past_due', T0 + 31 * DAY, { sub, type: 'customer.subscription.created' });
      expect(await subscriptionRow(ctx.a, sub)).toMatchObject({ past_due_since: at(T0 + 31 * DAY) });

      await deliverAt(status, T0 + 32 * DAY, { sub });
      expect(await subscriptionRow(ctx.a, sub)).toMatchObject({ status, past_due_since: null, revision: 2 });
    }
  });

  test('past_due_again_after_recovery_starts_a_new_clock', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });
    await deliverAt('past_due', T0 + 31 * DAY, { type: 'invoice.payment_failed' });
    await deliverAt('active', T0 + 32 * DAY, { type: 'invoice.paid' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'active', past_due_since: null });

    await deliverAt('past_due', T0 + 61 * DAY, { type: 'invoice.payment_failed' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 61 * DAY), revision: 4 });

    // Read back through getEntitlement: grace runs from the new clock.
    const policy = createExampleEntitlementPolicy({ pastDueGraceDays: 7, now: () => at(T0 + 62 * DAY) });
    expect(await getEntitlement(w().store, USER_A, policy)).toEqual({ entitlement: 'active', grace: true, graceEndsAt: at(T0 + 68 * DAY).toISOString() });
  });

  test('conflict_retry_does_not_reset_past_due_since', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });

    // Worker A (event created later) reads past_due and is delayed; worker B (event created
    // earlier) reads past_due and commits first. A's write conflicts, it re-reads and writes,
    // and the clock B started stays.
    ctx.fake.set(subscription({ status: 'past_due' }));
    const holdA = ctx.fake.hold('sub_1');
    const pA = w({ client: ctx.a }).deliver({ ...event('customer.subscription.updated', { id: 'sub_1' }), created: T0 + 32 * DAY });
    await holdA.reached;
    expect(await w({ client: ctx.b }).deliver({ ...event('invoice.payment_failed', invoice('sub_1')), created: T0 + 31 * DAY })).toMatchObject({ status: 200 });
    holdA.release();
    expect(await pA).toMatchObject({ status: 200, body: { outcome: 'succeeded' } });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(T0 + 31 * DAY), revision: 3 });

    // A delayed worker that read past_due loses to a committed recovery: its retry re-reads
    // Stripe (active) and the clock is cleared, not restarted.
    const holdC = ctx.fake.hold('sub_1');
    const pC = w({ client: ctx.a }).deliver({ ...event('invoice.payment_failed', invoice('sub_1')), created: T0 + 33 * DAY });
    await holdC.reached;
    ctx.fake.set(subscription({ status: 'active' }));
    expect(await w({ client: ctx.b }).deliver({ ...event('invoice.paid', invoice('sub_1')), created: T0 + 34 * DAY })).toMatchObject({ status: 200 });
    holdC.release();
    expect(await pC).toMatchObject({ status: 200, body: { outcome: 'succeeded' } });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'active', past_due_since: null, revision: 5 });
  });

  test('stale_read_guard_still_retries_when_fetch_contradicts_event', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });

    // A fresh customer.subscription.updated (active -> past_due). The first read is stale and
    // still shows active: it is retried, not written, and the retry's write starts the clock.
    const created = Math.floor(Date.now() / 1000);
    ctx.fake.set(subscription({ status: 'past_due' }));
    ctx.fake.serveStale(subscription({ status: 'active' }));
    const before = ctx.fake.calls.length;
    const e = {
      ...event('customer.subscription.updated', { id: 'sub_1' }),
      created,
      data: { object: { id: 'sub_1', status: 'past_due', cancel_at_period_end: false }, previous_attributes: { status: 'active' } },
    };
    expect(await w().deliver(e)).toMatchObject({ status: 200, body: { outcome: 'succeeded' } });
    expect(ctx.fake.calls.length - before).toBe(2);
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: at(created), revision: 2 });
  });

  test('reconcile_entering_past_due_leaves_past_due_since_null', async () => {
    // A reconcile run has no Stripe event, so no event time: no clock (and so no grace).
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    await deliverAt('active', T0, { type: 'customer.subscription.created' });
    ctx.fake.set(subscription({ status: 'past_due' }));
    expect(await reconcileSubscription('sub_1', syncDeps({ adapter, client: ctx.a, fake: ctx.fake }))).toMatchObject({ outcome: 'applied' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: null, revision: 2 });

    // A later webhook while still past_due keeps the stored value, as for any write.
    await deliverAt('past_due', T0 + 34 * DAY, { type: 'invoice.payment_failed' });
    expect(await subscriptionRow(ctx.a)).toMatchObject({ status: 'past_due', past_due_since: null, revision: 3 });
  });
});
