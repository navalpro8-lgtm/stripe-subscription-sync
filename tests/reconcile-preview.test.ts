// previewReconcile / previewReconcileRecent: report what a reconcile would change, write nothing.
import { describe, expect, test } from 'vitest';
import { previewReconcile, previewReconcileRecent, reconcileRecent } from '../src/index.js';
import { event, subscription, USER_A } from './support/builders.js';
import { ADAPTERS, count, linkCustomer, setupSuite, subscriptionRow, syncDeps, worker, type WorkerOptions } from './support/harness.js';

describe.each(ADAPTERS)('previewReconcile (%s adapter)', (adapter) => {
  const ctx = setupSuite();
  const opts = (o: Partial<WorkerOptions> = {}): WorkerOptions => ({ adapter, client: ctx.a, fake: ctx.fake, ...o });
  const now = Math.floor(Date.now() / 1000);
  const since = new Date((now - 3600) * 1000);

  /** Rows that a write would touch: every table the module owns, as a comparable snapshot. */
  async function tableCounts() {
    return {
      subscriptions: await count(ctx.a, 'stripe_subscriptions'),
      events: await count(ctx.a, 'stripe_events'),
    };
  }

  test('preview_reports_the_changed_fields_and_writes_nothing', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    ctx.fake.set(subscription({ price: 'price_a' }));
    await worker(opts()).deliver(event('customer.subscription.created', { id: 'sub_1' }));
    const rowBefore = await subscriptionRow(ctx.a, 'sub_1');
    const countsBefore = await tableCounts();

    // Stripe changes the plan and quantity; no webhook arrives.
    ctx.fake.set(subscription({ price: 'price_b', quantity: 3 }));
    const r = await previewReconcile('sub_1', syncDeps(opts()));

    expect(r.outcome).toBe('would_update');
    if (r.outcome !== 'would_update') throw new Error('unreachable');
    expect(r.changes.map((c) => c.field)).toEqual(expect.arrayContaining(['price_id', 'quantity']));
    expect(r.changes.find((c) => c.field === 'price_id')).toMatchObject({ stored: 'price_a', stripe: 'price_b' });
    expect(r.changes.find((c) => c.field === 'quantity')).toMatchObject({ stored: 1, stripe: 3 });

    // Nothing was written: same row, same revision, no new subscription or event rows.
    expect(await subscriptionRow(ctx.a, 'sub_1')).toEqual(rowBefore);
    expect(await tableCounts()).toEqual(countsBefore);
  });

  test('preview_says_unchanged_when_the_row_matches_stripe', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    ctx.fake.set(subscription({ price: 'price_a' }));
    await worker(opts()).deliver(event('customer.subscription.created', { id: 'sub_1' }));
    const countsBefore = await tableCounts();

    expect(await previewReconcile('sub_1', syncDeps(opts()))).toEqual({ subscriptionId: 'sub_1', outcome: 'unchanged' });
    expect(await tableCounts()).toEqual(countsBefore);
  });

  test('preview_says_would_create_for_a_subscription_with_no_row', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    ctx.fake.set(subscription({ id: 'sub_2' }));

    expect(await previewReconcile('sub_2', syncDeps(opts()))).toEqual({ subscriptionId: 'sub_2', outcome: 'would_create' });
    expect(await count(ctx.a, 'stripe_subscriptions')).toBe(0);
    expect(await count(ctx.a, 'stripe_events')).toBe(0);
  });

  test('preview_reports_an_unlinked_customer_as_failed_and_records_nothing', async () => {
    ctx.fake.set(subscription());

    const r = await previewReconcile('sub_1', syncDeps(opts()));
    expect(r).toMatchObject({ subscriptionId: 'sub_1', outcome: 'failed', reason: 'unlinked_customer' });
    // A real reconcile would leave a failed 'reconcile' row here; the preview leaves none.
    expect(await count(ctx.a, 'stripe_events')).toBe(0);
    expect(await count(ctx.a, 'stripe_subscriptions')).toBe(0);
  });

  test('preview_leaves_a_tombstone_alone', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    ctx.fake.set(subscription({ status: 'canceled' }));
    await worker(opts()).deliver(event('customer.subscription.deleted', { id: 'sub_1' }));

    // Stripe now shows it active again (a stale or odd read); the tombstone still wins.
    ctx.fake.set(subscription({ status: 'active' }));
    expect(await previewReconcile('sub_1', syncDeps(opts()))).toEqual({ subscriptionId: 'sub_1', outcome: 'tombstoned' });
  });

  test('preview_recent_counts_match_what_reconcile_recent_then_does', async () => {
    await linkCustomer(ctx.a, 'cus_1', USER_A);
    ctx.fake.set(subscription({ price: 'price_a' }));
    await worker(opts()).deliver(event('customer.subscription.created', { id: 'sub_1' }));

    ctx.fake.set(subscription({ price: 'price_b', quantity: 3 }));
    ctx.fake.set(subscription({ id: 'sub_2' }));
    ctx.fake.addEvent('sub_1', now - 60);
    ctx.fake.addEvent('sub_2', now - 30, 'customer.subscription.created');
    ctx.fake.pageEvents(100);
    const countsBefore = await tableCounts();

    const preview = await previewReconcileRecent({ since }, syncDeps(opts()));
    expect(preview).toMatchObject({ checked: 2, wouldCreate: 1, wouldUpdate: 1, unchanged: 0, failed: 0, truncated: false });
    expect(await tableCounts()).toEqual(countsBefore);
    expect(await subscriptionRow(ctx.a, 'sub_1')).toMatchObject({ price_id: 'price_a', revision: 1 });

    // Running the real thing afterwards does exactly what the preview said.
    const real = await reconcileRecent({ since }, syncDeps(opts()));
    expect(real).toMatchObject({ checked: 2, updated: preview.wouldCreate + preview.wouldUpdate, failed: 0 });
    expect(await subscriptionRow(ctx.a, 'sub_1')).toMatchObject({ price_id: 'price_b', quantity: 3, revision: 2 });
  });
});
