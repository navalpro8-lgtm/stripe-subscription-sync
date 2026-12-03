// Extension point 1: entitlement policy.
//
// THIS IS AN EXAMPLE POLICY. It is deliberately simple; replace it with your product's rules
// (per-product access, seat counts, ...). Its one option is an opt-in grace window for past_due:
// createExampleEntitlementPolicy({ pastDueGraceDays }).
//
// Entitlement is computed on read from the user's subscription rows. No aggregate is stored, so
// there is nothing to keep in sync and a policy change applies immediately to every user.
import type { StoredSubscription, SyncStore } from '../core/types.js';

export type EntitlementPolicy<E = Entitlement> = (subscriptions: StoredSubscription[]) => E;

export type Entitlement = 'active' | 'none';

const ACTIVE_STATUSES = new Set(['active', 'trialing']);
const DAY_MS = 86_400_000;

/** EXAMPLE: 'active' if ANY of the user's subscriptions is active or trialing, else 'none'. */
export const exampleEntitlementPolicy: EntitlementPolicy = (subscriptions) =>
  subscriptions.some((s) => ACTIVE_STATUSES.has(s.status)) ? 'active' : 'none';

/** Options for createExampleEntitlementPolicy(). */
export interface ExampleEntitlementOptions {
  /**
   * Days a past_due subscription keeps access, counted from its past_due_since. Default 0: no
   * grace, the same decisions as exampleEntitlementPolicy. A past_due row whose past_due_since is
   * null gets no grace. Every other status ignores this option.
   */
  pastDueGraceDays?: number;
  /** Clock, for tests. Default: () => new Date(). */
  now?: () => Date;
}

/** What createExampleEntitlementPolicy() returns: the same Entitlement, plus grace details. */
export interface EntitlementDetail {
  /** As exampleEntitlementPolicy, except that grace access also counts as 'active'. */
  entitlement: Entitlement;
  /** True only when access comes from the past_due grace window, e.g. to show a "card failed" banner. */
  grace: boolean;
  /** When grace access ends (ISO 8601) if grace is true, otherwise null. */
  graceEndsAt: string | null;
}

/**
 * EXAMPLE, with options: 'active' if ANY subscription is active or trialing. With
 * pastDueGraceDays > 0, also 'active' with grace: true if a subscription is past_due and its
 * past_due_since is less than pastDueGraceDays ago; graceEndsAt is the latest such end.
 * Otherwise 'none'.
 */
export function createExampleEntitlementPolicy(options: ExampleEntitlementOptions = {}): EntitlementPolicy<EntitlementDetail> {
  const days = options.pastDueGraceDays ?? 0;
  if (typeof days !== 'number' || !Number.isFinite(days) || days < 0) {
    throw new Error(`pastDueGraceDays must be a finite number >= 0, got ${String(options.pastDueGraceDays)}`);
  }
  const now = options.now ?? (() => new Date());

  return (subscriptions) => {
    if (exampleEntitlementPolicy(subscriptions) === 'active') return { entitlement: 'active', grace: false, graceEndsAt: null };

    let graceEnd: number | null = null;
    if (days > 0) {
      const t = now().getTime();
      for (const s of subscriptions) {
        if (s.status !== 'past_due' || !s.past_due_since) continue;
        const end = Date.parse(s.past_due_since) + days * DAY_MS;
        if (t < end && (graceEnd === null || end > graceEnd)) graceEnd = end; // NaN fails t < end
      }
    }
    return graceEnd === null
      ? { entitlement: 'none', grace: false, graceEndsAt: null }
      : { entitlement: 'active', grace: true, graceEndsAt: new Date(graceEnd).toISOString() };
  };
}

/** Reads the user's committed subscription rows and applies the policy. */
export async function getEntitlement<E = Entitlement>(
  store: SyncStore,
  userId: string,
  policy: EntitlementPolicy<E> = exampleEntitlementPolicy as unknown as EntitlementPolicy<E>,
): Promise<E> {
  return policy(await store.listSubscriptionsForUser(userId));
}
