/**
 * Client Proxy for Connection Pool
 * 
 * This proxy wraps the connection pool and provides the same interface as an hprose client,
 * but automatically manages connections from the pool.
 */

import type { UploadDeadline } from './uploadDeadline'
import type ConnectionPoolManager from './connectionPool';

/** Keeps transport timeout details in the console and the UI message localized. */
export class PoolTimeoutError extends Error {
  readonly isTimeout = true as const
  constructor(method: string, ip: string, ms: number) {
    super(`[clientProxy] ${method} to ${ip} timed out after ${ms}ms`)
    this.name = 'PoolTimeoutError'
  }
}

// Type for the connection pool interface that matches what lapi.connectionPool provides
export type ConnectionPoolInterface = Pick<ConnectionPoolManager, 'getConnection' | 'releaseConnection' | 'getStats' | 'clearAll'>;

/**
 * Creates a proxy client that automatically uses the connection pool
 * @param ip The IP address to connect to
 * @param connectionPool The connection pool manager
 * @returns A proxy object that mimics an hprose client
 */
export function createPooledClient(ip: string, connectionPool: ConnectionPoolInterface, deadline?: UploadDeadline): any {
  // Store custom timeout if set (default 15s — matches follow / get_user expectations on slow links)
  let customTimeout = 15000;
  
  // Create a proxy that intercepts all method calls
  const proxy = new Proxy({}, {
    get(target, prop, receiver) {
      // Special properties that should be handled directly
      if (prop === 'timeout') {
        // Return the stored timeout value
        return customTimeout;
      }
      
      if (prop === 'ip') {
        return ip;
      }
      
      if (prop === 'isPooledClient') {
        return true;
      }
      
      // Ignore Vue/JavaScript internal properties that shouldn't trigger connection
      const ignoredProps = [
        'toJSON', 'toString', 'valueOf', 'constructor', 'prototype',
        '__proto__', '__v_isRef', '__v_isReadonly', '__v_isReactive',
        '__v_skip', 'then', 'catch', 'finally', Symbol.toStringTag,
        Symbol.iterator, Symbol.asyncIterator, Symbol.hasInstance
      ];
      
      if (ignoredProps.includes(prop as any) || typeof prop === 'symbol') {
        return undefined;
      }
      
      // Return a wrapper function that will acquire connection only when called
      // This prevents acquiring connections on property access
      return function(...args: any[]) {
        // Return a promise that handles the connection lifecycle
        return (async () => {
          let client;
          try {
            deadline?.remaining();
            client = await connectionPool.getConnection(ip);

            // CRITICAL: Apply custom timeout to the real client before calling method
            const timeout = deadline ? Math.min(customTimeout, deadline.remaining()) : customTimeout;
            (client as any).timeout = timeout;

            // Get the method from the actual client
            const method = (client as any)[prop];
            if (typeof method === 'function') {
              // Hprose enforces client.timeout and closes its WebSocket before
              // rejecting a timed-out call. Await that cleanup before releasing
              // the connection: a separate timer can release it early, allowing
              // the next RPC to reuse a socket Hprose is still about to close.
              try {
                return await method.apply(client, args);
              } catch (error) {
                // Preserve the timeout flag consumed by the editor and alerts,
                // but only after Hprose has settled the underlying call.
                if (error instanceof (window as any).TimeoutError) {
                  throw new PoolTimeoutError(String(prop), ip, timeout);
                }
                throw error;
              }
            }
            // If it's a property, return it
            return method;
          } finally {
            // Always release the connection
            if (client) {
              connectionPool.releaseConnection(ip, client);
            }
          }
        })();
      };
    },
    
    set(target, prop, value, receiver) {
      // Allow setting timeout
      if (prop === 'timeout') {
        // Store the timeout to be applied to real clients
        customTimeout = value;
        return true;
      }
      return false;
    }
  });
  
  return proxy;
}

/**
 * Execute a client method with automatic connection management
 * Useful for one-off calls where you don't need to maintain a client reference
 * 
 * @param ip The IP address to connect to
 * @param connectionPool The connection pool manager
 * @param methodName The name of the method to call
 * @param args Arguments to pass to the method
 * @returns The result of the method call
 */
export async function executeWithPool(
  ip: string,
  connectionPool: ConnectionPoolInterface,
  methodName: string,
  ...args: any[]
): Promise<any> {
  const client = await connectionPool.getConnection(ip);
  try {
    const method = (client as any)[methodName];
    if (typeof method !== 'function') {
      throw new Error(`Method ${methodName} not found on client`);
    }
    return await method.apply(client, args);
  } finally {
    connectionPool.releaseConnection(ip, client);
  }
}

/**
 * Check if a client is a pooled client proxy
 * @param client The client to check
 * @returns True if the client is a pooled client
 */
export function isPooledClient(client: any): boolean {
  return client && client.isPooledClient === true;
}
