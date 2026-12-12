// handlers/driver/driverRejectRide.handler.ts
import { getRedisClient } from '../../../config/redis.config';
import { RIDE_STATUS, RIDE_TYPE } from '../../../modules/ride/ride.constant';
import { PASSENGER_STATUS } from '../../../modules/passenger/passenger.constant';
import { Ride } from '../../../modules/ride/ride.model';
import { Passenger } from '../../../modules/passenger/passenger.model';
import { TSocket } from '../../interface/index.interface';
import { getIO } from '../../socket.init';
import eventHandler from '../../utils/eventHandler';
import { getDepartureDateTime } from '../../../utils/rideSchedule.utils';
import { logger } from '../../../config/logger.config';

/** One structured log line per reject attempt. */
const logRejectOutcome = (rideId: unknown, driverId: unknown, outcome: string) => {
  try {
    logger.info(
      JSON.stringify({
        event: 'driver_reject_ride',
        rideId: rideId ? String(rideId) : null,
        driverId: driverId ? String(driverId) : null,
        outcome,
      }),
    );
  } catch {
    /* logging must never break the reject */
  }
};

export const driverRejectRideHandler = eventHandler<any>(
  async (socket: TSocket, data: any, callback?: any) => {
    const rideId = data?.rideId;
    const driverId = socket.auth?._id?.toString();
    let outcome = 'error';
    const respond = (result: string, payload: Record<string, any>): void => {
      outcome = result;
      callback?.(payload);
    };
    try {
      await rejectRide(socket, data, respond);
    } finally {
      logRejectOutcome(rideId, driverId, outcome);
    }
  }
);

const rejectRide = async (
  socket: TSocket,
  data: any,
  respond: (outcome: string, payload: Record<string, any>) => void,
): Promise<void> => {
    const { rideId, passengerId, reason = '' } = data;
    const driverId = socket.auth?._id?.toString();

    if (!driverId || !rideId)
      return respond('missing_fields', { success: false, message: 'Missing required fields' });

    // Only a driver socket may reject a ride; a rider must not be able to unset the driver.
    if (socket.auth?.role !== 'provider')
      return respond('not_authorized', { success: false, message: 'You are not authorized' });

    const ride = await Ride.findById(rideId);
    if (!ride || ride.status !== RIDE_STATUS.pending)
      return respond(ride ? 'ride_not_pending' : 'ride_not_found', {
        success: false,
        message: 'Ride already accepted or cancelled',
      });

    const redis = getRedisClient();
    const io = getIO();

    // ── Helper: add driver to rejected list ───────────────────────────────────
    const markRejected = async () => {
      await redis.sadd(`ride:rejected:${rideId}`, driverId);
      const departureMs = getDepartureDateTime(
        ride.departureDate,
        ride.departureTime,
      ).getTime();
      const ttlSeconds = Math.max(
        1800,
        Math.floor((departureMs - Date.now()) / 1000) + 7200
      );
      await redis.expire(`ride:rejected:${rideId}`, ttlSeconds);
    };

    // Only a ride that is still pending and not held by another driver may be
    // changed by this reject.
    const stillOpenForDriver = {
      _id: rideId,
      status: RIDE_STATUS.pending,
      $or: [
        { driverId: { $exists: false } },
        { driverId: null },
        { driverId },
      ],
    };

    // ── PRIVATE RIDE ──────────────────────────────────────────────────────────
    if (ride.type === RIDE_TYPE.private) {
      const passenger = passengerId
        ? await Passenger.findOne({
            _id: passengerId,
            rideId,
            // status: PASSENGER_STATUS.pending,
          })
        : await Passenger.findOne({ rideId, status: PASSENGER_STATUS.pending });
      if (!passenger) {
        return respond('passenger_not_found', {
          success: false,
          message: 'Passenger not found or already processed',
        });
      }

      await markRejected();

      // The ride was read above without a lock: another driver may have accepted
      // it, or the rider cancelled it, since then. The status guard in the filter
      // keeps a late reject from unsetting the accepted driver.
      // The driver stays on notifiedDriverIds (who was offered the ride) and is
      // listed on rejectedDriverIds, which every dispatch and event path skips.
      const released = await Ride.updateOne(stillOpenForDriver, {
        $addToSet: { rejectedDriverIds: driverId },
        $unset: {
          driverId: '',
          vehicleId: '',
        },
      });
      if (!released.matchedCount) {
        return respond('stale_ride_changed', {
          success: false,
          message: 'Ride already accepted or cancelled',
        });
      }

      io.to(`user:${passenger.userId}`).emit('ride:driver-rejected', {
        rideId,
        passengerId: passenger._id,
        reason: reason || 'Driver is busy',
        searchingAgain: true,
        rideCancelled: false,
      });

      await redis.hset(`ride:request:${rideId}`, {
        matchingStatus: 'driver_rejected_waiting_for_fallback',
        lastRejectedDriverId: driverId,
        lastRejectedAt: Date.now().toString(),
      });

      return respond('rejected_private', {
        success: true,
        message: 'Private ride rejection recorded. Ride remains pending for fallback matching.',
        data: { passengerCount: passenger ? 1 : 0, rideCancelled: false },
      });
    }

    // ── SPLIT RIDE ────────────────────────────────────────────────────────────
    if (ride.type === RIDE_TYPE.split) {
      // The ride is still pending here, so no driver owns it yet. A decline only
      // means "not for me": this driver stops seeing the card and the riders
      // keep their bookings for the other drivers, as for a private ride.
      //
      // Accept-failed bug: a decline that carried a passengerId (the request card
      // row `_id` IS a passenger id) used to mark that rider `rejected` and, when
      // they were the only rider, cancel the whole ride. No other notified driver
      // was told, so their still-visible card failed with "already accepted or
      // cancelled". The rider was told "searching again" while the ride was dead
      // and their card hold was never released.
      await markRejected();
      const declined = await Ride.updateOne(stillOpenForDriver, {
        $addToSet: { rejectedDriverIds: driverId },
      });
      if (!declined.matchedCount) {
        return respond('stale_ride_changed', {
          success: false,
          message: 'Ride already accepted or cancelled',
        });
      }
      return respond('declined_split', {
        success: true,
        message: 'Ride declined. It stays available to other drivers.',
        data: { rideCancelled: false, ...(passengerId ? { passengerId } : {}) },
      });
    }

    return respond('unknown_ride_type', { success: false, message: 'Unknown ride type' });
};




