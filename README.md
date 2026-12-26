# @c9up/nova

> Web Push for Ream — VAPID keys, a subscription endpoint, durable storage, and the client half.

Part of **[Ream](https://github.com/C9up/ream)**. Independent and publishable: the framework is an
optional peer, so the push side works in any Node application.

## Install

```bash
pnpm add @c9up/nova
ream configure @c9up/nova
```

`configure` registers the provider, writes `config/nova.ts`, stubs the three `NOVA_VAPID_*`
variables in `.env`, drops a service worker at `public/sw.js`, adds a migration for the durable
subscription table, and registers the `nova:vapid:generate` command.

## Mint the keys

Web Push signs every message with a VAPID key pair. It is per application and stable: losing the
private key invalidates every live subscription, so the command refuses to overwrite one unless you
say so.

```bash
ream nova:vapid:generate            # writes NOVA_VAPID_* into .env
ream nova:vapid:generate --force    # replaces them — every current subscription stops working
```

Whoever can read that private key can send notifications as your application to
every one of its subscribers, so a `.env` this command creates is created `0600`
rather than left to the umask. An existing `.env` keeps the permissions the
deployment gave it; the command says so when they let someone else read it.

Outside a Ream application, mint them in code:

```ts
import { generateVapidKeys } from '@c9up/nova'

const { publicKey, privateKey } = generateVapidKeys()
```

## Configure

```ts
// config/nova.ts
import { defineConfig } from '@c9up/nova'
import env from '#start/env.js'

export default defineConfig({
  routePrefix: '/api/nova',   // POST /api/nova/subscribe is registered here
  guard: 'jwt',               // warden guard on that route; null disables it (tests only)
  vapid: {
    publicKey: env.get('NOVA_VAPID_PUBLIC_KEY'),
    privateKey: env.get('NOVA_VAPID_PRIVATE_KEY'),
    subject: env.get('NOVA_VAPID_SUBJECT'),   // mailto: or https:, identifies you to the push service
  },
})
```

The provider registers `POST {routePrefix}/subscribe`, guarded unless `guard` is `null`. Its handler
stores the browser's subscription against the authenticated user. `DELETE {routePrefix}/subscribe`
with `{ endpoint }` removes it again — only from the authenticated user; another user's endpoint
answers `404`.

Both routes read a JSON body, and ream parses one only where its body parser runs. Keep it in the
router middleware of `start/kernel.ts`, as the web starter kit does:

```ts
router.use([
  () => import('@c9up/ream/bodyparser_middleware'),
  // ...
])
```

Without it the body reads as `{}` and every subscribe answers `400 E_NOVA_INVALID_SUBSCRIPTION`.
The browser helpers send `content-type: application/json`; a client of your own has to as well.

`vapid` is only needed to SEND: the subscription endpoint works without it.

A user keeps at most `maxSubscriptionsPerUser` subscriptions (default 20): a new one past the cap
evicts that user's oldest, inside the store's own `save`, so a burst of concurrent subscribes still
ends at the cap. Put a rate limit on the route with `middleware`, so one account cannot
write subscriptions as fast as it can post:

```ts
import { throttle } from '#start/limiter.js'   // limiter.define(...) from @c9up/blackhole/limiter

export default defineConfig({
  // ...
  maxSubscriptionsPerUser: 20,
  middleware: [throttle],
})
```

## Send a notification

```ts
import push from '@c9up/nova/services/main'

// One device.
const result = await push.push(subscription, {
  title: 'Order shipped',
  body: 'Tracking number 4711',
  data: { orderId: 42 },
})

// Every device a user has subscribed.
const results = await push.pushToUser(userId, { title: 'Order shipped' })
```

`push()` resolves to `{ ok, status, endpoint }`, and to `{ ok: false, reason }` when the push service
refuses. A subscription the browser has dropped comes back as `reason: 'gone'` — and nova deletes it
from the store on the spot, reporting whether that succeeded in `cleaned`. An endpoint that cannot be
reached, does not answer in time or answers with more than 16 KiB comes back as
`reason: 'server-error'` with `status: 0`. `pushToUser()` fans out and returns one result per device:
a device that fails does not stop the others.

A payload is sent as a single encrypted record, so its JSON may not exceed 3993 bytes
(RFC 8291 §4). A larger one is not sent: it comes back as `reason: 'too-large'`, `status: 0`.
Send an identifier and let the service worker fetch the rest.

When the push service throttles (`429`) or is unavailable (`503`) and says for how long, the result
carries `retryAfter`, in seconds (capped at a day): wait at least that long before pushing to that
endpoint again, or the push service may end the subscription.

The endpoint is a URL the browser hands over, so the request is sent through the outbound client of
`@c9up/ream/http-client`: it never connects to a private, loopback or link-local address, reads at
most 16 KiB of the answer and gives up after the deadline.

An endpoint must also belong to a known push service: FCM (`fcm.googleapis.com`), Mozilla
(`push.services.mozilla.com`), WNS (`notify.windows.com`) or Apple (`push.apple.com`), each with its
subdomains. The subscribe route answers `400 E_NOVA_INVALID_SUBSCRIPTION` for anything else, and a
stored row that does not match is not sent to: it comes back as `reason: 'refused'`, `status: 0`.
The keys are checked as closely: `p256dh` must be a point on P-256 (65 bytes) and `auth` a 16-byte
secret. A stored subscription whose keys cannot be used is deleted at its next push and reported as
`reason: 'gone'`, `status: 0`.

```ts
import { DEFAULT_PUSH_SERVICES, defineConfig } from '@c9up/nova'

export default defineConfig({
  // ...
  delivery: {
    timeout: 10_000,   // ms for one push request, connection to answer (default 10 000)
    concurrency: 10,   // requests pushToUser keeps in flight at once (default 10)
    pushServices: [...DEFAULT_PUSH_SERVICES, 'push.example.net'],   // replaces the list
    allowHosts: ['localhost:4399'],   // development only: a push service on this machine
  },
})
```

Options travel per call:

```ts
await push.push(subscription, payload, {
  ttl: 3600,           // seconds the push service may hold the message
  urgency: 'high',     // very-low | low | normal | high
  topic: 'order-42',   // a later message with the same topic replaces this one
})
```

## The browser half

```ts
import { registerServiceWorker, subscribe } from '@c9up/nova/client'

await registerServiceWorker('/sw.js')
await subscribe('<NOVA_VAPID_PUBLIC_KEY>', {
  endpoint: '/api/nova/subscribe',   // where the subscription is POSTed
  headers: { Authorization: `Bearer ${token}` },
})
```

`subscribe(publicKey, options)` asks for permission, subscribes through the service worker, and
posts the result to your application. On logout, call `unsubscribe(options)` with the same options
before the session ends: it
removes the subscription from your application and drops it in the browser, so a shared or lost
device stops showing the account's notifications.

The `public/sw.js` written by `configure` displays the notification and, on click, focuses or opens
the payload's `url` — only on your own origin: a notification shown under your name must not lead
to another site, nor run a `javascript:` or `data:` URL. List other origins a click may open in its
`ALLOWED_ORIGINS`. Edit it, it is yours.

## Storage

Subscriptions live behind a `SubscriptionStore`. Which one an application uses
is named in the config, the way the other packages name a pluggable backend —
so the environment picks it, and no file changes between deployments:

```ts
// config/nova.ts
import { defineConfig, stores } from '@c9up/nova'
import env from '#start/env.js'

export default defineConfig({
  default: env.get('NOVA_STORE'),
  stores: {
    memory: stores.memory(),
    file:   stores.file({ path: 'storage/push_subscriptions.json' }),
    sql:    stores.sql({ connection: () => app.container.resolve('db') }),
    redis:  stores.redis({ connection: 'main' }),
  },
})
```

Factories are lazy: only the store actually selected is built, so naming a Redis
store in a config that runs on the file store opens no connection. A `default`
that names nothing throws — one naming a store absent from `stores`, and one
with no `stores` block at all. Falling back to memory would look like it worked
until a restart lost every subscription.

| Store | Keeps them | Use it when |
| --- | --- | --- |
| `stores.memory()` | until the process exits | tests, and a dev machine with nothing set up |
| `stores.sql({ connection })` | in the `push_subscriptions` table | you already have a database |
| `stores.redis({ connection })` | in Redis, under `nova:push:*` | you already run Redis for a cache or a queue |
| `stores.file({ path })` | in one JSON file | one process, and neither of the above |

### SQL

`configure` writes the migration that creates the table. `connection` takes the
connection, or a function answering one — which is what a config file needs,
since it is read before the application boots:

```ts
sql: stores.sql({ connection: () => app.container.resolve('db') })
```

Any connection answering `execute`, `query` and its `dialect` fits — nova does
not depend on a database package. Pass `table` if you renamed the table.

### Redis

```ts
redis: stores.redis({ connection: 'main' })
```

A `@c9up/quasar` connection name, resolved when the store is first used — nova
never imports quasar, which stays optional, and says so plainly if it is absent.
Pass a client (or a function answering one) instead to use any client that
answers `get`, `evalsha` and `script` the way ioredis does. Keys are prefixed
`nova:push`; pass `prefix` to run two applications against one database.

A client must answer EVALSHA and SCRIPT LOAD; EVAL alone is no longer enough.
Each script runs by its SHA1 and is loaded with SCRIPT LOAD the first time the
server answers NOSCRIPT: supply-chain scanners report a method call named after
EVAL as dynamic code execution, and EVALSHA avoids resending the script.

Every write is a script the server runs whole, on one key, so the per-user cap
and the owner checks hold across processes sharing the server, and a Redis
Cluster serves each script from the node holding its key. A subscription is a
string key per endpoint; a user's endpoints are a sorted set by save time. A
store written by an earlier version kept them in a plain set: it is converted
in place the first time it is touched.

Durability is the server's: a Redis with no persistence loses subscriptions on
restart. Browsers re-subscribe on their next visit, so the cost is a missed
notification rather than a broken account — but if that is not acceptable, use a
persistent Redis or the SQL store.

### A file

```ts
file: stores.file({ path: 'storage/push_subscriptions.json' })
```

Nothing to install and nothing to run. The file is written to a temporary path
and renamed over the real one, so a crash mid-write leaves the previous file
rather than a truncated one, and writes are serialised so a burst of subscribes
cannot overwrite each other.

**One process.** Two processes writing the same file overwrite each other —
nothing here takes a lock the operating system enforces. Behind a cluster,
`pm2 -i`, or several containers, use SQL or Redis.

A file it cannot parse is refused rather than treated as empty: starting from
empty would replace your subscriptions on the next subscribe, and the only
symptom would be notifications that stop arriving.

### Your own

```ts
export interface SubscriptionStore {
  save(
    userId: string,
    subscription: PushSubscription,
    options?: { maxPerUser?: number },
  ): Promise<void>
  listByUser(userId: string): Promise<PushSubscription[]>
  delete(endpoint: string): Promise<void>
  deleteForUser(userId: string, endpoint: string): Promise<boolean>
}
```

Wrap it in a factory and it is a store like any other:
`mine: () => new MySubscriptionStore()`.

Four rules matter, and all four shipped stores follow them.

`save` detaches the endpoint from its previous owner. A push endpoint is
globally unique per push service, so a browser reused across a logout/login pair
would otherwise stay attached to both accounts — and the next notification for
the old one would land on the new user's screen. It does so only when the new
owner posts the same `p256dh` and `auth` as the stored ones — the browser that
holds the subscription does; anyone who merely learned the endpoint does not —
and otherwise throws `E_NOVA_SUBSCRIPTION_CONFLICT`, which the subscribe route
answers with `409`.

`save` keeps the user under `options.maxPerUser` (default 20), evicting the
oldest, as part of the same save: concurrent saves for one user must end at the
cap, so evict by an order every caller agrees on (age, then endpoint), and never
leave the trimming to whoever called.

`deleteForUser` removes the endpoint only if that user holds it, checking and
removing in one step, and answers whether it did. The unsubscribe route calls it
rather than checking `listByUser` and then calling the global `delete`: between
the two, the browser can move to another account, whose row would go instead.

And a subscription is checked against the same rules on the way in and on the
way out: an `https` endpoint within the 768-character storage cap, an
`expirationTime` that is `null` or a whole, non-negative number of milliseconds, a `p256dh` that is a P-256 point
and an `auth` that is a 16-byte secret, both base64url. A store never writes a record it
would refuse to read, and never hands the push layer one that fails at
encryption time — where the message names neither the record nor the endpoint,
and nothing cleans it up, because cleanup runs on a 404 or a 410 from the push
service and that request was never made.

## Testing

```ts
import { FakeNova } from '@c9up/nova/testing'
import { override, useContainer } from '@c9up/helix'

useContainer(container)
const fake = new FakeNova()
override('nova.push', fake)

await orderShipped(order)

fake.assertPushed({ userId: 'user-A', title: 'Order shipped' })
fake.assertNotPushed({ title: 'Order cancelled' })
```

`override` throws outside a test and is undone when the test ends. The provider
binds the same instance under `'nova'` too (the name the token had before it
carried its package): override the name the code under test resolves.

Nothing leaves the process: `FakeNova` captures instead of sending, and answers a synthetic
`{ ok: true, status: 201 }`. It captures only — for the real fan-out semantics (one result per
device, `gone` cleanup) build a real `Nova` over a `MemorySubscriptionDriver` seeded with fixtures.

## Entry points

| Import | What it is |
| --- | --- |
| `@c9up/nova` | `Nova`, `defineConfig`, `stores`, `generateVapidKeys`, the store classes, errors |
| `@c9up/nova/provider` | the provider — routes, container bindings |
| `@c9up/nova/services/main` | the container accessor, for sending from anywhere |
| `@c9up/nova/client` | `registerServiceWorker`, `subscribe`, `unsubscribe`, `urlBase64ToUint8Array` |
| `@c9up/nova/commands` | the console commands, registered by `configure` |
| `@c9up/nova/configure` | the `configure` hook |
| `@c9up/nova/testing` | `FakeNova` |

## License

MIT
