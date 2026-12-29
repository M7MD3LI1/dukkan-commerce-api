'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../src/app');
const { signToken, verifyToken, hashPassword, verifyPassword } = require('../src/auth');

let server;
let base;
let adminToken;
let customerToken;
let productId;

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML pages */ }
  return { status: res.status, json, text, headers: res.headers };
}

before(async () => {
  const { handler } = createApp({ jwtSecret: 'test-secret' });
  server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const admin = await api('POST', '/api/auth/login', {
    body: { email: 'admin@dukkan.example', password: 'Admin123!' },
  });
  adminToken = admin.json.token;

  const created = await api('POST', '/api/products', {
    token: adminToken,
    body: { name: 'Test Widget', category: 'test', priceCents: 5000, stock: 10 },
  });
  productId = created.json.product.id;
});

after(() => server.close());

test('password hashing: scrypt round-trip, wrong password rejected', () => {
  const stored = hashPassword('correct horse battery staple');
  assert.ok(stored.includes(':'));
  assert.equal(verifyPassword('correct horse battery staple', stored), true);
  assert.equal(verifyPassword('wrong password', stored), false);
  // Same password hashes differently each time (random salt).
  assert.notEqual(hashPassword('same'), hashPassword('same'));
});

test('JWT: sign/verify round-trip, tampered payload and wrong secret rejected', () => {
  const token = signToken({ sub: 'usr_1', role: 'customer' }, 'secret-a');
  const payload = verifyToken(token, 'secret-a');
  assert.equal(payload.sub, 'usr_1');
  assert.ok(payload.exp > payload.iat);

  // Tamper: escalate role in the payload without re-signing.
  const [header, , signature] = token.split('.');
  const forgedBody = Buffer.from(
    JSON.stringify({ sub: 'usr_1', role: 'admin', exp: payload.exp + 9999 })
  ).toString('base64url');
  assert.equal(verifyToken(`${header}.${forgedBody}.${signature}`, 'secret-a'), null);

  // Wrong secret, expired token, and alg confusion are all rejected.
  assert.equal(verifyToken(token, 'secret-b'), null);
  assert.equal(verifyToken(signToken({ sub: 'x' }, 'secret-a', -10), 'secret-a'), null);
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.equal(verifyToken(`${noneHeader}.${forgedBody}.`, 'secret-a'), null);
});

