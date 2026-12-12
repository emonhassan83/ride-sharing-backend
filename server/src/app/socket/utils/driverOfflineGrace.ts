import { getRedisClient } from '../../config/redis.config';
import { removeDriverLocation } from '../../utils/geo.utils';

/**
 * A driver whose last socket dropped stays in `users:online` and the
 * `drivers:location` GEO set for a grace period (network blip, app restart).
 * If no socket of theirs is connected when it ends, they are taken out of both,
 * so dispatch and the rider's map stop counting a driver who is gone. A new
 * connection cancels the timer. Ride state and the driver's saved online flag
 * are not touched; a reconnect restores both Redis entries (socket.init).
 */
const DEFAULT_GRACE_MS = 60_000;

const timers = new Map<string, NodeJS.Timeout>();

/** Grace in ms. `DRIVER_OFFLINE_GRACE_MS` overrides the default (tests). */
export const getDriverOfflineGraceMs = (): number => {
  const fromEnv = Number(process.env.DRIVER_OFFLINE_GRACE_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_GRACE_MS;
};

export const cancelDriverOfflineGrace = (driverId: string): void => {
  const timer = timers.get(driverId);
  if (timer) {
    clearTimeout(timer);
    timers.delete(driverId);
  }
};

type TIoLike = { in: (room: string) => { fetchSockets: () => Promise<unknown[]> } };

export const scheduleDriverOfflineGrace = (getIo: () => TIoLike, driverId: string): void => {
  cancelDriverOfflineGrace(driverId);
  const timer = setTimeout(async () => {
    timers.delete(driverId);
    try {
      const sockets = await getIo().in(`driver:${driverId}`).fetchSockets();
      if (sockets.length > 0) return;
      await getRedisClient().srem('users:online', driverId);
      await removeDriverLocation(driverId);
      console.log(`Driver ${driverId} had no socket after the grace period: removed from online/GEO`);
    } catch (err: any) {
      console.error(`Driver offline grace failed for ${driverId}:`, err?.message);
    }
  }, getDriverOfflineGraceMs());
  timer.unref?.();
  timers.set(driverId, timer);
};
