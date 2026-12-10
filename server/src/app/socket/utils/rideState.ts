import { Passenger } from '../../modules/passenger/passenger.model';
import { Ride } from '../../modules/ride/ride.model';
import { PASSENGER_STATUS } from '../../modules/passenger/passenger.constant';
import { RIDE_STATUS } from '../../modules/ride/ride.constant';
import { USER_ROLE } from '../../modules/user/user.constant';
import { recordAppError } from '../../modules/liveLogs/liveLogs.utils';

/**
 * `ride:state`: the full current state of the user's active ride, sent to a
 * socket right after it (re)connects and on request (`ride:get-state`).
 *
 * Events emitted while a socket was down are not replayed, so after a reconnect
 * the app can be showing an old screen ("waiting for driver" after the driver
 * arrived). This one event carries everything needed to rebuild the screen.
 * It is additive: app builds that do not listen for it ignore it.
 * Payload contract: docs/SOCKET_RIDE_STATE.md.
 */
export const RIDE_STATE_EVENT = 'ride:state';

const ACTIVE_PASSENGER_STATUSES = [
  PASSENGER_STATUS.pending,
  PASSENGER_STATUS.confirmed,
  PASSENGER_STATUS.driver_arrived,
  PASSENGER_STATUS.in_progress,
  PASSENGER_STATUS.picked_up,
];
const ACTIVE_DRIVER_RIDE_STATUSES = [RIDE_STATUS.pending, RIDE_STATUS.accepted, RIDE_STATUS.started];

export type TActiveRide = { rideId: string; passengerId?: string; passengerStatus?: string };

export type TRideState = {
  rideId: string;
  role: 'driver' | 'rider';
  /** Why it was sent: after a (re)connect, or as the answer to ride:get-state. */
  reason: 'connect' | 'request';
  /** Ride.status: pending | accepted | started | completed | cancelled … */
  status: string;
  /** Rider only: the rider's own passenger record on this ride. */
  passengerId?: string;
  passengerStatus?: string;
  /** Same object as `data` of REST GET /api/v1/ride/:id for this user. */
  ride: Record<string, unknown>;
  /** ISO time the snapshot was built; ignore a snapshot older than one already applied. */
  serverTime: string;
};

/**
 * The ride this user is on right now, or null.
 * Rider: their active passenger record. Driver: their active ride.
 */
export const findActiveRide = async (userId: string, isDriver: boolean): Promise<TActiveRide | null> => {
  if (isDriver) {
    const ride = await Ride.findOne({ driverId: userId, status: { $in: ACTIVE_DRIVER_RIDE_STATUSES } })
      .select('_id')
      .lean();
    return ride?._id ? { rideId: String(ride._id) } : null;
  }
  const passenger: any = await Passenger.findOne({ userId, status: { $in: ACTIVE_PASSENGER_STATUSES } })
    .select('rideId status')
    .lean();
  return passenger?.rideId
    ? {
        rideId: String(passenger.rideId),
        passengerId: passenger._id ? String(passenger._id) : undefined,
        passengerStatus: passenger.status,
      }
    : null;
};

export const buildRideState = async (
  userId: string,
  role: string | undefined,
  active: TActiveRide,
  reason: TRideState['reason'],
): Promise<TRideState> => {
  // Loaded lazily: ride.service pulls in most of the app, and socket.init.ts
  // (which imports this file) is loaded while the app is still being wired.
  const { RideService } = await import('../../modules/ride/ride.service');
  const ride: any = await RideService.getRideById(active.rideId, { userId, role });
  const isDriver = role === USER_ROLE.provider;
  return {
    rideId: active.rideId,
    role: isDriver ? 'driver' : 'rider',
    reason,
    status: String(ride?.status ?? ''),
    ...(isDriver ? {} : { passengerId: active.passengerId, passengerStatus: active.passengerStatus }),
    ride,
    serverTime: new Date().toISOString(),
  };
};

/**
 * Sends the snapshot to one socket. Never throws: a failed snapshot must not
 * disconnect a socket that is otherwise set up correctly.
 */
export const emitRideState = async (
  socket: { emit: (event: string, ...args: any[]) => any; connected?: boolean },
  userId: string,
  role: string | undefined,
  active: TActiveRide,
): Promise<void> => {
  try {
    const state = await buildRideState(userId, role, active, 'connect');
    if (socket.connected === false) return;
    socket.emit(RIDE_STATE_EVENT, state);
  } catch (error: any) {
    console.error(`ride:state snapshot failed for ${userId}:`, error?.message);
    recordAppError('socket', 'ride:state snapshot failed', error);
  }
};
