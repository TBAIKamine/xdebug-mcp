/**
 * VS Code Sync Client
 *
 * WebSocket client that connects to the VS Code Xdebug MCP Sync extension
 * to enable bidirectional synchronization of breakpoints and session state.
 */

import { EventEmitter } from 'events';
import { WebSocket } from 'ws';
import { logger } from '../utils/logger.js';

// ============================================================================
// Protocol Types (should match xdebug-mcp-sync/src/protocol.ts)
// ============================================================================

interface SyncMessage {
  type: string;
  timestamp: number;
}

interface SessionInfo {
  id: string;
  status: 'starting' | 'running' | 'break' | 'stopped' | 'stopping';
  file?: string;
  line?: number;
  ideKey?: string;
  appId?: string;
}

interface BreakpointInfo {
  id?: string;
  file: string;
  line: number;
  condition?: string;
  hitCondition?: string;
  logMessage?: string;
  enabled: boolean;
}

type ExecutionCommand = 'continue' | 'stepInto' | 'stepOver' | 'stepOut' | 'stop';

interface ExecutionCommandMessage extends SyncMessage {
  type: 'command:execute';
  sessionId: string;
  command: ExecutionCommand;
  source: 'vscode' | 'mcp';
}

interface BreakpointAddMessage extends SyncMessage {
  type: 'breakpoint:add';
  breakpoint: BreakpointInfo;
  source: 'vscode' | 'mcp';
}

interface BreakpointRemoveMessage extends SyncMessage {
  type: 'breakpoint:remove';
  file: string;
  line: number;
  source: 'vscode' | 'mcp';
}

// ============================================================================
// Helper
// ============================================================================

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function createMessage<T extends SyncMessage>(partial: any): T {
  return {
    ...partial,
    timestamp: Date.now(),
  } as T;
}

// ============================================================================
// Events Interface
// ============================================================================

export interface VSCodeSyncEvents {
  connected: () => void;
  disconnected: () => void;
  error: (error: Error) => void;
  breakpointAdd: (breakpoint: BreakpointInfo) => void;
  breakpointRemove: (file: string, line: number) => void;
  command: (sessionId: string, command: ExecutionCommand) => void;
}

export declare interface VSCodeSyncClient {
  on<K extends keyof VSCodeSyncEvents>(event: K, listener: VSCodeSyncEvents[K]): this;
  emit<K extends keyof VSCodeSyncEvents>(event: K, ...args: Parameters<VSCodeSyncEvents[K]>): boolean;
}

// ============================================================================
// Client Class
// ============================================================================

