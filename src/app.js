'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashPassword, verifyPassword, signToken, verifyToken } = require('./auth');
const { createStore, newId, publicUser } = require('./store');
const {
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  sendJson,
  sendError,
  readJsonBody,
  requireString,
  optionalString,
  requireInt,
  parsePagination,
} = require('./http');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const OPENAPI_PATH = path.join(__dirname, '..', 'openapi.json');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ORDER_FLOW = {
  pending: ['paid', 'cancelled'],
  paid: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: [],
  cancelled: [],
};

/**
 * Builds the request handler. Exported separately from server.js so tests
 * can boot the exact same app on an ephemeral port with a fresh store.
 */
function createApp(options = {}) {
  const store = options.store || createStore();
  const secret = options.jwtSecret || process.env.JWT_SECRET || 'dev-only-secret-change-me';

  function authenticate(req) {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) throw unauthorized();
    const payload = verifyToken(token, secret);
    if (!payload) throw unauthorized('Invalid or expired token');
    const user = store.users.get(payload.sub);
    if (!user) throw unauthorized('Invalid or expired token');
    return user;
  }

  function requireAdmin(user) {
    if (user.role !== 'admin') throw forbidden('Admin role required');
  }

  function issueToken(user) {
    return signToken({ sub: user.id, email: user.email, role: user.role }, secret);
  }

  function cartView(userId) {
    const cart = store.carts.get(userId) || new Map();
    const items = [];
    let totalCents = 0;
    for (const [productId, quantity] of cart) {
      const product = store.products.get(productId);
      if (!product) continue;
      const lineTotalCents = product.priceCents * quantity;
      totalCents += lineTotalCents;
      items.push({
        productId,
        name: product.name,
        priceCents: product.priceCents,
        quantity,
        lineTotalCents,
      });
    }
    return { items, totalCents };
  }

  /**
   * Checkout — the inventory transaction.
   *
   * Semantics: all-or-nothing. Phase 1 validates every line (product
   * exists, quantity sane, stock sufficient) without mutating anything.
   * Phase 2 decrements stock and writes the order. Both phases run in
   * one synchronous block with no awaits in between, and Node executes
   * JavaScript on a single thread, so no other request can interleave
   * between the stock check and the decrement — that is the critical
   * section, and it is what makes overselling impossible here. If
   * anything throws mid-commit, the snapshot taken before phase 2 is
   * restored (rollback) and the error propagates.
   *
   * In a multi-process deployment this critical section would move into
   * the database (a transaction with row locks, or a conditional
   * UPDATE ... WHERE stock >= ?), but the validate-then-commit shape
   * and the rollback contract would stay exactly the same.
   */
  function checkout(user, requestedItems, idempotencyKey) {
    // Idempotent replay: return the original order, touch nothing.
    if (idempotencyKey) {
      const existingId = store.idempotencyKeys.get(`${user.id}:${idempotencyKey}`);
      if (existingId && store.orders.has(existingId)) {
        return { order: store.orders.get(existingId), replayed: true };
      }
    }

    let lines;
    if (requestedItems !== undefined) {
      if (!Array.isArray(requestedItems) || requestedItems.length === 0) {
        throw badRequest('Field "items" must be a non-empty array when provided');
      }
      lines = requestedItems.map((item, i) => {
        if (!item || typeof item.productId !== 'string') {
          throw badRequest(`items[${i}].productId is required`);
        }
        if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
          throw badRequest(`items[${i}].quantity must be an integer between 1 and 1000`);
        }
        return { productId: item.productId, quantity: item.quantity };
      });
      // Merge duplicate product lines so stock is checked once, in total.
      const merged = new Map();
      for (const line of lines) {
        merged.set(line.productId, (merged.get(line.productId) || 0) + line.quantity);
      }
      lines = [...merged.entries()].map(([productId, quantity]) => ({ productId, quantity }));
    } else {
      const cart = store.carts.get(user.id) || new Map();
      lines = [...cart.entries()].map(([productId, quantity]) => ({ productId, quantity }));
      if (lines.length === 0) throw badRequest('Cart is empty');
    }

    // Phase 1: validate everything, mutate nothing.
    const resolved = lines.map((line) => {
      const product = store.products.get(line.productId);
      if (!product) throw notFound(`Product ${line.productId} not found`);
      if (product.stock < line.quantity) {
        throw conflict(
          `Insufficient stock for "${product.name}": requested ${line.quantity}, available ${product.stock}`
        );
      }
      return { product, quantity: line.quantity };
    });

    // Phase 2: commit. Snapshot first so a failure can roll back.
    const stockSnapshot = resolved.map(({ product }) => [product, product.stock]);
    try {
      let totalCents = 0;
      const orderItems = resolved.map(({ product, quantity }) => {
        product.stock -= quantity;
        product.updatedAt = new Date().toISOString();
        const lineTotalCents = product.priceCents * quantity;
        totalCents += lineTotalCents;
        return {
          productId: product.id,
          name: product.name,
          priceCents: product.priceCents,
          quantity,
          lineTotalCents,
        };
      });

      const order = {
        id: newId('ord'),
        userId: user.id,
        items: orderItems,
        totalCents,
        status: 'pending',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.orders.set(order.id, order);
      if (idempotencyKey) {
        store.idempotencyKeys.set(`${user.id}:${idempotencyKey}`, order.id);
      }
      if (requestedItems === undefined) {
        store.carts.set(user.id, new Map());
      }
      return { order, replayed: false };
    } catch (err) {
      for (const [product, stock] of stockSnapshot) product.stock = stock;
      throw err;
    }
  }

  function transitionOrder(user, order, nextStatus) {
    if (!Object.prototype.hasOwnProperty.call(ORDER_FLOW, nextStatus)) {
      throw badRequest(`Unknown order status "${nextStatus}"`);
    }
    const isOwner = order.userId === user.id;
    if (!isOwner && user.role !== 'admin') throw notFound('Order not found');
    // Customers may cancel their own order; forward progress is admin work.
    if (nextStatus !== 'cancelled' && user.role !== 'admin') {
      throw forbidden('Only an admin can advance an order');
    }
    if (!ORDER_FLOW[order.status].includes(nextStatus)) {
      throw conflict(`Order cannot move from "${order.status}" to "${nextStatus}"`);
    }
    if (nextStatus === 'cancelled') {
      // Restore stock for every line, in the same synchronous section.
      for (const item of order.items) {
        const product = store.products.get(item.productId);
        if (product) product.stock += item.quantity;
      }
    }
    order.status = nextStatus;
    order.updatedAt = new Date().toISOString();
    return order;
  }

  const routes = [
    ['GET', /^\/$/, (req, res) => serveFile(res, path.join(PUBLIC_DIR, 'index.html'), 'text/html; charset=utf-8')],
    ['GET', /^\/openapi\.json$/, (req, res) => serveFile(res, OPENAPI_PATH, 'application/json; charset=utf-8')],
    ['GET', /^\/api\/health$/, (req, res) => sendJson(res, 200, { status: 'ok', service: 'dukkan-commerce-api' })],

    ['POST', /^\/api\/auth\/register$/, async (req, res) => {
      const body = await readJsonBody(req);
      const name = requireString(body, 'name', { min: 2, max: 80 });
      const email = requireString(body, 'email', { max: 120 }).toLowerCase();
      const password = requireString(body, 'password', { min: 8, max: 128 });
      if (!EMAIL_RE.test(email)) throw badRequest('Field "email" must be a valid email address');
      if (store.usersByEmail.has(email)) throw conflict('An account with this email already exists');
      // Role is never taken from the request: self-registration is always
      // a customer. Admins are seeded / provisioned out of band.
      const user = {
        id: newId('usr'),
        name,
        email,
        passwordHash: hashPassword(password),
        role: 'customer',
        createdAt: new Date().toISOString(),
      };
      store.users.set(user.id, user);
      store.usersByEmail.set(email, user.id);
      store.carts.set(user.id, new Map());
      sendJson(res, 201, { user: publicUser(user), token: issueToken(user) });
    }],

    ['POST', /^\/api\/auth\/login$/, async (req, res) => {
      const body = await readJsonBody(req);
      const email = requireString(body, 'email', { max: 120 }).toLowerCase();
      const password = requireString(body, 'password', { max: 128 });
      const userId = store.usersByEmail.get(email);
      const user = userId ? store.users.get(userId) : null;
      // One generic message for unknown email and wrong password alike.
      if (!user || !verifyPassword(password, user.passwordHash)) {
        throw unauthorized('Invalid email or password');
      }
      sendJson(res, 200, { user: publicUser(user), token: issueToken(user) });
    }],

    ['GET', /^\/api\/auth\/me$/, (req, res) => {
      const user = authenticate(req);
      sendJson(res, 200, { user: publicUser(user) });
    }],

    ['GET', /^\/api\/products$/, (req, res, params, url) => {
      const { page, limit } = parsePagination(url.searchParams);
      const search = (url.searchParams.get('search') || '').toLowerCase();
      const category = (url.searchParams.get('category') || '').toLowerCase();
      let items = [...store.products.values()];
      if (search) {
        items = items.filter(
          (p) => p.name.toLowerCase().includes(search) || p.description.toLowerCase().includes(search)
        );
      }
      if (category) items = items.filter((p) => p.category.toLowerCase() === category);
      items.sort((a, b) => a.name.localeCompare(b.name));
      const total = items.length;
      const start = (page - 1) * limit;
      sendJson(res, 200, {
        items: items.slice(start, start + limit),
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    }],

    ['GET', /^\/api\/products\/([^/]+)$/, (req, res, [id]) => {
      const product = store.products.get(decodeURIComponent(id));
      if (!product) throw notFound('Product not found');
      sendJson(res, 200, { product });
    }],

    ['POST', /^\/api\/products$/, async (req, res) => {
      const user = authenticate(req);
      requireAdmin(user);
      const body = await readJsonBody(req);
      const product = {
        id: newId('prd'),
        name: requireString(body, 'name', { min: 2, max: 120 }),
        category: optionalString(body, 'category', { max: 60, fallback: 'general' }),
        description: optionalString(body, 'description', { max: 1000 }),
        priceCents: requireInt(body, 'priceCents', { min: 0, max: 100000000 }),
        stock: requireInt(body, 'stock', { min: 0, max: 1000000 }),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      store.products.set(product.id, product);
      sendJson(res, 201, { product });
    }],

    ['PUT', /^\/api\/products\/([^/]+)$/, async (req, res, [id]) => {
      const user = authenticate(req);
      requireAdmin(user);
      const product = store.products.get(decodeURIComponent(id));
      if (!product) throw notFound('Product not found');
      const body = await readJsonBody(req);
      if (body.name !== undefined) product.name = requireString(body, 'name', { min: 2, max: 120 });
      if (body.category !== undefined) product.category = optionalString(body, 'category', { max: 60 });
      if (body.description !== undefined) product.description = optionalString(body, 'description', { max: 1000 });
      if (body.priceCents !== undefined) product.priceCents = requireInt(body, 'priceCents', { min: 0, max: 100000000 });
      if (body.stock !== undefined) product.stock = requireInt(body, 'stock', { min: 0, max: 1000000 });
      product.updatedAt = new Date().toISOString();
      sendJson(res, 200, { product });
    }],

    ['DELETE', /^\/api\/products\/([^/]+)$/, (req, res, [id]) => {
      const user = authenticate(req);
      requireAdmin(user);
      const productId = decodeURIComponent(id);
      if (!store.products.delete(productId)) throw notFound('Product not found');
      sendJson(res, 200, { deleted: true, id: productId });
    }],

    ['GET', /^\/api\/cart$/, (req, res) => {
      const user = authenticate(req);
      sendJson(res, 200, { cart: cartView(user.id) });
    }],

    ['POST', /^\/api\/cart\/items$/, async (req, res) => {
      const user = authenticate(req);
      const body = await readJsonBody(req);
      const productId = requireString(body, 'productId', { max: 80 });
      const quantity = requireInt(body, 'quantity', { min: 1, max: 1000 });
      if (!store.products.has(productId)) throw notFound('Product not found');
      const cart = store.carts.get(user.id) || new Map();
      cart.set(productId, (cart.get(productId) || 0) + quantity);
      store.carts.set(user.id, cart);
      sendJson(res, 200, { cart: cartView(user.id) });
    }],

    ['PUT', /^\/api\/cart\/items\/([^/]+)$/, async (req, res, [id]) => {
      const user = authenticate(req);
      const body = await readJsonBody(req);
      const quantity = requireInt(body, 'quantity', { min: 0, max: 1000 });
      const productId = decodeURIComponent(id);
      const cart = store.carts.get(user.id) || new Map();
      if (quantity === 0) cart.delete(productId);
      else {
        if (!store.products.has(productId)) throw notFound('Product not found');
        cart.set(productId, quantity);
      }
      store.carts.set(user.id, cart);
      sendJson(res, 200, { cart: cartView(user.id) });
    }],

    ['DELETE', /^\/api\/cart\/items\/([^/]+)$/, (req, res, [id]) => {
      const user = authenticate(req);
      const cart = store.carts.get(user.id) || new Map();
      cart.delete(decodeURIComponent(id));
      store.carts.set(user.id, cart);
      sendJson(res, 200, { cart: cartView(user.id) });
    }],

    ['DELETE', /^\/api\/cart$/, (req, res) => {
      const user = authenticate(req);
      store.carts.set(user.id, new Map());
      sendJson(res, 200, { cart: cartView(user.id) });
    }],

    ['POST', /^\/api\/orders$/, async (req, res) => {
      const user = authenticate(req);
      const body = await readJsonBody(req);
      const idempotencyKey = req.headers['idempotency-key'];
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length > 200)) {
        throw badRequest('Idempotency-Key header is too long');
      }
      const { order, replayed } = checkout(user, body.items, idempotencyKey || null);
      sendJson(
        res,
        replayed ? 200 : 201,
        { order },
        replayed ? { 'Idempotent-Replay': 'true' } : {}
      );
    }],

    ['GET', /^\/api\/orders$/, (req, res, params, url) => {
      const user = authenticate(req);
      const { page, limit } = parsePagination(url.searchParams);
      let items = [...store.orders.values()];
      if (user.role !== 'admin') items = items.filter((o) => o.userId === user.id);
      items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const total = items.length;
      const start = (page - 1) * limit;
      sendJson(res, 200, { items: items.slice(start, start + limit), page, limit, total });
    }],

    ['GET', /^\/api\/orders\/([^/]+)$/, (req, res, [id]) => {
      const user = authenticate(req);
      const order = store.orders.get(decodeURIComponent(id));
      // Other customers' orders answer 404, not 403: existence is private.
      if (!order || (order.userId !== user.id && user.role !== 'admin')) {
        throw notFound('Order not found');
      }
      sendJson(res, 200, { order });
    }],

    ['PATCH', /^\/api\/orders\/([^/]+)\/status$/, async (req, res, [id]) => {
      const user = authenticate(req);
      const order = store.orders.get(decodeURIComponent(id));
      if (!order) throw notFound('Order not found');
      const body = await readJsonBody(req);
      const status = requireString(body, 'status', { max: 30 });
      sendJson(res, 200, { order: transitionOrder(user, order, status) });
    }],

    ['POST', /^\/api\/orders\/([^/]+)\/cancel$/, (req, res, [id]) => {
      const user = authenticate(req);
      const order = store.orders.get(decodeURIComponent(id));
      if (!order) throw notFound('Order not found');
      sendJson(res, 200, { order: transitionOrder(user, order, 'cancelled') });
    }],
  ];

  function serveFile(res, filePath, contentType) {
    fs.readFile(filePath, (err, data) => {
      if (err) return sendError(res, notFound('Page not found'));
      res.writeHead(200, { 'Content-Type': contentType, 'Content-Length': data.length });
      res.end(data);
    });
  }

  async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      for (const [method, pattern, fn] of routes) {
        if (req.method !== method) continue;
        const match = url.pathname.match(pattern);
        if (match) {
          await fn(req, res, match.slice(1), url);
          return;
        }
      }
      throw notFound('Route not found');
    } catch (err) {
      if (!res.headersSent) sendError(res, err);
      else res.end();
    }
  }

  return { handler, store };
}

module.exports = { createApp, ORDER_FLOW };
