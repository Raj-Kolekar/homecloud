import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { Docker } from './docker.ts';
import { HostStore } from './hoststore.ts';

const config = loadConfig();
const db = openDb(config.dataDir);
const app = buildApp({ config, db, store: new HostStore(), docker: new Docker(config.dockerUrl) });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    app.log.info({ sig }, 'shutting down');
    app.netReconciler.stop();
    void app.close().then(() => { db.close(); process.exit(0); });
  });
}

await app.listen({ port: config.port, host: config.host });
app.netReconciler.start(5000);
