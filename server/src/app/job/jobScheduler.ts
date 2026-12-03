// jobs/jobScheduler.ts
import cron from 'node-cron';
import { batchInsertLocationHistory } from './locationHistory.job';
import { checkNoDriverFound } from './noDriverFound.job';
import { checkNoShowPassengers } from './noShowPassengers.job';
import { syncDriverLocationsToDb } from './driverLocationSync.job';
import { checkSplitFareLock } from './splitFareLock.job';
import { checkSplitRidePendingMatches } from './splitRidePendingMatch.job';
import os from 'os';
import mongoose from 'mongoose';
import { notifyOverdueAcceptedRides } from './overdueRide.job';
import { getRideTimeZone } from '../utils/rideSchedule.utils';

const INSTANCE_ID = `${os.hostname()}:${process.pid}`;
const INSTANCE_TTL_MS = 3 * 60 * 1000;

/**
 * Background jobs act on every ride in the database, and their socket events
 * only reach clients connected to the process that ran them. A second server
 * pointed at the same database (a developer machine, a staging copy) therefore
 * steals ride dispatches and, with a different TIME_ZONE, expires rides early.
 * Each instance registers itself here and reports any other live instance.
 */
async function reportOtherJobRunners(timezone: string) {
  const db = mongoose.connection.db;
  if (!db) return;
  const instances = db.collection<{ _id: string; timeZone: string; seenAt: Date }>(
    'serverinstances',
  );
  const now = new Date();
  await instances.updateOne(
    { _id: INSTANCE_ID },
    { $set: { timeZone: timezone, seenAt: now } },
    { upsert: true },
  );
  const cutoff = new Date(now.getTime() - INSTANCE_TTL_MS);
  await instances.deleteMany({ seenAt: { $lt: cutoff } });
  const others = await instances.find({ _id: { $ne: INSTANCE_ID } }).toArray();
  if (others.length) {
    console.error(
      `🚨 ${others.length} other server instance(s) run background jobs on this database: ` +
        others.map((o) => `${o._id} (TIME_ZONE ${o.timeZone})`).join(', ') +
        `. Point development servers at their own database or set DISABLE_BACKGROUND_JOBS=true.`,
    );
  }
}

let locationJobRunning = false;
let noDriverJobRunning = false;
let noShowJobRunning = false;
let locationSyncJobRunning = false;
let splitFareLockJobRunning = false;
let splitRidePendingMatchJobRunning = false;
let overdueRideJobRunning = false;

export function startBackgroundJobs() {
  const timezone = getRideTimeZone();
  if (String(process.env.DISABLE_BACKGROUND_JOBS || '').toLowerCase() === 'true') {
    console.warn('⏸️  Background jobs are disabled on this instance (DISABLE_BACKGROUND_JOBS=true).');
    return;
  }

  reportOtherJobRunners(timezone).catch(() => undefined);
  cron.schedule('* * * * *', () => {
    reportOtherJobRunners(timezone).catch(() => undefined);
  });

  console.log(`🕒 Starting background jobs (TIME_ZONE: ${timezone})...`);

  // 1. Location history (every 2 min)
  cron.schedule(
    '*/2 * * * *',
    async () => {
      if (locationJobRunning) return;
      locationJobRunning = true;
      try {
        await batchInsertLocationHistory();
      } catch (err) {
        console.error('❌ Location job error:', err);
      } finally {
        locationJobRunning = false;
      }
    },
    { timezone },
  );

  // 2. No driver job (poll every 1 min; re-notify interval comes from settings)
  cron.schedule(
    '* * * * *',
    async () => {
      if (noDriverJobRunning) return;
      noDriverJobRunning = true;
      try {
        await checkNoDriverFound();
      } catch (err) {
        console.error('❌ No-driver job error:', err);
      } finally {
        noDriverJobRunning = false;
      }
    },
    { timezone },
  );

  // 3. No-show job (every 30 sec)
  cron.schedule(
    '*/30 * * * * *',
    async () => {
      if (noShowJobRunning) return;
      noShowJobRunning = true;
      try {
        await checkNoShowPassengers();
      } catch (err) {
        console.error('❌ No-show job error:', err);
      } finally {
        noShowJobRunning = false;
      }
    },
    { timezone },
  );

  // 4. Split fare lock (every 30 sec)
  cron.schedule(
    '*/30 * * * * *',
    async () => {
      if (splitFareLockJobRunning) return;
      splitFareLockJobRunning = true;
      try {
        await checkSplitFareLock();
      } catch (err) {
        console.error('Split fare lock job error:', err);
      } finally {
        splitFareLockJobRunning = false;
      }
    },
    { timezone },
  );

  // 5. Split pending matching (every 1 min — needed for 1h solo fallback window)
  cron.schedule(
    '* * * * *',
    async () => {
      if (splitRidePendingMatchJobRunning) return;
      splitRidePendingMatchJobRunning = true;
      try {
        await checkSplitRidePendingMatches();
      } catch (err) {
        console.error('Split pending match job error:', err);
      } finally {
        splitRidePendingMatchJobRunning = false;
      }
    },
    { timezone },
  );

  // 6. Driver location sync (every 5 min)
  cron.schedule(
    '*/5 * * * *',
    async () => {
      if (locationSyncJobRunning) return;
      locationSyncJobRunning = true;
      try {
        await syncDriverLocationsToDb();
      } catch (err) {
        console.error('❌ Driver location sync error:', err);
      } finally {
        locationSyncJobRunning = false;
      }
    },
    { timezone },
  );

  // 7. Accepted rides the driver never started (every 5 min)
  cron.schedule(
    '*/5 * * * *',
    async () => {
      if (overdueRideJobRunning) return;
      overdueRideJobRunning = true;
      try {
        await notifyOverdueAcceptedRides();
      } catch (err) {
        console.error('❌ Overdue ride job error:', err);
      } finally {
        overdueRideJobRunning = false;
      }
    },
    { timezone },
  );

  console.log(`✅ Background jobs are now running (TIME_ZONE: ${timezone})`);
}
