'use strict';

const crypto = require('node:crypto');

/**
 * Password hashing and JWT (HS256) implemented directly on node:crypto.
 *
 * Passwords: scrypt with a per-user random salt. The stored value is
 * "<saltHex>:<derivedKeyHex>" so the parameters travel with the hash and
 * can be rotated later without a schema change.
 *
 * Tokens: a minimal, spec-shaped JWT implementation:
 *   base64url(header) "." base64url(payload) "." base64url(HMAC-SHA256)
 * Verification recomputes the signature and compares it with
 * crypto.timingSafeEqual, then checks the exp claim. The alg header is
 * pinned to HS256 — a token asking for any other algorithm is rejected,
 * which closes the classic alg-confusion hole.
 */

const SCRYPT_KEYLEN = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.includes(':')) return false;
  const [saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (expected.length !== SCRYPT_KEYLEN) return false;
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(derived, expected);
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signToken(payload, secret, expiresInSeconds = 60 * 60) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = { ...payload, iat: now, exp: now + expiresInSeconds };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(body))}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

/**
 * Returns the decoded payload, or null for any invalid token:
 * wrong shape, wrong alg, bad signature, malformed JSON, or expired.
 * Callers treat every failure the same way (401) so responses do not
 * leak which check failed.
 */
function verifyToken(token, secret) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerPart, payloadPart, signaturePart] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256') return null;

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest();
  let actual;
  try {
    actual = Buffer.from(signaturePart, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(actual, expected)) return null;

  if (typeof payload.exp !== 'number' || payload.exp <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  return payload;
}

module.exports = { hashPassword, verifyPassword, signToken, verifyToken };
