import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDb } from './client';
import { sqliteBookingWrite } from './sqlite-booking-write';

describe('SQLite booking key collisions', () => {
  it('rolls back before reporting the conflict and preserves unrelated errors', async () => {
    const db = await createDb(':memory:');
    try {
      await db.execRaw("CREATE TABLE booking (uid TEXT UNIQUE, idempotency_key TEXT UNIQUE)");
      await db.run(sql`INSERT INTO booking VALUES ('first', 'same')`);
      const lost = sqliteBookingWrite(db, () => {
        db.sqlite!.drizzle.run(sql`INSERT INTO booking VALUES ('other', 'other')`);
        db.sqlite!.drizzle.run(sql`INSERT INTO booking VALUES ('second', 'same')`);
        return true;
      }, false);
      expect(lost).toBe(false);
      expect(await db.all(sql`SELECT uid FROM booking`)).toEqual([{ uid: 'first' }]);
      expect(() => sqliteBookingWrite(db, () => {
        db.sqlite!.drizzle.run(sql`INSERT INTO booking VALUES ('first', 'different')`);
        return true;
      }, false)).toThrow();
    } finally {
      await db.close();
    }
  });
});
