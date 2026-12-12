import { Types } from 'mongoose';
import { Ride } from '../modules/ride/ride.model';

/**
 * Drivers who rejected a ride stay on `notifiedDriverIds` (it records who was
 * offered the ride) and are also listed on `rejectedDriverIds`. A rejected
 * driver is never offered the ride again and gets no further events for it,
 * so every reader of `notifiedDriverIds` that sends something goes through
 * these helpers.
 *
 * `rejectedDriverIds` is `select: false`: read it with `.select('+rejectedDriverIds')`
 * (whole document) or by naming it in an inclusive select.
 */
type TRideDriverLists = { notifiedDriverIds?: any[] | null; rejectedDriverIds?: any[] | null };

const toIdStrings = (ids?: any[] | null): string[] =>
  (ids || []).filter(Boolean).map((id: any) => String(id?._id ?? id));

/** Notified drivers minus the ones who rejected the ride. */
export const activeNotifiedDriverIds = (ride: TRideDriverLists | null | undefined): string[] => {
  if (!ride) return [];
  const rejected = new Set(toIdStrings(ride.rejectedDriverIds));
  return toIdStrings(ride.notifiedDriverIds).filter((id) => !rejected.has(id));
};

/** Has this driver rejected the ride? (Ride document already loaded.) */
export const hasRejectedRide = (
  ride: Pick<TRideDriverLists, 'rejectedDriverIds'> | null | undefined,
  driverId: string,
): boolean => toIdStrings(ride?.rejectedDriverIds).includes(String(driverId));

/**
 * Has this driver rejected the ride? Checks the Redis set first (the old
 * source, with a TTL) and then the ride's `rejectedDriverIds`, which has none.
 */
export const isRideRejectedByDriver = async (
  redis: any,
  rideId: string,
  driverId: string,
): Promise<boolean> => {
  if (await redis.sismember(`ride:rejected:${rideId}`, driverId)) return true;
  if (!Types.ObjectId.isValid(rideId) || !Types.ObjectId.isValid(driverId)) return false;
  return !!(await Ride.exists({ _id: rideId, rejectedDriverIds: new Types.ObjectId(driverId) }));
};