test('auth flow: register, duplicate email, login, me, bad credentials', async () => {
  const reg = await api('POST', '/api/auth/register', {
    body: { name: 'Sara Nabil', email: 'sara@example.com', password: 'Password123', role: 'admin' },
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.json.user.role, 'customer', 'role must never come from the request');
  customerToken = reg.json.token;

  const dup = await api('POST', '/api/auth/register', {
    body: { name: 'Sara Again', email: 'sara@example.com', password: 'Password123' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.error.code, 'CONFLICT');

  const weak = await api('POST', '/api/auth/register', {
    body: { name: 'Weak Pass', email: 'weak@example.com', password: 'short' },
  });
  assert.equal(weak.status, 400);
  assert.equal(weak.json.error.code, 'VALIDATION_ERROR');

  const login = await api('POST', '/api/auth/login', {
    body: { email: 'sara@example.com', password: 'Password123' },
  });
  assert.equal(login.status, 200);
  assert.ok(login.json.token);

  const badLogin = await api('POST', '/api/auth/login', {
    body: { email: 'sara@example.com', password: 'nope-nope' },
  });
  assert.equal(badLogin.status, 401);

  const me = await api('GET', '/api/auth/me', { token: customerToken });
  assert.equal(me.status, 200);
  assert.equal(me.json.user.email, 'sara@example.com');

  const anon = await api('GET', '/api/auth/me');
  assert.equal(anon.status, 401);
});

test('tampered JWT is rejected by the API', async () => {
  const [header, , signature] = customerToken.split('.');
  const forgedBody = Buffer.from(
    JSON.stringify({ sub: 'x', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })
  ).toString('base64url');
  const res = await api('GET', '/api/auth/me', { token: `${header}.${forgedBody}.${signature}` });
  assert.equal(res.status, 401);
});

test('RBAC: customers cannot create, update or delete products', async () => {
  const create = await api('POST', '/api/products', {
    token: customerToken,
    body: { name: 'Sneaky Product', priceCents: 100, stock: 1 },
  });
  assert.equal(create.status, 403);
  assert.equal(create.json.error.code, 'FORBIDDEN');

  const update = await api('PUT', `/api/products/${productId}`, {
    token: customerToken,
    body: { stock: 999 },
  });
  assert.equal(update.status, 403);

  const del = await api('DELETE', `/api/products/${productId}`, { token: customerToken });
  assert.equal(del.status, 403);

  const anon = await api('POST', '/api/products', {
    body: { name: 'Anon Product', priceCents: 100, stock: 1 },
  });
  assert.equal(anon.status, 401);
});

test('products: search and pagination', async () => {
  const search = await api('GET', '/api/products?search=widget');
  assert.equal(search.status, 200);
  assert.equal(search.json.total, 1);
  assert.equal(search.json.items[0].id, productId);

  const page1 = await api('GET', '/api/products?page=1&limit=3');
  assert.equal(page1.json.items.length, 3);
  assert.ok(page1.json.total >= 9);
  assert.ok(page1.json.totalPages >= 3);

  const missing = await api('GET', '/api/products/prd_doesnotexist');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');
});

test('checkout decrements stock and clears the cart', async () => {
  await api('POST', '/api/cart/items', { token: customerToken, body: { productId, quantity: 3 } });
  const cart = await api('GET', '/api/cart', { token: customerToken });
  assert.equal(cart.json.cart.totalCents, 15000);

  const order = await api('POST', '/api/orders', { token: customerToken, body: {} });
  assert.equal(order.status, 201);
  assert.equal(order.json.order.status, 'pending');
  assert.equal(order.json.order.totalCents, 15000);

  const product = await api('GET', `/api/products/${productId}`);
  assert.equal(product.json.product.stock, 7, 'stock 10 - 3 = 7');

  const emptyCart = await api('GET', '/api/cart', { token: customerToken });
  assert.equal(emptyCart.json.cart.items.length, 0);
});

test('insufficient stock rolls back: no line is decremented', async () => {
  const other = await api('POST', '/api/products', {
    token: adminToken,
    body: { name: 'Scarce Item', priceCents: 1000, stock: 2 },
  });
  const scarceId = other.json.product.id;

  // First line is satisfiable, second is not: the whole order must fail
  // and the first product's stock must be untouched.
  const res = await api('POST', '/api/orders', {
    token: customerToken,
    body: { items: [{ productId, quantity: 2 }, { productId: scarceId, quantity: 5 }] },
  });
  assert.equal(res.status, 409);
  assert.match(res.json.error.message, /Insufficient stock/);

  const product = await api('GET', `/api/products/${productId}`);
  assert.equal(product.json.product.stock, 7, 'rollback: first line not decremented');
  const scarce = await api('GET', `/api/products/${scarceId}`);
  assert.equal(scarce.json.product.stock, 2);
});

test('idempotent replay returns the original order without double-decrementing', async () => {
  const first = await api('POST', '/api/orders', {
    token: customerToken,
    headers: { 'Idempotency-Key': 'checkout-abc-123' },
    body: { items: [{ productId, quantity: 2 }] },
  });
  assert.equal(first.status, 201);

  const replay = await api('POST', '/api/orders', {
    token: customerToken,
    headers: { 'Idempotency-Key': 'checkout-abc-123' },
    body: { items: [{ productId, quantity: 2 }] },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('idempotent-replay'), 'true');
  assert.equal(replay.json.order.id, first.json.order.id);

  const product = await api('GET', `/api/products/${productId}`);
  assert.equal(product.json.product.stock, 5, 'stock decremented once: 7 - 2 = 5');

  // A different key is a genuinely new order.
  const fresh = await api('POST', '/api/orders', {
    token: customerToken,
    headers: { 'Idempotency-Key': 'checkout-def-456' },
    body: { items: [{ productId, quantity: 1 }] },
  });
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.json.order.id, first.json.order.id);
});

test('order status flow and cancel restores stock', async () => {
  const created = await api('POST', '/api/orders', {
    token: customerToken,
    body: { items: [{ productId, quantity: 2 }] },
  });
  const orderId = created.json.order.id;
  let product = await api('GET', `/api/products/${productId}`);
  assert.equal(product.json.product.stock, 2);

  // Skipping states is illegal.
  const skip = await api('PATCH', `/api/orders/${orderId}/status`, {
    token: adminToken,
    body: { status: 'delivered' },
  });
  assert.equal(skip.status, 409);

  // Customers cannot advance their own order.
  const selfAdvance = await api('PATCH', `/api/orders/${orderId}/status`, {
    token: customerToken,
    body: { status: 'paid' },
  });
  assert.equal(selfAdvance.status, 403);

  const paid = await api('PATCH', `/api/orders/${orderId}/status`, {
    token: adminToken,
    body: { status: 'paid' },
  });
  assert.equal(paid.json.order.status, 'paid');

  const cancelled = await api('POST', `/api/orders/${orderId}/cancel`, { token: customerToken });
  assert.equal(cancelled.json.order.status, 'cancelled');
  product = await api('GET', `/api/products/${productId}`);
  assert.equal(product.json.product.stock, 4, 'cancel restored 2 units: 2 + 2 = 4');

  // A cancelled order is terminal.
  const again = await api('POST', `/api/orders/${orderId}/cancel`, { token: customerToken });
  assert.equal(again.status, 409);
});

test('customers only see their own orders', async () => {
  const other = await api('POST', '/api/auth/register', {
    body: { name: 'Omar Adel', email: 'omar@example.com', password: 'Password123' },
  });
  const mine = await api('GET', '/api/orders', { token: customerToken });
  assert.ok(mine.json.total >= 3);
  const theirs = await api('GET', '/api/orders', { token: other.json.token });
  assert.equal(theirs.json.total, 0);

  const stolen = await api('GET', `/api/orders/${mine.json.items[0].id}`, {
    token: other.json.token,
  });
  assert.equal(stolen.status, 404, 'other customers orders are invisible, not forbidden');

  const adminView = await api('GET', '/api/orders', { token: adminToken });
  assert.ok(adminView.json.total >= mine.json.total);
});

test('homepage and OpenAPI document are served', async () => {
  const home = await api('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.text, /Dukkan Commerce API/);

  const spec = await api('GET', '/openapi.json');
  assert.equal(spec.status, 200);
  assert.equal(spec.json.openapi, '3.0.3');
  assert.ok(spec.json.paths['/api/orders'].post);
});
