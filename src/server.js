'use strict';

const http = require('http');
const os = require('os');
const env = require('./config/env');
const { createApp } = require('./app');
const { createSocketServer } = require('./socket');
const { start: startEventLoopMonitor, stop: stopEventLoopMonitor } = require('./utils/eventLoop');
const adminSystem = require('./services/adminSystem.service');
const settingsService = require('./services/settings.service');
const cleanupService = require('./services/cleanup.service');

let jobTimer = null;
let ephemeralTimer = null;

const app = createApp();
const server = http.createServer(app);
const io = createSocketServer(server);

app.set('io', io);

const HOST = process.env.HOST || '0.0.0.0';

function lanAddresses() {
  const found = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) found.push(entry.address);
    }
  }
  return found;
}

server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(env.port, HOST, () => {
  startEventLoopMonitor();
  settingsService.game().catch(() => {});

  if (env.runBackgroundJobs) {
    jobTimer = setInterval(() => {
      adminSystem.runDueJobs().catch((error) => {
        console.warn('[jobs]', error.message);
      });
    }, 60_000);
    jobTimer.unref?.();
    setTimeout(() => {
      adminSystem.runDueJobs().catch(() => {});
    }, 8_000).unref?.();
  } else {
    console.log('Background jobs: disabled (RUN_BACKGROUND_JOBS=false)');
  }

  // Short-lived data (private chat, world chat, expired signup reservations)
  // is removed once it is older than 24 hours. The hourly timer keeps the
  // delay small without adding load to request paths. It runs even when the
  // admin background jobs are disabled.
  const pruneEphemeral = () => {
    cleanupService
      .pruneEphemeral()
      .then((result) => {
        if (result.deletedTotal > 0) {
          console.log(
            `[cleanup] removed ${result.deletedTotal} rows older than ${result.retentionHours}h`,
            result.deleted
          );
        }
      })
      .catch((error) => console.warn('[cleanup] ephemeral prune failed:', error.message));
  };
  ephemeralTimer = setInterval(pruneEphemeral, 60 * 60 * 1000);
  ephemeralTimer.unref?.();
  setTimeout(pruneEphemeral, 15_000).unref?.();
  console.log(`TicTacArena running at ${env.siteUrl} (port ${env.port})`);
  console.log(`Listening on ${HOST}:${env.port}`);
  if (!env.isProduction && HOST === '0.0.0.0') {
    for (const address of lanAddresses()) {
      console.log(`  LAN: http://${address}:${env.port}`);
    }
  }
  console.log(`Environment: ${env.nodeEnv}`);
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[server] ${signal} received, shutting down...`);

  const force = setTimeout(() => {
    console.error('[server] Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
  force.unref();

  stopEventLoopMonitor();
  if (jobTimer) clearInterval(jobTimer);
  if (ephemeralTimer) clearInterval(ephemeralTimer);
  io.close(() => {

    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => {
      console.log('[server] Shutdown complete');
      process.exit(0);
    });
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  console.error('[server] Unhandled rejection:', reason?.stack || reason);
});

process.on('uncaughtException', (error) => {
  console.error('[server] Uncaught exception:', error);
  shutdown('uncaughtException');
});

module.exports = { app, server, io };
