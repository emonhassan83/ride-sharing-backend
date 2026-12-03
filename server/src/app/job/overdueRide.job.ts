// jobs/overdueRide.job.ts
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { Passenger } from '../modules/passenger/passenger.model';
import { RIDE_STATUS } from '../modules/ride/ride.constant';
import { Ride } from '../modules/ride/ride.model';
import { UPCOMING_GRACE_MINUTES } from '../modules/ride/ride.service';
import { modeType } from '../modules/notification/notification.interface';
import { notifyUserPush } from '../utils/notifyUser.utils';
import { formatRideLocalDate, resolveDepartureAt } from '../utils/rideSchedule.utils';

const BATCH_SIZE = 50;
const STALE_NOTICE_MS = 24 * 60 * 60 * 1000;

/**
 * An accepted ride the driver never started drops out of "Upcoming" once the
 * pickup time plus the grace period has passed. Nobody was told, so the rider
 * just found the booking gone. Riders and the driver are now notified once.
 */
export const notifyOverdueAcceptedRides = async () => {
  const now = new Date();
  const rides = await Ride.find({
    status: RIDE_STATUS.accepted,
    departureDate: { $lte: formatRideLocalDate(now) },
    overdueNotifiedAt: null,
  })
    .select('_id driverId departureDate departureTime departureAt')
    .sort({ departureDate: 1, departureTime: 1 })
    .limit(BATCH_SIZE)
    .lean();

  for (const ride of rides) {
    try {
      const overdueAt = resolveDepartureAt(ride as any).getTime() + UPCOMING_GRACE_MINUTES * 60_000;
      if (overdueAt > now.getTime()) continue;

      // Rides that went overdue long ago (before this notice existed) are
      // marked without messaging anyone about a trip from days back.
      if (now.getTime() - overdueAt > STALE_NOTICE_MS) {
        await Ride.updateOne({ _id: ride._id }, { overdueNotifiedAt: now });
        continue;
      }

      // Claim first so an overlapping run cannot notify twice.
      const claimed = await Ride.findOneAndUpdate(
        { _id: ride._id, status: RIDE_STATUS.accepted, overdueNotifiedAt: null },
        { overdueNotifiedAt: now },
        { projection: { _id: 1 } },
      ).lean();
      if (!claimed) continue;

      const riders = await Passenger.find({
        rideId: ride._id,
        status: { $in: [PASSENGER_STATUS.confirmed, PASSENGER_STATUS.driver_arrived] },
      })
        .select('_id userId')
        .lean();

      for (const rider of riders) {
        if (!rider.userId) continue;
        await notifyUserPush({
          userId: String(rider.userId),
          message: 'Ride Not Started',
          description:
            'Your driver did not start this ride at the scheduled pickup time. Please contact support for help with your booking.',
          reference: String(ride._id),
          modelType: modeType.Ride,
          dedupeKey: `ride-overdue:${String(ride._id)}:${String(rider._id)}`,
          data: {
            type: 'RIDE_OVERDUE',
            rideId: String(ride._id),
            passengerId: String(rider._id),
            screen: 'ride_details',
          },
        });
      }

      if (ride.driverId) {
        await notifyUserPush({
          userId: String(ride.driverId),
          message: 'Ride Not Started',
          description:
            'You did not start an accepted ride at its scheduled pickup time. The ride is no longer in your upcoming list.',
          reference: String(ride._id),
          modelType: modeType.Ride,
          dedupeKey: `ride-overdue:${String(ride._id)}:driver`,
          data: { type: 'RIDE_OVERDUE', rideId: String(ride._id), screen: 'ride_details' },
        });
      }
    } catch (error: any) {
      console.error(`Overdue ride notice failed for ${String(ride._id)}:`, error?.message || error);
    }
  }
};
