import type { AddressInfo } from 'node:net';
import { buildApp } from './app.js';
import { startSimulator } from './commerce/orders.js';
import { seed } from './commerce/seed.js';
import { config } from './config.js';
import { openDb } from './db/index.js';

export async function start(port = config.port, opts: { dataDir?: string; simulate?: boolean } = {}) {
  const db = await openDb();
  await seed(db, opts.dataDir ?? config.dataDir);
  let base = '';
  const app = buildApp(db, () => base);
  const server = app.listen(port);
  await new Promise<void>((ok, fail) => server.once('listening', ok).once('error', fail));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const stopSim = opts.simulate === false ? () => {} : startSimulator(db);
  return {
    db, url: base,
    async close() { stopSim(); server.closeAllConnections(); server.close(); await db.close(); },
  };
}
