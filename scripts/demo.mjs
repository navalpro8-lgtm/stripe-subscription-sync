// A 60-second demo of four cases that break most webhook handlers. No Stripe account, no
// Docker, no network: it starts a throwaway Postgres, applies sql/schema.sql, replays signed
// webhook deliveries against the real handler, and prints what the database ends up with.
//
//   npm ci && npm run demo
//
// Stripe is replaced by an in-memory stand-in that returns whatever subscription state the demo
// sets. Everything else (signature check, event claim, revision check, tombstone) is the real code.
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import Stripe from 'stripe';
import { createNextWebhookHandler, getEntitlement, postgresStore } from '../dist/index.js';

const SECRET = 'whsec_demo_secret';
const USER = '00000000-0000-4000-8000-00000000000a';
const T0 = 1_767_225_600;
let failures = 0;

const say = (line = '') => console.log(line);
function check(label, ok) {
  say(`  ${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (!ok) failures++;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function subscription(id, customer, status) {
  const item = {
    id: `si_${id}`,
    object: 'subscription_item',
    price: { id: 'price_pro', object: 'price', product: 'prod_pro' },
    quantity: 1,
    current_period_start: T0,
    current_period_end: T0 + 30 * 86_400,
  };
  const ended = status === 'canceled';
  return {
    id, object: 'subscription', customer, livemode: false, status,
    cancel_at_period_end: false, cancel_at: null,
    canceled_at: ended ? T0 + 86_400 : null, ended_at: ended ? T0 + 86_400 : null, trial_end: null,
    items: { object: 'list', has_more: false, data: [item] },
  };
}

let seq = 0;
const event = (type, object) => ({ id: `evt_demo_${++seq}`, object: 'event', type, created: T0, livemode: false, data: { object } });

// --- start Postgres and the real webhook handler -------------------------------------------
say('Starting a throwaway Postgres (first run can take a few seconds)...');
const port = await freePort();
const embedded = new EmbeddedPostgres({
  databaseDir: await mkdtemp(join(tmpdir(), 'sss-demo-')),
  user: 'postgres', password: 'postgres', port, persistent: false, onLog: () => {},
});
await embedded.initialise();
await embedded.start();
await embedded.createDatabase('sss_demo');
const pool = new pg.Pool({ connectionString: `postgres://postgres:postgres@127.0.0.1:${port}/sss_demo` });
await pool.query(await readFile('sql/schema.sql', 'utf8'));

const state = new Map(); // what "Stripe" currently says about each subscription
const fetches = [];
const staleReads = []; // old snapshots to serve before the current state, like a lagging Stripe read
const fakeStripe = {
  async retrieveSubscription(id) {
    fetches.push(id);
    return structuredClone(staleReads.length > 0 ? staleReads.shift() : state.get(id));
  },
};
const store = postgresStore(pool);
const stripeSdk = new Stripe('sk_test_demo_never_used');
const handler = createNextWebhookHandler({
  stripe: stripeSdk,
  webhookSecret: SECRET,
  sync: { livemode: false, store, stripe: fakeStripe, logger: { info() {}, warn() {}, error() {} } },
});

async function deliver(evt) {
  const payload = JSON.stringify(evt);
  const header = stripeSdk.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const res = await handler(new Request('http://localhost/api/stripe/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': header }, body: payload,
  }));
  return { status: res.status, outcome: (await res.json()).outcome };
}
const row = async (id) => (await pool.query('select * from public.stripe_subscriptions where subscription_id = $1', [id])).rows[0];
const link = (customer) => pool.query(
  `insert into public.stripe_customer_links (stripe_customer_id, user_id, livemode, linked_by_event) values ($1, $2, false, 'demo')`,
  [customer, USER],
);

