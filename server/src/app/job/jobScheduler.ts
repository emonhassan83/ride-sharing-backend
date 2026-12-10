// jobs/jobScheduler.ts
import cron from 'node-cron';
import { batchInsertLocationHistory } from './locationHistory.job';
import { checkNoDriverFound } from './noDriverFound.job';
import { checkNoShowPassengers } from './noShowPassengers.job';
import { syncDriverLocationsToDb } from './driverLocationSync.job';
import { checkSplitFareLock } from './splitFareLock.job';
import { checkSplitRidePendingMatches } from './splitRidePendingMatch.job';
import { notifyOverdueAcceptedRides } from './overdueRide.job';
import { getRideTimeZone } from '../utils/rideSchedule.utils';
import {
  INSTANCE_ID,
  ownsBackgroundJobs,
  startInstanceHeartbeat,
  stopInstanceHeartbeat,
} from './jobOwnership';

type TTask = { stop: () => unknown };

const tasks: TTask[] = [];
const running = new Set<string>();

/**
 * Registers one cron job. It runs only on the instance that owns the job lease
 * (see jobOwnership.ts) and never overlaps with its own previous run.
 */
const schedule = (name: string, expression: string, timezone: string, job: () => Promise<unknown>) => {
  const task = cron.schedule(
    expression,
    async () => {
      if (!ownsBackgroundJobs() || running.has(name)) return;
      running.add(name);
      try {
        await job();
      } catch (err) {
        console.error(`❌ ${name} job error:`, err);
      } finally {
        running.delete(name);
      }
    },
    { timezone },
  );
  tasks.push(task);
};

export async function startBackgroundJobs(): Promise<void> {
  const timezone = getRideTimeZone();
  const disabled = String(process.env.DISABLE_BACKGROUND_JOBS || '').toLowerCase() === 'true';

  // Every instance registers itself, also one that does not run jobs.
  await startInstanceHeartbeat({ timeZone: timezone, jobsEnabled: !disabled });

  if (disabled) {
    console.warn(`⏸️  Background jobs are disabled on this instance ${INSTANCE_ID} (DISABLE_BACKGROUND_JOBS=true).`);
    return;
  }

  console.log(`🕒 Starting background jobs on ${INSTANCE_ID} (TIME_ZONE: ${timezone})...`);

  schedule('Location history', '*/2 * * * *', timezone, batchInsertLocationHistory);
  // Poll every minute; the re-notify interval comes from settings.
  schedule('No-driver', '* * * * *', timezone, checkNoDriverFound);
  schedule('No-show', '*/30 * * * * *', timezone, checkNoShowPassengers);
  schedule('Split fare lock', '*/30 * * * * *', timezone, checkSplitFareLock);
  // Every minute: needed for the 1 h solo fallback window.
  schedule('Split pending match', '* * * * *', timezone, checkSplitRidePendingMatches);
  schedule('Driver location sync', '*/5 * * * *', timezone, syncDriverLocationsToDb);
  // Accepted rides the driver never started.
  schedule('Overdue ride', '*/5 * * * *', timezone, notifyOverdueAcceptedRides);

  console.log(
    `✅ Background jobs scheduled (TIME_ZONE: ${timezone}). ` +
      (ownsBackgroundJobs()
        ? `This instance ${INSTANCE_ID} runs them.`
        : `This instance ${INSTANCE_ID} is on standby until it gets the job lease.`),
  );
}

/** Graceful shutdown: stop the schedules, wait for running jobs, free the lease. */
export async function stopBackgroundJobs(waitMs = 5_000): Promise<void> {
  for (const task of tasks.splice(0)) {
    try {
      await task.stop();
    } catch {
      /* already stopped */
    }
  }
  const deadline = Date.now() + waitMs;
  while (running.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (running.size > 0) {
    console.warn(`[jobs] Still running at shutdown: ${[...running].join(', ')}`);
  }
  await stopInstanceHeartbeat();
}
