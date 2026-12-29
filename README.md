# Dukkan Commerce API — دُكّان

واجهة برمجية خلفية لمتجر إلكتروني، كتبتها من الصفر بمكتبة Node.js القياسية فقط —
من غير أي مكتبات خارجية. المشروع بيغطي الحاجات اللي أي نظام تجارة حقيقي بيحتاجها:
تسجيل دخول آمن بكلمات سر مُشفّرة بـ scrypt، توكنات JWT موقّعة يدويًا بـ HMAC-SHA256،
صلاحيات حسب الدور (عميل / مدير)، سلة شراء لكل مستخدم، وإتمام شراء بيخصم من المخزون
بشكل ذرّي (يا كل الأصناف تتخصم يا ولا صنف)، مع دعم مفاتيح عدم التكرار
(Idempotency-Key) عشان إعادة إرسال نفس الطلب ما تخصمش من المخزون مرتين.
الهدف من المشروع إنه يوضّح إزاي الأجزاء دي بتشتغل من جوّه، مش بس إزاي نستخدم مكتبة جاهزة.

A commerce backend API written from scratch on the Node.js standard library —
zero dependencies, no `npm install` step. It implements the pieces a real store
backend needs: scrypt password hashing, hand-rolled HS256 JWTs, role-based
access control, per-user carts, all-or-nothing inventory checkout, and
idempotent order creation, with a hand-written OpenAPI 3.0 contract.

## Features

- **Auth** — register/login; passwords hashed with `node:crypto` scrypt and a
  per-user random salt; JWTs (HS256) signed and verified manually with
  HMAC-SHA256 and `crypto.timingSafeEqual`, with an `exp` claim and the `alg`
  header pinned to HS256.
- **RBAC** — `customer` and `admin` roles. Only admins create/update/delete
  products or advance orders; customers manage their own cart and orders.
  Registration always creates a customer — the role is never read from the
  request body.
- **Products** — CRUD plus `search`, `category`, `page`/`limit` pagination.
- **Cart** — per-user cart with add / set-quantity / remove / clear.
- **Checkout with inventory transaction semantics** — every line's stock is
  validated before anything is decremented; the commit is one synchronous
  critical section (see Design decisions), and a failure rolls stock back.
- **Idempotency** — `POST /api/orders` accepts an `Idempotency-Key` header.
  A replay returns the original order (`200` + `Idempotent-Replay: true`)
  without decrementing stock again, so client retries are safe.
- **Order lifecycle** — `pending → paid → shipped → delivered`, with
  cancellation from `pending`/`paid` restoring stock. Illegal transitions
  return `409`.
- **Consistent errors** — every failure is
  `{ "error": { "code": "...", "message": "..." } }`.
- **OpenAPI** — hand-written [`openapi.json`](openapi.json), served at
  `/openapi.json`; a small live catalogue/docs page at `/`.
- **Money as integers** — all amounts are minor units (`priceCents`,
  `totalCents`). No floating-point money anywhere.

## Architecture

```
server.js          entry point: creates the HTTP server, reads PORT / JWT_SECRET
src/app.js         routing + business rules (checkout, order transitions, RBAC)
src/auth.js        scrypt password hashing + manual HS256 JWT sign/verify
src/store.js       in-memory store (Maps) + seed data (demo users, catalogue)
src/http.js        ApiError, JSON body parsing, field validators, error shape
public/index.html  self-contained docs/catalogue page (no CDN, vanilla JS)
openapi.json       OpenAPI 3.0 contract for the main endpoints
test/api.test.js   end-to-end tests over real HTTP (node:test)
```

The app factory (`createApp`) is separate from `server.js` so tests boot the
exact same handler on an ephemeral port with a fresh store and a test secret.

## Design decisions

**Why no dependencies?** The interesting parts of a commerce backend —
password hashing, token signing, stock transactions, idempotency — are exactly
the parts frameworks hide. Building them on `node:crypto` and `node:http`
keeps every mechanism visible and auditable, and the whole service runs with
`node server.js`.

**Inventory transaction.** Checkout runs in two phases inside one synchronous
block: (1) validate every line — product exists, quantity sane, stock
sufficient — mutating nothing; (2) decrement stock and write the order.
Because Node executes JavaScript on a single thread and there is no `await`
between the check and the decrement, no concurrent request can interleave:
that block is the critical section, and overselling is impossible within one
process. A snapshot taken before phase 2 is restored if anything throws
(rollback). In a multi-process deployment the critical section would move
into the database — a transaction with row locks, or a conditional
`UPDATE ... WHERE stock >= ?` — but the validate-then-commit shape and the
rollback contract would stay the same. Duplicate product lines in one order
are merged before the stock check so quantities are validated in total.

