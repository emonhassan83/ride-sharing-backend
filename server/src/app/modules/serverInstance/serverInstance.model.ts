import { Schema, model } from 'mongoose';

/**
 * One document per running API process (`<hostname>:<pid>`), refreshed by a
 * heartbeat (job/jobOwnership.ts). A process that stops without cleaning up
 * (crash, SIGKILL, power loss) simply stops refreshing `seenAt`; MongoDB then
 * deletes the document through the TTL index, and it is ignored as soon as it
 * is older than INSTANCE_STALE_MS even before that.
 */
export type TServerInstance = {
  _id: string;
  host?: string;
  pid?: number;
  env?: string;
  timeZone?: string;
  startedAt?: Date;
  seenAt: Date;
  /** false for instances started with DISABLE_BACKGROUND_JOBS=true. */
  jobsEnabled?: boolean;
  /** Set by builds that use the job lease. Older builds always run the jobs. */
  leaseAware?: boolean;
};

/** MongoDB removes an instance record this long after its last heartbeat. */
export const INSTANCE_TTL_SECONDS = 120;

const serverInstanceSchema = new Schema<TServerInstance>(
  {
    _id: { type: String },
    host: String,
    pid: Number,
    env: String,
    timeZone: String,
    startedAt: Date,
    seenAt: { type: Date, required: true },
    jobsEnabled: Boolean,
    leaseAware: Boolean,
  },
  { collection: 'serverinstances', versionKey: false },
);
serverInstanceSchema.index({ seenAt: 1 }, { expireAfterSeconds: INSTANCE_TTL_SECONDS });

export const ServerInstance = model<TServerInstance>('ServerInstance', serverInstanceSchema);

/**
 * The lease that says which instance runs the cron jobs. A single document
 * (`_id: 'background-jobs'`); the owner renews `expiresAt` with every
 * heartbeat, and any other instance may take it once `expiresAt` has passed.
 */
export type TJobLock = {
  _id: string;
  owner: string;
  ownerEnv?: string;
  ownerTimeZone?: string;
  acquiredAt?: Date;
  expiresAt: Date;
};

const jobLockSchema = new Schema<TJobLock>(
  {
    _id: { type: String },
    owner: { type: String, required: true },
    ownerEnv: String,
    ownerTimeZone: String,
    acquiredAt: Date,
    expiresAt: { type: Date, required: true },
  },
  { collection: 'joblocks', versionKey: false },
);

export const JobLock = model<TJobLock>('JobLock', jobLockSchema);
