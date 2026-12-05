# Changelog

All notable changes to this project are listed here. Versions follow [Semantic Versioning](https://semver.org/); before 1.0.0, a minor version may contain breaking changes.

## Unreleased

Not released; the version is still 0.2.0.

**Added**

- **Report-only reconcile: `previewReconcile` and `previewReconcileRecent`.** They fetch from Stripe, compare with the stored rows and report what a reconcile would change, field by field, without writing anything. Requested by two developers on dev.to (issue #6). A preview does not detect `owner_mismatch`.
- **Test and docs for `unlinked_customer` skips in `reconcileRecent`.** The skip leaves a failed `reconcile` row in `stripe_events` naming the customer and subscription, and no subscription row. KNOWN_LIMITATIONS.md said nothing was stored; that was wrong and is corrected, with a query to list the skips. Feedback from ontomato (dev.to).
- **`npm run demo`.** A 60-second demo: starts a throwaway Postgres and replays three bad cases (duplicate event, late event after a cancellation, subscription event before the customer link) against the real handler with an in-memory Stripe stand-in. No Stripe account or Docker. Added after asking where reviewers got stuck.
- **Opt-in grace window for `past_due` (`pastDueGraceDays`).** `createExampleEntitlementPolicy({ pastDueGraceDays })` keeps access for that many days after a subscription enters `past_due`, and returns `{ entitlement, grace, graceEndsAt }` so an app can show a "card failed" banner. The default, 0, makes the same decisions as before, and `exampleEntitlementPolicy` is unchanged. `unpaid`, `canceled` and every other status ignore the option.
- **`stripe_subscriptions.past_due_since`.** Set to the triggering event's `created` time when a write moves a row into `past_due`, kept while it stays `past_due`, cleared when it leaves. Set inside `apply_subscription_snapshot`, on the same compare-and-swap write; null when the write had no event time (reconcile runs). Existing databases run `sql/migrations/0004_past_due_since.sql` (nullable column, catalog-only, existing rows stay null; same file on Supabase). `Snapshot` gains `event_created`, and `StoredSubscription` gains an optional `past_due_since`. A custom `SyncStore` that does not call `apply_subscription_snapshot` needs the same rule to support grace.
- **`reconcileRecent({ since }, deps)`.** Lists Stripe's `customer.subscription.*` events created since a time (paged), reconciles each subscription once, and returns `checked`, `updated`, `unchanged` and `failed` counts. A row that already matches Stripe is not rewritten. Needs `events.list` on the Stripe client; `fromStripeSdk` maps it. Stripe keeps events about 30 days. Nothing schedules it; the README shows a Vercel Cron example. Feedback from Arthur (dev.to).
- **Load test scenario D.** A hot subscription and 50 others at once, as shipped and with an advisory lock that exists only in the bench script. Results in docs/LOAD_TEST.md; the comparison idea is from Sunnatulla (dev.to).

**Docs**

- KNOWN_LIMITATIONS and README: how the `past_due` grace window works and where its clock can be off; branching on decline codes noted as a possible future change, not built.
- KNOWN_LIMITATIONS: one Stripe fetch per event can hit Stripe rate limits during a bulk change; a merging queue is noted as a possible future change, not built. Pinned by a test (50 events, 50 fetches).
- README: one sentence on the revision guard near the top (feedback from Faizan, X).
- docs/WHY_NOT_A_LOCK.md: the tradeoff between compare-and-swap and a lock, with the measured numbers.
- scripts/e2e-real-stripe.mjs: an end-to-end check of `reconcileRecent` against real Stripe test mode (create, no-op, price change, cancel at period end, cancel). First run passed all 12 checks. The README's non-Vercel reconcile script was also run as written against real Stripe test mode. Issue #2.
- docs/LOAD_TEST.md and docs/WHY_NOT_A_LOCK.md: three more lock variants (a small waiter pool, a `lock_timeout`, a plain try-lock with an immediate 503) measured by Sunnatulla (dev.to) on his own setup, in response to issue #3.

## 0.2.0 (2026-11-27)

Prepared for independent evaluation. Upgrade steps: [docs/UPGRADING.md](docs/UPGRADING.md).

**Breaking**

- **Read-order shortcut is off by default.** It is now opt-in (`readOrderShortcut: true`), because it assumes a Stripe read that starts after an event arrived reflects that event. With it off, an event fetches for itself. Under contention, events that used to end as `skipped` now end as `succeeded`, or `failed` for Stripe to retry.
- **`livemode` columns and option.** A required `livemode boolean` column on `stripe_events`, `stripe_customer_links` and `stripe_subscriptions`, and a required `SyncDeps.livemode`. Upgrade in two steps, `sql/migrations/0002_v0.2.0_expand.sql` and then `0003_v0.2.0_contract.sql`, with no pause in webhook traffic. The SQL functions `claim_event` and `link_customer`, and the `SyncStore` methods `claimEvent` and `linkCustomer`, take the new arguments.

**Added**

- **Mode separation:** events, fetched subscriptions, rows and links from the other Stripe mode are refused without writing. Connect events are recorded as `ignored`.
- **Claim timeout:** `claimTimeoutSeconds`, default 120, validated.
- **Item paging:** subscription items are paged when `has_more` is set.
- **Stale-read guard:** a fresh `customer.subscription.updated` whose fetch still shows the event's own previous `status` or `cancel_at_period_end` is retried, not written.
- **Reconciliation:** `reconcileSubscription` and `reconcileCustomer`, on the same compare-and-swap path, with typed results.
- **Logging:** structured, redacted log lines, plus a correlation id on stored errors.
- **Operations:** `sql/health.sql`, and a `maxBodyBytes` limit (default 1 MiB) on the Next.js route.
- **Migrations and docs:** numbered migrations, `docs/RUNBOOK.md`, `docs/RETENTION.md`, `docs/UPGRADING.md` and `docs/OWNER_CHECKLIST.md`.
- **Tests and CI:** a packaging smoke test (`npm run smoke:pack`), a multi-process concurrency test, and a CI job for a clean clone without `DATABASE_URL`.

**Changed**

- **Conflict retries:** 8 retries (9 attempts) with exponential backoff and full jitter (25 ms doubling, capped at 1 s), instead of 5 retries with 10–50 ms jitter.
- **Upgrade:** two steps, `0002_v0.2.0_expand.sql` and then `0003_v0.2.0_contract.sql`. Neither needs a webhook pause.
- **Load test:** labelled synthetic. It reports both shortcut modes and waits for in-flight requests between scenarios.
- **Maintainer docs:** `PLAN.md` moved to `docs/maintainers/`.

## 0.1.0 (2026-11-23)

First public version.

- **Event handling:** webhook signature verification on the raw body, and event claims with stale-claim takeover. A duplicate is acknowledged only once its first delivery has finished.
- **Subscription writes:** every write comes from a fresh Stripe read, applied with compare-and-swap on a per-row `revision`. Cancellations become tombstones that later stale writes cannot undo.
- **Read-order rule:** an event whose change is already covered by a Stripe read that began after it arrived ends as `skipped`, with no extra fetch or retry.
- **Items:** every subscription item is stored in `items`.
- **Ownership:** the customer is linked to your user from `checkout.session.completed` (`client_reference_id`). A customer link or a subscription's owner never changes.
- **Entitlement:** computed on read by a replaceable example policy.
- **Database:** plain-Postgres schema and functions, plus Supabase RLS and grants.
- **Adapters:** a Next.js route handler, Postgres and Supabase stores, and a Stripe SDK adapter.
- **Example:** a Next.js + Supabase example, plus a sandbox test harness.
- **Tests:** the test suite on a real Postgres, synthetic fixtures, and a local load test.
