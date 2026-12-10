import mongoose from 'mongoose';

// Every model must be registered before its indexes can be listed. The API
// loads them through the routers; the db:check-indexes script only loads this.
import '../modules/accountDeletion/accountDeletion.model';
import '../modules/booking/booking.model';
import '../modules/chat/chat.models';
import '../modules/faq/faq.model';
import '../modules/locationHistory/locationHistory.model';
import '../modules/messages/messages.model';
import '../modules/notification/notification.model';
import '../modules/passenger/passenger.model';
import '../modules/payment/payment.model';
import '../modules/provider/provider.model';
import '../modules/refund/refund.model';
import '../modules/review/review.model';
import '../modules/ride/ride.model';
import '../modules/savedPlaces/savedPlaces.model';
import '../modules/serverInstance/serverInstance.model';
import '../modules/settings/settings.model';
import '../modules/support/support.model';
import '../modules/user/user.model';
import { syncVehicleIndexes } from '../modules/vehicle/vehicle.model';
import '../modules/withdraw/withdraw.model';

export type TIndexKind = 'geo' | 'ttl' | 'unique' | 'compound' | 'single';
export type TIndexStatus = 'present' | 'missing' | 'created' | 'failed' | 'differs';

export type TIndexRow = {
  model: string;
  collection: string;
  name: string;
  key: Record<string, unknown>;
  options: Record<string, unknown>;
  kinds: TIndexKind[];
  status: TIndexStatus;
  detail?: string;
};

export type TIndexReport = {
  rows: TIndexRow[];
  /** Indexes in the database that no schema declares. Reported, never dropped. */
  extra: { collection: string; name: string; key: Record<string, unknown> }[];
};

/** Options that change what an index does (the rest, such as `background`, do not). */
const SIGNIFICANT_OPTIONS = ['unique', 'sparse', 'expireAfterSeconds', 'partialFilterExpression'] as const;

/** MongoDB's default index name: `field_direction` pairs joined by `_`. */
export const defaultIndexName = (key: Record<string, unknown>): string =>
  Object.entries(key)
    .map(([field, direction]) => `${field}_${direction}`)
    .join('_');

const kindsOf = (key: Record<string, unknown>, options: Record<string, unknown>): TIndexKind[] => {
  const kinds: TIndexKind[] = [];
  if (Object.values(key).some((v) => v === '2dsphere' || v === '2d')) kinds.push('geo');
  if (options.expireAfterSeconds !== undefined) kinds.push('ttl');
  if (options.unique) kinds.push('unique');
  if (Object.keys(key).length > 1) kinds.push('compound');
  return kinds.length ? kinds : ['single'];
};

const sameKey = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  JSON.stringify(Object.entries(a)) === JSON.stringify(Object.entries(b));

const significant = (options: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const name of SIGNIFICANT_OPTIONS) {
    const value = options[name];
    if (value !== undefined && value !== false && value !== null) out[name] = value;
  }
  return out;
};

/** Every index declared in the Mongoose schemas (no database access). */
export const listExpectedIndexes = (): Omit<TIndexRow, 'status'>[] => {
  const rows: Omit<TIndexRow, 'status'>[] = [];
  for (const modelName of Object.keys(mongoose.models).sort()) {
    const model = mongoose.models[modelName];
    for (const [key, rawOptions] of model.schema.indexes() as [Record<string, unknown>, Record<string, unknown>][]) {
      const options = { ...(rawOptions || {}) };
      rows.push({
        model: modelName,
        collection: model.collection.name,
        name: String(options.name || defaultIndexName(key)),
        key,
        options: significant(options),
        kinds: kindsOf(key, options),
      });
    }
  }
  return rows;
};

/**
 * Compares the declared indexes with the database and, with `create: true`,
 * builds the missing ones. One failed build (for example a unique index over
 * existing duplicates) is reported and does not stop the others. An index whose
 * key matches but whose options differ is reported as `differs` and left alone:
 * replacing it means dropping it, which is a manual decision.
 */
export const checkDatabaseIndexes = async ({ create }: { create: boolean }): Promise<TIndexReport> => {
  const expected = listExpectedIndexes();
  const rows: TIndexRow[] = [];
  const extra: TIndexReport['extra'] = [];
  const byCollection = new Map<string, typeof expected>();
  for (const row of expected) {
    byCollection.set(row.collection, [...(byCollection.get(row.collection) || []), row]);
  }

  for (const modelName of Object.keys(mongoose.models).sort()) {
    const model = mongoose.models[modelName];
    const wanted = byCollection.get(model.collection.name) || [];
    // A collection that does not exist yet has no indexes.
    const actual: any[] = await model.collection.indexes().catch(() => []);

    for (const row of wanted) {
      const match = actual.find((idx) => sameKey(idx.key, row.key));
      if (match) {
        const have = significant(match);
        const same = JSON.stringify(have) === JSON.stringify(row.options);
        rows.push({
          ...row,
          name: match.name,
          status: same ? 'present' : 'differs',
          ...(same ? {} : { detail: `database: ${JSON.stringify(have)}, schema: ${JSON.stringify(row.options)}` }),
        });
        continue;
      }
      if (!create) {
        rows.push({ ...row, status: 'missing' });
        continue;
      }
      try {
        await model.collection.createIndex(row.key as any, { ...row.options, name: row.name } as any);
        rows.push({ ...row, status: 'created' });
      } catch (error: any) {
        rows.push({ ...row, status: 'failed', detail: String(error?.message || error) });
      }
    }

    for (const idx of actual) {
      if (idx.name === '_id_') continue;
      if (!wanted.some((row) => sameKey(idx.key, row.key))) {
        extra.push({ collection: model.collection.name, name: idx.name, key: idx.key });
      }
    }
  }
  return { rows, extra };
};

export const summarizeIndexReport = (report: TIndexReport) => {
  const count = (status: TIndexStatus) => report.rows.filter((r) => r.status === status).length;
  return {
    expected: report.rows.length,
    present: count('present'),
    created: count('created'),
    missing: count('missing'),
    failed: count('failed'),
    differs: count('differs'),
    extra: report.extra.length,
  };
};

type TLog = { info: (m: string) => void; warn: (m: string) => void; error: (m: string) => void };

/**
 * Called once after the database connects (server.ts). `autoIndex` is off, so
 * this is the only place indexes are created at runtime.
 */
export const ensureDatabaseIndexes = async (log: TLog): Promise<TIndexReport> => {
  // Replaces the legacy non-partial unique index on vehicles.number first.
  await syncVehicleIndexes().catch((err) => log.error(`Vehicle index sync failed: ${err?.message || err}`));

  const report = await checkDatabaseIndexes({ create: true });
  const s = summarizeIndexReport(report);
  for (const row of report.rows) {
    const label = `${row.collection}.${row.name} [${row.kinds.join(', ')}]`;
    if (row.status === 'created') log.warn(`[indexes] was missing, created: ${label}`);
    if (row.status === 'failed') log.error(`[indexes] MISSING and could not be created: ${label}: ${row.detail}`);
    if (row.status === 'differs') log.warn(`[indexes] options differ, left as is: ${label} (${row.detail})`);
  }
  log.info(
    `[indexes] ${s.expected} declared: ${s.present} present, ${s.created} created, ${s.failed} failed, ` +
      `${s.differs} with different options, ${s.extra} extra in the database`,
  );
  return report;
};
