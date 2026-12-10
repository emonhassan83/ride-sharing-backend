import os from 'os';
import {
  JobLock,
  ServerInstance,
  TJobLock,
  TServerInstance,
} from '../modules/serverInstance/serverInstance.model';

/**
 * Which API process runs the background (cron) jobs.
 *
 * The jobs act on every ride in the database, and the socket events they emit
 * reach only the clients connected to the process that ran them. Two processes
 * on one database must therefore not both run them.
 *
 * - Every process writes a heartbeat (`serverinstances`) every HEARTBEAT_MS.
 * - One process holds the lease (`joblocks`, `_id: 'background-jobs'`) and
 *   renews it with each heartbeat. Only that process runs the jobs.
 * - The lease lasts LEASE_MS. An owner that dies (crash, killed container, old
 *   server switched off) stops renewing, and the next heartbeat of any live
 *   process takes the lease. A clean shutdown releases it at once.
 * - A production process takes the lease from a non-production owner (a
 *   developer machine pointed at the live database) on its next heartbeat.
 * - Stale heartbeat records are ignored after INSTANCE_STALE_MS and deleted by
 *   a MongoDB TTL index, so nothing lingers after a redeploy.
 */
export const HEARTBEAT_MS = 20_000;
export const LEASE_MS = 60_000;
export const INSTANCE_STALE_MS = 60_000;
export const JOB_LOCK_ID = 'background-jobs';
/** While on standby, repeat the notice this often. */
const STANDBY_REMINDER_MS = 5 * 60_000;

export const INSTANCE_ID = `${os.hostname()}:${process.pid}`;

type TIdentity = { id: string; env: string; timeZone: string; jobsEnabled: boolean };

const startedAt = new Date();
let identity: TIdentity = {
  id: INSTANCE_ID,
  env: String(process.env.NODE_ENV || ''),
  timeZone: '',
  jobsEnabled: true,
};
let owns = false;
let leaseExpiresAt = 0;
let lastReported = '';
let lastStandbyNoticeAt = 0;
let lastErrorMessage = '';
let timer: NodeJS.Timeout | null = null;

/** True only while this process holds a lease that has not run out locally. */
export const ownsBackgroundJobs = (now: number = Date.now()): boolean => owns && now < leaseExpiresAt;

const describe = (i: Partial<TServerInstance>) =>
  `${i._id} (${i.env || 'NODE_ENV unset'}, TIME_ZONE ${i.timeZone || '?'})`;

const tryAcquireLease = async (now: Date): Promise<boolean> => {
  const takeable: Record<string, unknown>[] = [{ owner: identity.id }, { expiresAt: { $lte: now } }];
  if (identity.env === 'production') takeable.push({ ownerEnv: { $ne: 'production' } });
  try {
    const res = await JobLock.collection.updateOne(
      { _id: JOB_LOCK_ID, $or: takeable } as any,
      [
        {
          $set: {
            acquiredAt: { $cond: [{ $eq: ['$owner', identity.id] }, '$acquiredAt', now] },
            owner: identity.id,
            ownerEnv: identity.env,
            ownerTimeZone: identity.timeZone,
            expiresAt: new Date(now.getTime() + LEASE_MS),
          },
        },
      ] as any,
      { upsert: true },
    );
    return res.matchedCount > 0 || res.upsertedCount > 0;
  } catch (error: any) {
    // The lease exists and is held by someone else: the upsert collides on _id.
    if (error?.code === 11000) return false;
    throw error;
  }
};

