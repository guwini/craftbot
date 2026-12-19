import { loadConfig } from './config.js';
import { logger } from './logger.js';
import { startStdioServer } from './mcp/server.js';
import { errorMessage } from './util/errors.js';

// stdout is reserved for MCP JSON-RPC framing. Route stray console output
// (including optional dependencies such as prismarine-viewer) to stderr.
const originalLog = console.log.bind(console);
console.log = (...args: unknown[]): void => {
  try {
    process.stderr.write(`[console] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
  } catch {
    // ignore logging failures
  }
};
console.info = console.log;
void originalLog;

async function main(): Promise<void> {
  const loaded = loadConfig();
  const { close } = await startStdioServer(loaded);
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { signal });
    try {
      await close();
    } catch (error) {
      logger.debug('Shutdown error', errorMessage(error));
    }
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', errorMessage(reason));
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', errorMessage(error));
  });
  process.stdin.on('end', () => {
    void shutdown('stdin_end');
  });
}

main().catch((error) => {
  logger.error('Craftbot failed to start', errorMessage(error));
  process.exit(1);
});