export class VSCodeSyncClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts: number = 0;
  private maxReconnectAttempts: number = 10;
  private reconnectDelay: number = 3000;
  private enabled: boolean;
  private pingInterval: NodeJS.Timeout | null = null;

  constructor(port: number, enabled: boolean = true) {
    super();
    this.url = `ws://localhost:${port}`;
    this.enabled = enabled;
  }

  /**
   * Connect to the VS Code sync server
   */
  connect(): void {
    if (!this.enabled) {
      logger.debug('[VSCode Sync] Sync disabled, not connecting');
      return;
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      logger.debug('[VSCode Sync] Already connected');
      return;
    }

    logger.info(`[VSCode Sync] Connecting to ${this.url}...`);

    try {
      this.ws = new WebSocket(this.url);

      this.ws.on('open', () => {
        logger.info('[VSCode Sync] Connected to VS Code');
        this.reconnectAttempts = 0;

        // Send hello message
        this.send(createMessage({
          type: 'hello',
          name: 'xdebug-mcp',
          version: '1.0.0',
        }));

        // Start ping interval
        this.pingInterval = setInterval(() => {
          if (this.isConnected()) {
            this.send(createMessage({ type: 'pong' }));
          }
        }, 30000);

        this.emit('connected');
      });

      this.ws.on('message', (data) => {
        this.handleMessage(data.toString());
      });

      this.ws.on('close', () => {
        logger.info('[VSCode Sync] Disconnected from VS Code');
        this.cleanup();
        this.emit('disconnected');
        this.scheduleReconnect();
      });

      this.ws.on('error', (error) => {
        logger.debug(`[VSCode Sync] Connection error: ${error.message}`);
        this.emit('error', error);
      });
    } catch (error) {
      logger.debug(`[VSCode Sync] Failed to connect: ${error}`);
      this.scheduleReconnect();
    }
  }

  /**
   * Disconnect from the sync server
   */
  disconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.cleanup();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Check if connected
   */
  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * Send a message to VS Code
   */
  send(message: SyncMessage): boolean {
    if (!this.isConnected()) {
      return false;
    }

    try {
      this.ws!.send(JSON.stringify(message));
      return true;
    } catch (error) {
      logger.error('[VSCode Sync] Failed to send message:', error);
      return false;
    }
  }

  // ==========================================================================
  // Session Notifications
  // ==========================================================================

  /**
   * Notify VS Code that a session was created
   */
  notifySessionCreated(session: SessionInfo): boolean {
    return this.send(createMessage({
      type: 'session:created',
      session,
    }));
  }

  /**
   * Notify VS Code that a session ended
   */
  notifySessionEnded(sessionId: string): boolean {
    return this.send(createMessage({
      type: 'session:ended',
      sessionId,
    }));
  }

  /**
   * Notify VS Code of session state change
   */
  notifySessionStateChange(sessionId: string, state: SessionInfo): boolean {
    return this.send(createMessage({
      type: 'session:stateChange',
      sessionId,
      state,
    }));
  }

  /**
   * Send session list to VS Code
   */
  sendSessionList(sessions: SessionInfo[], activeSessionId: string | null): boolean {
    return this.send(createMessage({
      type: 'session:list',
      sessions,
      activeSessionId,
    }));
  }

  // ==========================================================================
  // Breakpoint Notifications
  // ==========================================================================

  /**
   * Notify VS Code that a breakpoint was added
   */
  notifyBreakpointAdd(breakpoint: BreakpointInfo): boolean {
    return this.send(createMessage<BreakpointAddMessage>({
      type: 'breakpoint:add',
      breakpoint,
      source: 'mcp',
    }));
  }

  /**
   * Notify VS Code that a breakpoint was removed
   */
  notifyBreakpointRemove(file: string, line: number): boolean {
    return this.send(createMessage<BreakpointRemoveMessage>({
      type: 'breakpoint:remove',
      file,
      line,
      source: 'mcp',
    }));
  }

  /**
   * Send breakpoint list to VS Code
   */
  sendBreakpointList(breakpoints: BreakpointInfo[]): boolean {
    return this.send(createMessage({
      type: 'breakpoint:list',
      breakpoints,
    }));
  }

  // ==========================================================================
  // Command Results
  // ==========================================================================

  /**
   * Send command result to VS Code
   */
  sendCommandResult(
    sessionId: string,
    command: ExecutionCommand,
    success: boolean,
    error?: string,
    newState?: SessionInfo
  ): boolean {
    return this.send(createMessage({
      type: 'command:result',
      sessionId,
      command,
      success,
      error,
      newState,
    }));
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  private cleanup(): void {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.enabled) {
      return;
    }

    if (this.reconnectTimer) {
      return;
    }

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      logger.debug('[VSCode Sync] Max reconnect attempts reached, giving up');
      return;
    }

    this.reconnectAttempts++;
    const delay = this.reconnectDelay * Math.min(this.reconnectAttempts, 5);

    logger.debug(`[VSCode Sync] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private handleMessage(data: string): void {
    try {
      const message = JSON.parse(data) as SyncMessage;

      switch (message.type) {
        case 'connection:ack':
          logger.debug('[VSCode Sync] Connection acknowledged');
          break;

        case 'ping':
          this.send(createMessage({ type: 'pong' }));
          break;

        case 'breakpoint:add': {
          const bpAdd = message as BreakpointAddMessage;
          if (bpAdd.source === 'vscode') {
            this.emit('breakpointAdd', bpAdd.breakpoint);
          }
          break;
        }

        case 'breakpoint:remove': {
          const bpRemove = message as BreakpointRemoveMessage;
          if (bpRemove.source === 'vscode') {
            this.emit('breakpointRemove', bpRemove.file, bpRemove.line);
          }
          break;
        }

        case 'breakpoint:syncRequest':
          // VS Code is requesting our breakpoint list
          // This will be handled by the integration in index.ts
          logger.debug('[VSCode Sync] Breakpoint sync requested');
          break;

        case 'command:execute': {
          const cmd = message as ExecutionCommandMessage;
          if (cmd.source === 'vscode') {
            this.emit('command', cmd.sessionId, cmd.command);
          }
          break;
        }

        default:
          logger.debug(`[VSCode Sync] Unknown message type: ${message.type}`);
      }
    } catch (error) {
      logger.error('[VSCode Sync] Failed to parse message:', error);
    }
  }
}
