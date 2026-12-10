/**
 * Prints the MongoDB indexes the code expects next to what the database has,
 * and creates the missing ones.
 *
 *   npm run db:check-indexes               # compiled build; use this inside the container:
 *                                          #   docker compose exec server npm run db:check-indexes
 *   npm run db:check-indexes -- --dry-run  # report only, creates nothing
 *   npm run db:check-indexes:dev           # from source (ts-node), for developers
 *
 * Exit code 1 when an index is missing (dry run), could not be created, or
 * exists with different options. Extra indexes in the database are listed and
 * never dropped.
 */
import '../app/config/env.config';
import mongoose from 'mongoose';
import { MONGO_OPTIONS, redactMongoUrl } from '../app/config/database.config';
import { checkDatabaseIndexes, summarizeIndexReport } from '../app/config/dbIndexes';
import { syncVehicleIndexes } from '../app/modules/vehicle/vehicle.model';

const DRY_RUN = process.argv.includes('--dry-run');

const ICON: Record<string, string> = {
  present: 'ok',
  created: 'CREATED',
  missing: 'MISSING',
  failed: 'FAILED',
  differs: 'DIFFERS',
};

const main = async () => {
  const url = process.env.MONGODB_URL;
  if (!url) throw new Error('MONGODB_URL is not set');
  await mongoose.connect(url, MONGO_OPTIONS);
  console.log(`Database: ${redactMongoUrl(url)}${DRY_RUN ? ' (dry run)' : ''}\n`);

  if (!DRY_RUN) await syncVehicleIndexes();
  const report = await checkDatabaseIndexes({ create: !DRY_RUN });

  console.table(
    report.rows.map((r) => ({
      collection: r.collection,
      index: r.name,
      key: JSON.stringify(r.key),
      type: r.kinds.join(', '),
      options: Object.keys(r.options).length ? JSON.stringify(r.options) : '',
      status: ICON[r.status],
    })),
  );
  for (const r of report.rows) {
    if (r.detail) console.log(`${ICON[r.status]} ${r.collection}.${r.name}: ${r.detail}`);
  }
  if (report.extra.length) {
    console.log('\nIn the database but not declared in any schema (left untouched):');
    console.table(report.extra.map((e) => ({ collection: e.collection, index: e.name, key: JSON.stringify(e.key) })));
  }

  const s = summarizeIndexReport(report);
  console.log(
    `\n${s.expected} declared: ${s.present} present, ${s.created} created, ${s.missing} missing, ` +
      `${s.failed} failed, ${s.differs} with different options, ${s.extra} extra.`,
  );
  await mongoose.disconnect();
  process.exit(s.missing + s.failed + s.differs > 0 ? 1 : 0);
};

main().catch(async (error) => {
  console.error(`db:check-indexes failed: ${error?.message || error}`);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