try {
  // --- 1. The same event, twice ------------------------------------------------------------
  say('\n1. Stripe delivers the same event twice');
  await link('cus_1');
  state.set('sub_1', subscription('sub_1', 'cus_1', 'active'));
  const created = event('customer.subscription.created', { id: 'sub_1' });
  const first = await deliver(created);
  const second = await deliver(created);
  say(`  delivery 1 -> ${first.status} ${first.outcome}`);
  say(`  delivery 2 -> ${second.status} ${second.outcome}`);
  const r1 = await row('sub_1');
  check('both deliveries answered 200', first.status === 200 && second.status === 200);
  check(`row written once (revision ${r1?.revision}, Stripe fetched ${fetches.length} time)`, r1?.revision === 1 && fetches.length === 1);

  // --- 2. A late event after the subscription was cancelled --------------------------------
  say('\n2. The subscription is cancelled, then an old "active" event arrives late');
  state.set('sub_1', subscription('sub_1', 'cus_1', 'canceled'));
  const cancel = await deliver(event('customer.subscription.deleted', { id: 'sub_1' }));
  say(`  cancel event -> ${cancel.status} ${cancel.outcome}`);
  state.set('sub_1', subscription('sub_1', 'cus_1', 'active')); // the stale read a late event can produce
  const late = await deliver(event('customer.subscription.updated', { id: 'sub_1' }));
  say(`  late event -> ${late.status} ${late.outcome}`);
  const r2 = await row('sub_1');
  const access = await getEntitlement(store, USER);
  check(`row stays cancelled (status ${r2?.status}, revision ${r2?.revision})`, r2?.status === 'canceled' && r2?.revision === 2);
  check(`late event was refused (${late.outcome})`, late.outcome === 'skipped');
  check(`the user's access stays "${access}"`, access === 'none');

  // --- 3. A subscription event before the customer is linked to a user ---------------------
  say('\n3. A subscription event arrives before the checkout event that links the customer');
  state.set('sub_2', subscription('sub_2', 'cus_2', 'active'));
  const early = event('customer.subscription.created', { id: 'sub_2' });
  const tooEarly = await deliver(early);
  say(`  early event -> ${tooEarly.status} (Stripe will retry it)`);
  check('answered with an error so Stripe retries, and nothing was written', tooEarly.status === 500 && !(await row('sub_2')));
  const checkout = await deliver(event('checkout.session.completed', {
    id: 'cs_demo', object: 'checkout.session', mode: 'subscription', customer: 'cus_2', client_reference_id: USER, subscription: 'sub_2',
  }));
  say(`  checkout event -> ${checkout.status} (links the customer)`);
  const retry = await deliver(early);
  say(`  Stripe retries the early event -> ${retry.status} ${retry.outcome}`);
  const r3 = await row('sub_2');
  check(`the retry wrote the row (revision ${r3?.revision}, status ${r3?.status})`, retry.status === 200 && r3?.revision === 1);

  // --- 4. A stale read with no cancel involved ---------------------------------------------
  say('\n4. A payment recovers (past_due -> active), but the first reads from Stripe still say past_due');
  state.set('sub_3', subscription('sub_3', 'cus_1', 'past_due'));
  await deliver(event('customer.subscription.created', { id: 'sub_3' }));
  const before4 = await row('sub_3');
  state.set('sub_3', subscription('sub_3', 'cus_1', 'active'));
  staleReads.push(subscription('sub_3', 'cus_1', 'past_due'), subscription('sub_3', 'cus_1', 'past_due'));
  const fetchesBefore4 = fetches.length;
  const recovered = await deliver({
    ...event('customer.subscription.updated', { id: 'sub_3', status: 'active', cancel_at_period_end: false }),
    created: Math.floor(Date.now() / 1000), // the stale-read guard only checks recent events
    data: { object: { id: 'sub_3', status: 'active', cancel_at_period_end: false }, previous_attributes: { status: 'past_due' } },
  });
  say(`  recovery event -> ${recovered.status} ${recovered.outcome}`);
  const r4 = await row('sub_3');
  const reads4 = fetches.length - fetchesBefore4;
  check(`row was ${before4?.status}, now ${r4?.status} (revision ${r4?.revision})`, before4?.status === 'past_due' && r4?.status === 'active' && r4?.revision === 2);
  check(`the two stale reads were not written; Stripe was read ${reads4} times`, reads4 === 3);
  say('  There is no tombstone here. A handler that wrote the first read would have left an active customer on past_due.');
} finally {
  await pool.end();
  await embedded.stop();
}

say(failures === 0 ? '\nAll checks passed. The full suite is `npm run check`.' : `\n${failures} check(s) FAILED.`);
say('Ran it? Say which case you ran and whether it matched what you expected, or what was confusing:');
say('https://github.com/navalpro8-lgtm/stripe-subscription-sync/discussions');
process.exitCode = failures === 0 ? 0 : 1;
