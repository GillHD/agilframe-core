import { once } from 'node:events';
import type { AddressInfo, Server } from 'node:net';

// The OS may assign a port that Fetch and Chromium reserve for other protocols.
// These ports can be assigned when the ephemeral range extends down to 1024.
// https://fetch.spec.whatwg.org/#port-blocking
const blockedHttpPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function isBrowserTestPort(port: number): boolean {
  return port >= 1024 && !blockedHttpPorts.has(port);
}

export async function listenForTestHttp(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const port = (server.address() as AddressInfo).port;
    if (isBrowserTestPort(port)) return port;
    await once(server.close(), 'close');
  }
  throw new Error('Could not bind a browser-compatible test HTTP port');
}
