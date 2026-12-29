'use strict';

const http = require('node:http');
const { createApp } = require('./src/app');

const port = Number(process.env.PORT) || 3000;

if (!process.env.JWT_SECRET) {
  console.warn(
    'WARNING: JWT_SECRET is not set, using the built-in development secret. ' +
      'Set JWT_SECRET to a long random value before deploying anywhere real.'
  );
}

const { handler } = createApp();
const server = http.createServer(handler);

server.listen(port, () => {
  console.log(`Dukkan commerce API listening on http://localhost:${port}`);
  console.log('Demo admin:    admin@dukkan.example / Admin123!');
  console.log('Demo customer: customer@dukkan.example / Customer123!');
});
