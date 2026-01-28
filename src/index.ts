#!/usr/bin/env node
/**
 * Xdebug MCP Server
 *
 * An MCP server that provides PHP debugging capabilities through Xdebug's DBGp protocol.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig } from './config.js';
import { DbgpServer } from './dbgp/server.js';
import { SessionManager } from './session/manager.js';
import { registerAllTools, createToolsContext, ToolsContext } from './tools/index.js';
import { logger } from './utils/logger.js';
import { VSCodeSyncClient } from './sync/vscode-client.js';

async function main() {
  const config = loadConfig();

  logger.info('Starting Xdebug MCP Server...');
  logger.debug('Configuration:', config);

  // Initialize VS Code sync client
  const vscodeSyncEnabled = config.vscodeSyncPort > 0;
  const vscodeSync = new VSCodeSyncClient(config.vscodeSyncPort, vscodeSyncEnabled);

  // Initialize components
  const sessionManager = new SessionManager();
  const dbgpServer = new DbgpServer({
    host: config.dbgpHost,
    port: config.dbgpPort,
    commandTimeout: config.commandTimeout,
  });

  // Create tools context early so we can access pendingBreakpoints
  const toolsContext: ToolsContext = createToolsContext(sessionManager);

  // Handle new Xdebug connections
  dbgpServer.on('connection', async (connection) => {
    logger.info(`New Xdebug connection: ${connection.id}`);
    logger.info(`  File: ${connection.initPacket?.fileUri}`);
    logger.info(`  IDE Key: ${connection.initPacket?.ideKey}`);

    try {
      const session = await sessionManager.createSession(connection);
      logger.info(`Debug session created: ${session.id}`);

      // Notify VS Code of new session
      vscodeSync.notifySessionCreated({
        id: session.id,
        status: session.status,
        file: session.currentFile,
        line: session.currentLine,
        ideKey: session.initPacket?.ideKey,
      });

      // Apply pending breakpoints to the new session
      const pendingCount = toolsContext.pendingBreakpoints.count;
      if (pendingCount > 0) {
        logger.info(`Applying ${pendingCount} pending breakpoints to session ${session.id}...`);
        const applied = await toolsContext.pendingBreakpoints.applyToSession(session);
        logger.info(`Applied ${applied.length} breakpoints to session ${session.id}`);
      }
    } catch (error) {
      logger.error('Failed to create session:', error);
      connection.close();
    }
  });

  dbgpServer.on('error', (err) => {
    logger.error('DBGp server error:', err);
  });

  // Track session events
  sessionManager.on('sessionEnded', (sessionId) => {
    logger.info(`Session ended: ${sessionId}`);
    // Clear applied breakpoints mapping for this session
    toolsContext.pendingBreakpoints.clearSessionBreakpoints(sessionId);
    // Notify VS Code
    vscodeSync.notifySessionEnded(sessionId);
  });

  // Track session state changes
  sessionManager.on('sessionStateChange', (sessionId, state) => {
    const session = sessionManager.getSession(sessionId);
    if (session) {
      vscodeSync.notifySessionStateChange(sessionId, {
        id: sessionId,
        status: state.status,
        file: state.filename,
        line: state.lineno,
        ideKey: state.ideKey,
      });
    }
  });

  // Start DBGp server
  try {
    await dbgpServer.start();
    logger.info(`DBGp server listening on ${config.dbgpHost}:${config.dbgpPort}`);
  } catch (error) {
    logger.error('Failed to start DBGp server:', error);
    process.exit(1);
  }

  // Initialize MCP server
  const mcpServer = new McpServer({
    name: 'xdebug-mcp',
    version: '1.0.0',
  });

  // Load saved debug profiles
  try {
    await toolsContext.configManager.loadProfiles();
    logger.info('Loaded debug profiles');
  } catch {
    logger.debug('No saved debug profiles found');
  }

  // Register all debugging tools
  registerAllTools(mcpServer, toolsContext);

  // Connect MCP transport (stdio)
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
  logger.info('MCP server connected via stdio');

  // Start VS Code sync client
  if (vscodeSyncEnabled) {
    logger.info(`VS Code sync enabled on port ${config.vscodeSyncPort}`);

    // Handle incoming commands from VS Code
    vscodeSync.on('command', async (sessionId, command) => {
      const session = sessionManager.getSession(sessionId);
      if (!session) {
        vscodeSync.sendCommandResult(sessionId, command, false, 'Session not found');
        return;
      }

      try {
        let result;
        switch (command) {
          case 'continue':
            result = await session.run();
            break;
          case 'stepInto':
            result = await session.stepInto();
            break;
          case 'stepOver':
            result = await session.stepOver();
            break;
          case 'stepOut':
            result = await session.stepOut();
            break;
          case 'stop':
            session.stop();
            result = { status: 'stopped' };
            break;
        }

        const state = session.getState();
        vscodeSync.sendCommandResult(sessionId, command, true, undefined, {
          id: state.id,
          status: state.status,
          file: state.filename,
          line: state.lineno,
          ideKey: state.ideKey,
        });
      } catch (error) {
        vscodeSync.sendCommandResult(sessionId, command, false, String(error));
      }
    });

    // Handle breakpoint sync from VS Code
    vscodeSync.on('breakpointAdd', async (breakpoint) => {
      logger.debug(`VS Code added breakpoint: ${breakpoint.file}:${breakpoint.line}`);
      // Add to pending breakpoints so it applies to future sessions
      toolsContext.pendingBreakpoints.addLineBreakpoint(breakpoint.file, breakpoint.line, {
        condition: breakpoint.condition,
      });

      // Apply to active sessions
      for (const session of sessionManager.getAllSessions()) {
        try {
          await session.setLineBreakpoint(breakpoint.file, breakpoint.line, {
            condition: breakpoint.condition,
          });
        } catch (error) {
          logger.debug(`Failed to set breakpoint in session ${session.id}:`, error);
        }
      }
    });

    vscodeSync.on('breakpointRemove', async (file, line) => {
      logger.debug(`VS Code removed breakpoint: ${file}:${line}`);
      // Remove from pending breakpoints by finding matching ones
      const pending = toolsContext.pendingBreakpoints.getAllPendingBreakpoints();
      for (const bp of pending) {
        if (bp.file === file && bp.line === line) {
          toolsContext.pendingBreakpoints.removeBreakpoint(bp.id);
        }
      }

      // Remove from active sessions
      for (const session of sessionManager.getAllSessions()) {
        const breakpoints = await session.listBreakpoints();
        for (const bp of breakpoints) {
          if (bp.filename === file && bp.lineno === line && bp.id) {
            try {
              await session.removeBreakpoint(bp.id);
            } catch (error) {
              logger.debug(`Failed to remove breakpoint in session ${session.id}:`, error);
            }
          }
        }
      }
    });

    // Connect to VS Code sync server
    vscodeSync.connect();
  }

  // Graceful shutdown
  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info('Shutting down...');
    vscodeSync.disconnect();
    sessionManager.closeAllSessions();
    await dbgpServer.stop();
    process.exit(0);
  };

  // Handle various shutdown signals
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);

  // Handle stdin close (when parent process like Claude Code exits)
  process.stdin.on('close', () => {
    logger.info('stdin closed, shutting down...');
    shutdown();
  });

  process.stdin.on('end', () => {
    logger.info('stdin ended, shutting down...');
    shutdown();
  });

  // Handle uncaught errors gracefully
  process.on('uncaughtException', async (error) => {
    logger.error('Uncaught exception:', error);
    await shutdown();
  });

  process.on('unhandledRejection', async (reason) => {
    logger.error('Unhandled rejection:', reason);
    await shutdown();
  });

  // Keep the process alive
  logger.info('Xdebug MCP Server is ready');
  logger.info(`Waiting for Xdebug connections on port ${config.dbgpPort}...`);
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
