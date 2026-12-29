'use strict';

const crypto = require('node:crypto');
const { hashPassword } = require('./auth');

/**
 * In-memory data store.
 *
 * Everything lives in Maps keyed by id, with a secondary index on user
 * email. The store is deliberately dumb: it holds state and seed data,
 * while the HTTP layer owns validation and business rules. Swapping this
 * module for a real database later only means re-implementing these Maps
 * behind the same shapes.
 *
 * Money is stored as integer minor units (priceCents / totalCents).
 * Floating-point prices are how rounding bugs are born.
 */

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function createStore() {
  const store = {
    users: new Map(), // id -> user
    usersByEmail: new Map(), // email -> id
    products: new Map(), // id -> product
    carts: new Map(), // userId -> Map(productId -> quantity)
    orders: new Map(), // id -> order
    idempotencyKeys: new Map(), // `${userId}:${key}` -> orderId
  };
  seed(store);
  return store;
}

function seed(store) {
  const admin = {
    id: newId('usr'),
    name: 'Dukkan Admin',
    email: 'admin@dukkan.example',
    passwordHash: hashPassword('Admin123!'),
    role: 'admin',
    createdAt: new Date().toISOString(),
  };
  const customer = {
    id: newId('usr'),
    name: 'Demo Customer',
    email: 'customer@dukkan.example',
    passwordHash: hashPassword('Customer123!'),
    role: 'customer',
    createdAt: new Date().toISOString(),
  };
  for (const user of [admin, customer]) {
    store.users.set(user.id, user);
    store.usersByEmail.set(user.email, user.id);
    store.carts.set(user.id, new Map());
  }

  const products = [
    { name: 'Arabic Coffee Beans 500g', category: 'grocery', priceCents: 34900, stock: 40, description: 'Single-origin beans, medium roast.' },
    { name: 'Handwoven Cotton Scarf', category: 'textiles', priceCents: 25900, stock: 15, description: 'Loom-woven in natural cotton yarn.' },
    { name: 'Brass Desk Lamp', category: 'home', priceCents: 89900, stock: 8, description: 'Warm LED, brushed brass finish.' },
    { name: 'Ceramic Dinner Set (12 pc)', category: 'home', priceCents: 124900, stock: 5, description: 'Stoneware, dishwasher safe.' },
    { name: 'Wireless Mechanical Keyboard', category: 'electronics', priceCents: 219900, stock: 12, description: 'Hot-swappable switches, Arabic/English legends.' },
    { name: 'Noise-Cancelling Headphones', category: 'electronics', priceCents: 329900, stock: 3, description: 'Over-ear, 40h battery.' },
    { name: 'Date Syrup 750ml', category: 'grocery', priceCents: 9900, stock: 60, description: 'No added sugar.' },
    { name: 'Leather Notebook A5', category: 'stationery', priceCents: 17900, stock: 25, description: 'Refillable, dotted pages.' },
  ];
  for (const p of products) {
    const product = {
      id: newId('prd'),
      ...p,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.products.set(product.id, product);
  }
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, createdAt: user.createdAt };
}

module.exports = { createStore, newId, publicUser };
