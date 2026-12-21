import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { startOfflineSweeper } from "./modules/riders/offlineSweeper.js";

const config = loadConfig(process.env);
const app = await buildApp(config);

// The sweeper reuses the app's Postgres pool and Redis client. Its timer is
// unref'd, so it never keeps the process alive on its own.
const stopOfflineSweeper = startOfflineSweeper({
  redis: app.redis,
  db: app.db,
  onError: (error) => app.log.error({ err: error }, "offline sweeper failed"),
});

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopOfflineSweeper();
  app.log.info({ signal }, "shutting down");

  try {
    // Closes the Postgres pool and the Redis client through the onClose hook.
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void shutdown(signal));
}

try {
  await app.listen({ port: config.port, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  stopOfflineSweeper();
  process.exit(1);
}