const report = (lock: TJobLock | null, others: TServerInstance[], now: Date) => {
  const legacy = others.filter((o) => !o.leaseAware);
  const key = `${owns}|${lock?.owner}|${others.map((o) => o._id).sort().join(',')}`;
  const changed = key !== lastReported;
  lastReported = key;

  if (owns) {
    if (!changed) return;
    console.log(`👑 [jobs] This instance (${identity.id}) owns the background jobs (TIME_ZONE ${identity.timeZone}).`);
    if (others.length) {
      console.warn(
        `⚠️  [jobs] ${others.length} other live instance(s) use this database and are on standby: ` +
          others.map(describe).join(', '),
      );
    }
  } else if (changed || now.getTime() - lastStandbyNoticeAt >= STANDBY_REMINDER_MS) {
    lastStandbyNoticeAt = now.getTime();
    console.error(
      `🚨 [jobs] This instance (${identity.id}) is on STANDBY and does NOT run background jobs. ` +
        `Owner: ${lock ? `${lock.owner} (${lock.ownerEnv || 'NODE_ENV unset'}, TIME_ZONE ${lock.ownerTimeZone || '?'}), lease until ${lock.expiresAt.toISOString()}` : 'unknown'}. ` +
        `Job-driven socket events reach only clients connected to the owner. ` +
        `If the owner is an old or a development server, stop it or start it with DISABLE_BACKGROUND_JOBS=true; ` +
        `this instance takes over within ${LEASE_MS / 1000}s.`,
    );
  }

  if (changed && legacy.length) {
    console.error(
      `🚨 [jobs] ${legacy.length} instance(s) on this database run an older build that always runs the jobs ` +
        `(duplicate dispatches, events sent to the wrong server): ${legacy.map(describe).join(', ')}. Stop or update them.`,
    );
  }
};

/** One heartbeat: refresh this instance's record, then take or renew the lease. */
export const heartbeat = async (now: Date = new Date()): Promise<boolean> => {
  try {
    await ServerInstance.collection.updateOne(
      { _id: identity.id } as any,
      {
        $set: {
          host: os.hostname(),
          pid: process.pid,
          env: identity.env,
          timeZone: identity.timeZone,
          startedAt,
          seenAt: now,
          jobsEnabled: identity.jobsEnabled,
          leaseAware: true,
        },
      },
      { upsert: true },
    );

    if (identity.jobsEnabled) {
      const acquired = await tryAcquireLease(now);
      owns = acquired;
      if (acquired) leaseExpiresAt = now.getTime() + LEASE_MS;

      const cutoff = new Date(now.getTime() - INSTANCE_STALE_MS);
      const [lock, others] = await Promise.all([
        acquired ? Promise.resolve(null) : JobLock.findById(JOB_LOCK_ID).lean<TJobLock>(),
        ServerInstance.find({
          _id: { $ne: identity.id },
          seenAt: { $gte: cutoff },
          jobsEnabled: { $ne: false },
        }).lean<TServerInstance[]>(),
      ]);
      report(lock, others, now);
    }
    lastErrorMessage = '';
  } catch (error: any) {
    // MongoDB unreachable: the lease stays valid locally until it runs out,
    // after which ownsBackgroundJobs() is false and the jobs pause.
    const message = String(error?.message || error);
    if (message !== lastErrorMessage) {
      console.error(`❌ [jobs] Instance heartbeat failed (${identity.id}): ${message}`);
      lastErrorMessage = message;
    }
  }
  return ownsBackgroundJobs(now.getTime());
};

export const startInstanceHeartbeat = async (
  options: { timeZone: string; jobsEnabled: boolean },
): Promise<void> => {
  identity = { ...identity, env: String(process.env.NODE_ENV || ''), ...options };
  await heartbeat();
  if (timer) clearInterval(timer);
  timer = setInterval(() => void heartbeat(), HEARTBEAT_MS);
  timer.unref();
};

/** Clean shutdown: give up the lease and remove this instance's record now. */
export const stopInstanceHeartbeat = async (): Promise<void> => {
  if (timer) clearInterval(timer);
  timer = null;
  const wasOwner = owns;
  owns = false;
  leaseExpiresAt = 0;
  lastReported = '';
  try {
    await JobLock.collection.deleteOne({ _id: JOB_LOCK_ID, owner: identity.id } as any);
    await ServerInstance.collection.deleteOne({ _id: identity.id } as any);
    if (wasOwner) console.log(`👋 [jobs] ${identity.id} released the background jobs.`);
  } catch (error: any) {
    console.error(`[jobs] Could not release the job lease: ${error?.message || error}`);
  }
};

/** Tests only: act as another process. */
export const __setIdentityForTests = (next: Partial<TIdentity>): void => {
  identity = { ...identity, ...next };
  owns = false;
  leaseExpiresAt = 0;
  lastReported = '';
};
