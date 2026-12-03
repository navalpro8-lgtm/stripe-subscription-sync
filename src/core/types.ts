// Interfaces the core depends on. Everything here is injected by the app; the core imports no
// framework, database driver or Stripe SDK.
import type { ImplementedEvent } from '../config/events.js';

// ---------------------------------------------------------------- Stripe shapes we read
// Deliberately minimal and structural, so the core does not depend on a Stripe SDK version.
// Fields marked "id or expanded" may be an ID string or an expanded object with an `id`.

export type IdOrObject = string | { id: string };

export interface StripeEventLike {
  id: string;
  type: string;
  /** Stripe sets this on every event. Compared with SyncDeps.livemode. */
  livemode?: boolean;
  /** Set on Connect events (from a connected account). Those are recorded as ignored. */
  account?: string | null;
  /** Unix seconds. Used by the stale-read guard, and as the start of past_due_since. */
  created?: number;
  /** previous_attributes is used only to detect a stale read, never written. */
  data: { object: unknown; previous_attributes?: unknown };
}

export interface CheckoutSessionLike {
  mode?: string | null;
  customer?: IdOrObject | null;
  client_reference_id?: string | null;
}

/** One subscription item, stored as-is in the row's `items` jsonb. Times are unix seconds. */
export interface SnapshotItem {
  id: string;
  price_id: string;
  product_id: string;
  quantity: number | null;
  current_period_start: number;
  current_period_end: number;
}

/** What the core writes. Times are unix seconds, converted to timestamptz in SQL.
 *  price_id, product_id, quantity and the periods repeat the first item, for simple queries. */
export interface Snapshot {
  user_id: string;
  customer_id: string;
  /** The fetched subscription's Stripe mode. Must equal SyncDeps.livemode. */
  livemode: boolean;
  status: string;
  price_id: string;
  product_id: string;
  quantity: number | null;
  current_period_start: number;
  current_period_end: number;
  /** Every item on the subscription, in Stripe's order. */
  items: SnapshotItem[];
  cancel_at_period_end: boolean;
  cancel_at: number | null;
  canceled_at: number | null;
  ended_at: number | null;
  trial_end: number | null;
  /** From beginRead(): marks when the Stripe read for this snapshot started. */
  read_seq: string;
  /**
   * Unix seconds: `created` of the event that triggered this write; null when there is none
   * (reconcile runs). Not a subscription field. apply_subscription_snapshot uses it only to set
   * past_due_since when the write moves the row into past_due.
   */
  event_created: number | null;
}

/** A row of stripe_subscriptions as returned by list_user_subscriptions (timestamps as ISO strings). */
export interface StoredSubscription {
  subscription_id: string;
  user_id: string;
  customer_id: string;
  livemode: boolean;
  status: string;
  price_id: string;
  product_id: string;
  quantity: number | null;
  current_period_start: string;
  current_period_end: string;
  items: SnapshotItem[];
  cancel_at_period_end: boolean;
  cancel_at: string | null;
  canceled_at: string | null;
  ended_at: string | null;
  trial_end: string | null;
  tombstoned_at: string | null;
  /**
   * When the status last entered past_due: the `created` time of the event whose write moved it
   * there. Kept while the status stays past_due, null otherwise, and null when that write had no
   * event time (reconcile). Absent on databases without migration 0004.
   */
  past_due_since?: string | null;
  revision: number;
  read_seq: number | string;
  last_event_id: string;
  updated_at: string;
}

// ---------------------------------------------------------------- injected dependencies

/** Fetches the current subscription from Stripe. The result is parsed by toSnapshot(). */
export interface SubscriptionRetriever {
  retrieveSubscription(id: string): Promise<unknown>;
  /**
   * Optional. One page of the subscription's items after `startingAfter` (an item id), as a
   * Stripe list object (`{ data, has_more }`). Called only when the retrieved subscription's
   * embedded item list has `has_more: true`. Without it, such a subscription fails the event.
   */
  listSubscriptionItems?(subscriptionId: string, startingAfter: string): Promise<unknown>;
  /**
   * Optional, used only by reconcileCustomer(). One page of the customer's subscriptions, every
   * status, after `startingAfter` (a subscription id; absent for the first page), as a Stripe
   * list object (`{ data: [{ id, ... }], has_more }`).
   */
  listCustomerSubscriptions?(customerId: string, startingAfter?: string): Promise<unknown>;
  /**
   * Optional, used only by reconcileRecent(). One page of `customer.subscription.*` events
   * created at or after `since` (unix seconds), after `startingAfter` (an event id; absent for the
   * first page), as a Stripe list object (`{ data: [{ id, data: { object: { id } } }], has_more }`).
   */
  listSubscriptionEvents?(since: number, startingAfter?: string): Promise<unknown>;
}

