import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { httpFetch } from '../src/httpClient.js';

describe('httpFetch', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: '/target' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('reached-target');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('failed to bind test server');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it('does not follow a redirect response -- returns it as-is instead of chasing Location', async () => {
    const response = await httpFetch(`${baseUrl}/redirect`);
    expect(response.ok).toBe(false);
    expect(response.status).toBe(302);
    expect(response.redirected).toBe(false);
    expect(response.headers.get('location')).toBe('/target');
  });

  it('still resolves normally for a non-redirecting request', async () => {
    const response = await httpFetch(`${baseUrl}/target`);
    expect(response.ok).toBe(true);
    expect(await response.text()).toBe('reached-target');
  });
});
