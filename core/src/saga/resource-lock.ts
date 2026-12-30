/**
 * Resource Lock for Concurrency Control
 *
 * Prevents concurrent execution of sagas on the same resource.
 */

import { DatabaseService } from '../database/database-service.js';
import { SqlRow } from '../database/database-adapter.js';
import { ResourceLock } from './types.js';
import { SagaLockError } from './errors.js';
import { coreDebug, coreError, coreWarn } from '../utils/core-output.js';

interface SagaResourceLockRow extends SqlRow {
  resource_key: string;
  saga_id: string;
  acquired_at: string;
  expires_at: string;
}

/**
 * Resource lock manager for saga concurrency control
 */
export class ResourceLockManager {
  private db: DatabaseService;
  private defaultTimeout: number; // Default lock timeout in milliseconds

  constructor(
    databaseService: DatabaseService,
    defaultTimeout: number = 30000 // 30 seconds default
  ) {
    this.db = databaseService;
    this.defaultTimeout = defaultTimeout;
  }

  /**
   * Acquire a lock for a NON-saga holder (e.g. the FA-BB-002 capture merge).
   * saga_resource_locks.saga_id carries an enforced FK to saga_states(id),
   * so an external holder needs a parent row: a keyless 'external-lock'
   * stub is upserted first. Pair with releaseExternalLock, which removes
   * both. A crashed holder's stub is an 'executing' row the recovery
   * scanner eventually fails and unlocks — exactly what should happen.
   */
  async acquireExternalLock(
    resourceKey: string,
    holderId: string,
    timeout: number = this.defaultTimeout
  ): Promise<ResourceLock> {
    await this.db.getAdapter().execute(
      `INSERT INTO saga_states (id, saga_type, context, status, current_step, step_results, started_at, correlation_id)
       VALUES (?, 'external-lock', '{}', 'executing', 0, '[]', ?, ?)
       ON CONFLICT(id) DO NOTHING`,
      [holderId, new Date().toISOString(), holderId]
    );
    try {
      return await this.acquireLock(resourceKey, holderId, timeout);
    } catch (error) {
      try {
        await this.db
          .getAdapter()
          .execute(
            "DELETE FROM saga_states WHERE id = ? AND saga_type = 'external-lock'",
            [holderId]
          );
      } catch {
        // best effort — a lingering stub is cleaned by recovery
      }
      throw error;
    }
  }

