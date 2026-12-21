import { request } from 'node:http';
import type { OutgoingHttpHeaders } from 'node:http';

export const testRemoteHost = 'aihub-test.example.ts.net';
export const testRemoteLogin = 'phone-user@example.com';

export interface RemoteResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export function buildServeHeaders(method: string, overrides: OutgoingHttpHeaders = {}): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = { host: testRemoteHost, 'tailscale-user-login': testRemoteLogin, 'sec-fetch-site': 'same-origin' };
  if (method === 'POST') {
    headers.origin = `https://${testRemoteHost}`;
    headers['x-aihub'] = '1';
  }

  return { ...headers, ...overrides };
}

export async function sendRemoteRequest(port: number, method: string, path: string, overrides: OutgoingHttpHeaders = {}, body?: string): Promise<RemoteResponse> {
  const headers = buildServeHeaders(method, overrides);
  for (const name of Object.keys(headers)) {
    if (headers[name] === undefined) {
      delete headers[name];
    }
  }

  if (body !== undefined) {
    headers['content-length'] = Buffer.byteLength(body);
  }

  return await new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, method, path, headers }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', chunk => chunks.push(chunk as Buffer));
      incoming.on('end', () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}
