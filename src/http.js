'use strict';

/**
 * Small HTTP helpers shared by every route.
 *
 * Every error response uses one shape, everywhere:
 *   { "error": { "code": "VALIDATION_ERROR", "message": "..." } }
 * Clients can switch on `code`; `message` is for humans.
 */

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const badRequest = (message) => new ApiError(400, 'VALIDATION_ERROR', message);
const unauthorized = (message = 'Authentication required') =>
  new ApiError(401, 'UNAUTHORIZED', message);
const forbidden = (message = 'You do not have permission to do this') =>
  new ApiError(403, 'FORBIDDEN', message);
const notFound = (message = 'Resource not found') => new ApiError(404, 'NOT_FOUND', message);
const conflict = (message) => new ApiError(409, 'CONFLICT', message);

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(res, err) {
  if (err instanceof ApiError) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
  } else {
    console.error(err);
    sendJson(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
  }
}

const MAX_BODY_BYTES = 64 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(badRequest('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(badRequest('Request body must be valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// --- Field validators: each throws a 400 with a specific message. ---

function requireString(body, field, { min = 1, max = 500 } = {}) {
  const value = body ? body[field] : undefined;
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) {
    throw badRequest(`Field "${field}" must be a string of ${min}-${max} characters`);
  }
  return value.trim();
}

function optionalString(body, field, { max = 500, fallback = '' } = {}) {
  const value = body ? body[field] : undefined;
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || value.length > max) {
    throw badRequest(`Field "${field}" must be a string of at most ${max} characters`);
  }
  return value.trim();
}

function requireInt(body, field, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = body ? body[field] : undefined;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw badRequest(`Field "${field}" must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parsePagination(searchParams) {
  const page = Math.max(1, Number.parseInt(searchParams.get('page'), 10) || 1);
  const rawLimit = Number.parseInt(searchParams.get('limit'), 10) || 20;
  const limit = Math.min(100, Math.max(1, rawLimit));
  return { page, limit };
}

module.exports = {
  ApiError,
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
};
