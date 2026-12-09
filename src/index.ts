import config from './config/env.ts';
import app from './app.ts';
import { logger } from './config/logger.ts';
import { closeDb, sql } from './db/client.ts';
import { startNotificationCron } from './jobs/notifications.cron.ts';

// Server entrypoint
const server = app.listen(config.port, () => {
  console.log(`⚙️  Server is running at port : ${config.port}`);

  sql<{ ok: number }[]>`select 1 as ok`
    .then(() => {
      console.log('✅ Database connected successfully');
      startNotificationCron();
    })
    .catch((err) => {
      console.error('❌ Database connection failed:', err);
      process.exit(1);
    });
});

// Keep connection pool warm to prevent Neon compute auto-suspend and eliminate cold starts
const keepAliveTimer = setInterval(() => {
  sql`select 1 as ok`.catch((err) => {
    logger.debug({ err }, 'Keep-alive ping failed');
  });
}, 60_000);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(keepAliveTimer);
  logger.info({ signal }, 'shutdown initiated');

  // Stop accepting new connections; existing requests get to finish.
  server.close(() => logger.info('http server closed'));

  // Close the pool. sql.end() waits for in-flight queries up to its timeout.
  await closeDb();
  logger.info('db pool closed');

  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

// trigger restart
