import type { Db } from './client';

/** A competing request may claim the key after the initial replay lookup.
 * Only that specific constraint is recoverable, and only after rollback. */
export function sqliteBookingWrite<T>(db: Db, write: () => T, conflict: T): T {
  try {
    return db.sqlite!.txn(write, { immediate: true });
  } catch (error) {
    const driver = error instanceof Error && error.cause ? error.cause : error;
    if (
      driver instanceof Error &&
      'code' in driver && driver.code === 'SQLITE_CONSTRAINT_UNIQUE' &&
      driver.message === 'UNIQUE constraint failed: booking.idempotency_key'
    ) return conflict;
    throw error;
  }
}