export type ClaimResult = 'claimed' | 'done' | 'busy';
export type FinalStatus = 'succeeded' | 'failed' | 'skipped' | 'ignored';
export type ApplyResult = 'applied' | 'conflict' | 'claim_lost' | 'tombstoned' | 'user_mismatch' | 'mode_mismatch';

export interface ReadStart {
  /** Stored revision, 0 if there is no row. */
  revision: number;
  /** Opaque marker taken now, before the Stripe read. Passed back in the snapshot. */
  readSeq: string;
  /** The stored row already came from a Stripe read that began after this event first arrived. */
  superseded: boolean;
}
export type LinkResult = 'linked' | 'already_linked' | 'mismatch' | 'mode_mismatch' | 'claim_lost';

/** Extension point 3: persistence. The shipped adapters call the functions in sql/schema.sql. */
export interface SyncStore {
  /** claimTimeoutSeconds: a 'processing' claim older than this is taken over. */
  claimEvent(eventId: string, eventType: string, token: string, livemode: boolean, claimTimeoutSeconds: number): Promise<ClaimResult>;
  /** Returns false if the caller no longer holds the claim (nothing was changed). */
  finishEvent(eventId: string, token: string, status: FinalStatus, error: string | null): Promise<boolean>;
  /** Call immediately before the Stripe read. */
  beginRead(subscriptionId: string, eventId: string): Promise<ReadStart>;
  applySnapshot(
    subscriptionId: string,
    expectedRevision: number,
    token: string,
    eventId: string,
    snapshot: Snapshot,
  ): Promise<ApplyResult>;
  linkCustomer(customerId: string, userId: string, eventId: string, token: string, livemode: boolean): Promise<LinkResult>;
  findUserByCustomer(customerId: string): Promise<string | null>;
  listSubscriptionsForUser(userId: string): Promise<StoredSubscription[]>;
}

/** Extension point 2: how Stripe objects map to your application's user id. */
export interface UserResolver {
  /** From a verified checkout.session.completed. Return null if there is no valid user id. */
  userFromCheckoutSession(session: CheckoutSessionLike): string | null;
  /** Owner of a subscription about to be written. Throw MappingError if it cannot be resolved. */
  userForSubscription(subscription: { id: string; customerId: string }, store: SyncStore): Promise<string>;
}

/** Extension point 5: optional logger. Any subset of methods may be provided. */
export interface Logger {
  info?(message: string, fields?: Record<string, unknown>): void;
  warn?(message: string, fields?: Record<string, unknown>): void;
  error?(message: string, fields?: Record<string, unknown>): void;
}

export interface SyncDeps {
  /**
   * Required. The Stripe mode this endpoint serves: true for live mode, false for a sandbox or
   * test mode. Events and fetched subscriptions from the other mode are refused without writing
   * subscription or link state. Stripe Connect and multiple Stripe accounts are not supported.
   */
  livemode: boolean;
  store: SyncStore;
  stripe: SubscriptionRetriever;
  /** Default: defaultUserResolver (config/user-mapping.ts). */
  users?: UserResolver;
  /** Extension point 4. Default: every implemented event (config/events.ts). */
  enabledEvents?: readonly ImplementedEvent[];
  logger?: Logger;
  /**
   * Read-order shortcut. Default false. When true, an event whose subscription row already came
   * from a Stripe read that began after the event arrived ends as `skipped` without a fetch.
   *
   * ASSUMPTION: a Stripe read that starts after an event arrived reflects that event's change.
   * Stripe does not document this. If such a read returns an older state, the shortcut skips
   * the event and the row stays stale until another event for the subscription arrives (with
   * the shortcut off, the event fetches again and writes the fresh state). Turn it on only if
   * many events for one subscription arrive at once and you accept that risk; see
   * docs/SYNC_MODEL.md and tests/read-order.test.ts.
   */
  readOrderShortcut?: boolean;
  /**
   * A 'processing' claim older than this many seconds is taken over by the next delivery.
   * Default 120; an integer from 10 to 3600. Set it above the longest time one delivery can take
   * (Stripe read timeout x attempts, plus database time). See README "Choosing claimTimeoutSeconds".
   */
  claimTimeoutSeconds?: number;
}

export type Outcome = FinalStatus | 'duplicate' | 'busy' | 'claim_lost' | 'livemode_mismatch';

export interface ProcessResult {
  httpStatus: 200 | 400 | 409 | 500;
  outcome: Outcome;
}
