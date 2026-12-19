/**
 * ECOUNT MCP Server (수정판)
 *
 * 계정마다 EcountClient를 하나씩 만들고, 로그인은 처음 쓸 때 한다
 * (시작할 때 모든 계정에 한꺼번에 로그인하지 않는다: 로그인은 10분에 1번).
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { MultiAccountConfig } from './types/config.js';
import { EcountClient } from './client/ecount-client.js';
import { registerTools } from './tools/register.js';
import { getLogger, createLogger, setLogger } from './utils/logger.js';
import { AuditLog, PendingStore } from './guard/pending.js';

interface ServerOptions {
  config: MultiAccountConfig;
  name?: string;
  version?: string;
}

export async function createServer(options: ServerOptions): Promise<McpServer> {
  const { config, name = 'ecount-mcp-guarded', version = '0.1.0' } = options;

  const logger = createLogger({
    enabled: true,
    minLevel: config.debug ? 'debug' : 'info',
  });
  setLogger(logger);

  logger.info('Creating ECOUNT MCP server', {
    name,
    version,
    mode: config.mode,
    server: config.useTestServer ? 'test' : 'prod',
    accounts: config.accounts.map((a) => a.code),
  });

  const server = new McpServer({ name, version });

  const clients = new Map<string, EcountClient>();
  for (const acc of config.accounts) {
    clients.set(acc.code, new EcountClient(acc.config));
  }

  registerTools(server, {
    clients,
    mode: config.mode,
    useTestServer: config.useTestServer,
    pending: new PendingStore(config.pendingTtlMs),
    audit: new AuditLog(config.stateDir, config.useTestServer ? 'test' : 'prod'),
    version,
    rules: config.rules,
  });

  return server;
}

export async function runServer(options: ServerOptions): Promise<void> {
  const server = await createServer(options);
  const logger = getLogger();

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info('ECOUNT MCP server running on stdio');

  const shutdown = async () => {
    logger.info('Shutting down server...');
    await server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('uncaughtException', (error) => logger.error('Uncaught exception', error));
  process.on('unhandledRejection', (reason) => logger.error('Unhandled rejection', reason));
}