  /**
   * Run `fn` holding an external lock on `resourceKey`, waiting for a current
   * holder (bounded: `maxAttempts` × `retryMs`) and giving up loudly with the
   * SagaLockError rather than running unlocked. Released however `fn` ends.
   */
  async withExternalLock<T>(
    resourceKey: string,
    holderPrefix: string,
    fn: () => Promise<T>,
    options: { maxAttempts?: number; retryMs?: number; ttlMs?: number } = {}
  ): Promise<T> {
    const { maxAttempts = 60, retryMs = 250, ttlMs = 30_000 } = options;
    const holderId = `${holderPrefix}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}`;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.acquireExternalLock(resourceKey, holderId, ttlMs);
        break;
      } catch (error) {
        if (error instanceof SagaLockError && attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, retryMs));
          continue;
        }
        throw error;
      }
    }
    try {
      return await fn();
    } finally {
      await this.releaseExternalLock(resourceKey, holderId).catch(() => {});
    }
  }

  /** Release an external holder's lock and its saga_states stub. */
  async releaseExternalLock(
    resourceKey: string,
    holderId: string
  ): Promise<void> {
    await this.releaseLock(resourceKey, holderId);
    await this.db
      .getAdapter()
      .execute(
        "DELETE FROM saga_states WHERE id = ? AND saga_type = 'external-lock'",
        [holderId]
      );
  }

  /**
   * Acquire lock on a resource
   * Throws SagaLockError if lock cannot be acquired
   */
  async acquireLock(
    resourceKey: string,
    sagaId: string,
    timeout: number = this.defaultTimeout
  ): Promise<ResourceLock> {
    const expiresAt = new Date(Date.now() + timeout);
    const acquiredAt = new Date();

    try {
      // Try to insert lock (will fail if resource is already locked)
      await this.db.getAdapter().execute(
        `INSERT INTO saga_resource_locks (resource_key, saga_id, acquired_at, expires_at)
         VALUES (?, ?, ?, ?)`,
        [resourceKey, sagaId, acquiredAt.toISOString(), expiresAt.toISOString()]
      );

      coreDebug(
        `Resource lock acquired: ${resourceKey} by saga ${sagaId}`,
        {
          resourceKey,
          sagaId,
          expiresAt: expiresAt.toISOString(),
        },
        { operation: 'saga:lock:acquire' }
      );

      return {
        key: resourceKey,
        holder: sagaId,
        acquiredAt,
        timeout,
        expiresAt,
      };
    } catch (error: unknown) {
      // Check if lock already exists
      const existingLock = await this.getLock(resourceKey);

      if (existingLock) {
        // Check if lock is expired
        if (existingLock.expiresAt < new Date()) {
          // Lock expired, try to acquire it
          await this.releaseLock(resourceKey); // Clean up expired lock
          return this.acquireLock(resourceKey, sagaId, timeout); // Retry
        }

        // Lock is held by another saga
        throw new SagaLockError(
          resourceKey,
          `Resource is locked by saga ${existingLock.holder} until ${existingLock.expiresAt.toISOString()}`
        );
      }

      // The INSERT can only hit a resource_key conflict if someone held the
      // lock at insert time. If getLock now finds nothing, the holder
      // released inside the window — that's contention, not a fault, so
      // signal retryable instead of rethrowing the raw constraint error.
      // (FOREIGN KEY failures are real faults — a holder without its parent
      // saga_states row — and must surface raw.)
      const constraintMessage =
        error instanceof Error ? error.message : String(error);
      if (
        !/FOREIGN KEY/i.test(constraintMessage) &&
        /SQLITE_CONSTRAINT|UNIQUE|PRIMARY KEY/i.test(constraintMessage)
      ) {
        throw new SagaLockError(
          resourceKey,
          'Resource lock was held during acquisition and released since — retry'
        );
      }

      // Other error
      coreError(
        `Failed to acquire lock: ${resourceKey}`,
        'SAGA_LOCK_ACQUIRE_ERROR',
        {
          resourceKey,
          sagaId,
          error: error instanceof Error ? error.message : String(error),
        },
        { operation: 'saga:lock:acquire' }
      );
      throw error;
    }
  }

  /**
   * Release lock on a resource
   */
  async releaseLock(resourceKey: string, sagaId?: string): Promise<void> {
    try {
      if (sagaId) {
        // Release only if held by this saga
        await this.db.getAdapter().execute(
          `DELETE FROM saga_resource_locks 
           WHERE resource_key = ? AND saga_id = ?`,
          [resourceKey, sagaId]
        );
      } else {
        // Release regardless of holder
        await this.db
          .getAdapter()
          .execute('DELETE FROM saga_resource_locks WHERE resource_key = ?', [
            resourceKey,
          ]);
      }

      coreDebug(
        `Resource lock released: ${resourceKey}`,
        {
          resourceKey,
          sagaId,
        },
        { operation: 'saga:lock:release' }
      );
    } catch (error) {
      coreError(
        `Failed to release lock: ${resourceKey}`,
        'SAGA_LOCK_RELEASE_ERROR',
        {
          resourceKey,
          sagaId,
          error: error instanceof Error ? error.message : String(error),
        },
        { operation: 'saga:lock:release' }
      );
      throw error;
    }
  }

  /**
   * Release EVERY lock held by a saga (FA-CORE-001 recovery). A crashed
   * process leaves its in-flight saga's resource locks orphaned; recovery
   * frees them so the record is not permanently locked. Returns the count
   * released.
   */
  async releaseAllForSaga(sagaId: string): Promise<number> {
    try {
      const result = await this.db
        .getAdapter()
        .execute('DELETE FROM saga_resource_locks WHERE saga_id = ?', [sagaId]);
      return (result as { changes?: number } | undefined)?.changes ?? 0;
    } catch (error) {
      coreError(
        `Failed to release locks for saga: ${sagaId}`,
        'SAGA_LOCK_RELEASE_ALL_ERROR',
        { sagaId, error: error instanceof Error ? error.message : String(error) },
        { operation: 'saga:lock:release-all' }
      );
      return 0;
    }
  }

  /**
   * Get current lock on a resource
   */
  async getLock(resourceKey: string): Promise<ResourceLock | null> {
    try {
      const rows = await this.db
        .getAdapter()
        .query<SagaResourceLockRow>(
          'SELECT * FROM saga_resource_locks WHERE resource_key = ?',
          [resourceKey]
        );

      if (rows.length === 0) {
        return null;
      }

      const row = rows[0];
      return {
        key: row.resource_key,
        holder: row.saga_id,
        acquiredAt: new Date(row.acquired_at),
        timeout:
          new Date(row.expires_at).getTime() -
          new Date(row.acquired_at).getTime(),
        expiresAt: new Date(row.expires_at),
      };
    } catch (error) {
      coreError(
        `Failed to get lock: ${resourceKey}`,
        'SAGA_LOCK_GET_ERROR',
        {
          resourceKey,
          error: error instanceof Error ? error.message : String(error),
        },
        { operation: 'saga:lock:get' }
      );
      throw error;
    }
  }

  /**
   * Clean up expired locks
   */
  async cleanupExpiredLocks(): Promise<number> {
    try {
      const result = await this.db
        .getAdapter()
        .execute(`DELETE FROM saga_resource_locks WHERE expires_at < ?`, [
          new Date().toISOString(),
        ]);

      const deletedCount = result.changes || 0;

      if (deletedCount > 0) {
        coreDebug(
          `Cleaned up ${deletedCount} expired locks`,
          { deletedCount },
          { operation: 'saga:lock:cleanup' }
        );
      }

      return deletedCount;
    } catch (error) {
      coreWarn('Failed to cleanup expired locks', {
        error: error instanceof Error ? error.message : String(error),
        operation: 'saga:lock:cleanup',
      });
      return 0;
    }
  }

  /**
   * Extend lock timeout
   */
  async extendLock(
    resourceKey: string,
    sagaId: string,
    additionalTimeout: number
  ): Promise<void> {
    try {
      const lock = await this.getLock(resourceKey);
      if (!lock || lock.holder !== sagaId) {
        throw new SagaLockError(resourceKey, 'Lock not held by this saga');
      }

      const newExpiresAt = new Date(
        lock.expiresAt.getTime() + additionalTimeout
      );

      await this.db.getAdapter().execute(
        `UPDATE saga_resource_locks 
         SET expires_at = ? 
         WHERE resource_key = ? AND saga_id = ?`,
        [newExpiresAt.toISOString(), resourceKey, sagaId]
      );

      coreDebug(
        `Lock extended: ${resourceKey}`,
        {
          resourceKey,
          sagaId,
          newExpiresAt: newExpiresAt.toISOString(),
        },
        { operation: 'saga:lock:extend' }
      );
    } catch (error) {
      coreError(
        `Failed to extend lock: ${resourceKey}`,
        'SAGA_LOCK_EXTEND_ERROR',
        {
          resourceKey,
          sagaId,
          error: error instanceof Error ? error.message : String(error),
        },
        { operation: 'saga:lock:extend' }
      );
      throw error;
    }
  }
}