**Idempotency.** Keys are scoped per user (`userId:key → orderId`) and stored
only after a successful checkout, so a failed attempt can be retried with the
same key. A replay short-circuits before any stock logic runs.

**Privacy of other customers' orders.** Reading someone else's order returns
`404`, not `403` — its existence is not leaked.

**In-memory store.** State lives in `Map`s behind a small module, seeded with
demo data. It resets on restart. That keeps the project runnable anywhere
with zero setup; the store module is the single seam where a real database
would slot in.

## Setup and run

Requires Node.js 18 or newer. There is nothing to install.

```bash
node server.js        # or: npm start
# Dukkan commerce API listening on http://localhost:3000
```

Environment variables:

| Variable     | Default | Notes |
|--------------|---------|-------|
| `PORT`       | `3000`  | Port to listen on |
| `JWT_SECRET` | dev default | **Set this to a long random value in any real deployment.** The built-in default exists only so the demo runs out of the box; the server prints a warning when it is used. Anyone who knows the secret can forge admin tokens. |

Seeded demo accounts (in-memory, recreated on every boot):

| Role     | Email                    | Password       |
|----------|--------------------------|----------------|
| admin    | `admin@dukkan.example`   | `Admin123!`    |
| customer | `customer@dukkan.example`| `Customer123!` |

## API

Base URL: `http://localhost:3000`. Authenticated routes take
`Authorization: Bearer <token>`. Full contract: [`openapi.json`](openapi.json)
(also served at `GET /openapi.json`); endpoint table on the home page (`GET /`).

| Method | Path | Access | Purpose |
|--------|------|--------|---------|
| POST | `/api/auth/register` | public | Create a customer account → `{user, token}` |
| POST | `/api/auth/login` | public | Log in → `{user, token}` |
| GET | `/api/auth/me` | any | Current user |
| GET | `/api/products?search=&category=&page=&limit=` | public | Search + paginate catalogue |
| GET | `/api/products/:id` | public | One product |
| POST | `/api/products` | admin | Create product |
| PUT | `/api/products/:id` | admin | Update product fields |
| DELETE | `/api/products/:id` | admin | Delete product |
| GET | `/api/cart` | customer | View own cart |
| POST | `/api/cart/items` | customer | Add `{productId, quantity}` |
| PUT | `/api/cart/items/:productId` | customer | Set quantity (`0` removes) |
| DELETE | `/api/cart/items/:productId` | customer | Remove a line |
| DELETE | `/api/cart` | customer | Clear cart |
| POST | `/api/orders` | customer | Checkout cart, or `{items:[...]}`; supports `Idempotency-Key` |
| GET | `/api/orders?page=&limit=` | owner/admin | Order history (admins see all) |
| GET | `/api/orders/:id` | owner/admin | One order |
| PATCH | `/api/orders/:id/status` | admin / owner-cancel | `{status}` transition |
| POST | `/api/orders/:id/cancel` | owner/admin | Cancel + restore stock |
| GET | `/api/health` | public | Health check |

Example session:

```bash
TOKEN=$(curl -s -X POST http://localhost:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"customer@dukkan.example","password":"Customer123!"}' \
  | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')

curl http://localhost:3000/api/products?search=coffee

curl -X POST http://localhost:3000/api/orders \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Idempotency-Key: checkout-0001' \
  -H 'Content-Type: application/json' \
  -d '{"items":[{"productId":"<id from /api/products>","quantity":2}]}'
# Re-running the same command returns the same order, stock untouched.
```

## Testing

```bash
npm test
```

Tests use `node:test` against a real HTTP server on an ephemeral port and
cover: scrypt round-trip and salt uniqueness, JWT sign/verify, tampered
payload, wrong secret, expiry and `alg: none` rejection, the full auth flow,
RBAC denial for product writes, search/pagination, checkout stock decrement
and cart clearing, insufficient-stock rollback (no line decremented),
idempotent replay (same order id, stock decremented once), order status
flow with cancel restoring stock, and per-customer order privacy.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Muhammad Ali.
