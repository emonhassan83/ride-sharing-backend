// jobs/noShowPassengers.job.ts
import { getRedisClient } from '../config/redis.config';
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { Passenger } from '../modules/passenger/passenger.model';
import { Ride } from '../modules/ride/ride.model';
import { RIDE_STATUS } from '../modules/ride/ride.constant';
import { Setting } from '../modules/settings/settings.model';
import { getIO } from '../socket/socket.init';
import { recalculateSplitFares } from '../utils/splitFare.utils';
import { notifyUserPush } from '../utils/notifyUser.utils';
import { modeType } from '../modules/notification/notification.interface';
import { Booking } from '../modules/booking/booking.model';
import { PaymentService } from '../modules/payment/payment.service';
import { settleCancellationFeesOnRideCancel } from '../utils/cancellationFee.utils';

const BATCH_SIZE = 50;

export const checkNoShowPassengers = async (): Promise<void> => {
  try {
    const io = getIO();
    const setting = await Setting.findOne({ key: 'waitingTimeMinutes' }).lean();
    const waitMin = Number(setting?.value ?? 60);
    const cutoff = new Date(Date.now() - waitMin * 60 * 1000);

    const noShows = await Passenger.find({
      status: PASSENGER_STATUS.driver_arrived,
      rideId: { $ne: null },
      arriveAt: { $lte: cutoff },
      isNoShow: { $ne: true },
      pickedUpAt: null,
    })
      .limit(BATCH_SIZE)
      .lean();

    if (!noShows.length) return;

    for (const passenger of noShows) {
      if (!passenger.rideId) continue;
      // Each no-show is handled on its own so one failure does not block the rest of the batch.
      try {
        // ── Release the card hold first ─────────────────────────────────
        // If the release fails the passenger stays driver_arrived, so the next run retries it.
        const booking = await Booking.findOne({ passengerId: passenger._id });
        if (booking) {
          await PaymentService.cancelAuthorizedBookingPayment(booking._id.toString());
        }

        // ── Mark as No-Show ─────────────────────────────────────────────
        await Passenger.findByIdAndUpdate(passenger._id, {
          status: PASSENGER_STATUS.cancelled,
          isNoShow: true,
          cancellationReason: 'no_show',
          cancelledBy: 'system',
        });

        // ── Get Ride & Driver Info ──────────────────────────────────────
        const ride = await Ride.findById(passenger.rideId)
          .select('driverId rideCreatedBy type')
          .lean();

        if (!ride) continue;

        const riderId = passenger.userId?.toString();
        const rideIdStr = passenger.rideId.toString();

        // Real-time + push to rider
        if (riderId) {
          io.to(`user:${riderId}`).emit('ride:no-show', {
            rideId: passenger.rideId,
            passengerId: passenger._id,
            message: 'You were marked as no-show. No refund will be issued.',
          });

          await notifyUserPush({
            userId: riderId,
            message: 'You were marked as No-Show',
            description:
              'You did not show up at the pickup location. No refund will be issued for this ride.',
            reference: rideIdStr,
            modelType: modeType.Ride,
            data: {
              type: 'PASSENGER_NO_SHOW',
              rideId: rideIdStr,
              passengerId: String(passenger._id),
            },
          });
        }

        // Real-time + push to driver
        if (ride.driverId) {
          const driverId = ride.driverId.toString();
          io.to(`driver:${driverId}`).emit('ride:passenger-no-show', {
            rideId: passenger.rideId,
            passengerId: passenger._id,
            message: 'Passenger no-show. You may proceed.',
          });

          await notifyUserPush({
            userId: driverId,
            message: 'Passenger No-Show',
            description:
              'One passenger did not show up. You may proceed with the ride.',
            reference: rideIdStr,
            modelType: modeType.Ride,
            data: {
              type: 'PASSENGER_NO_SHOW',
              rideId: rideIdStr,
              passengerId: String(passenger._id),
            },
          });
        }

        // ── Update Ride Seats ───────────────────────────────────────────
        const freedSeats = passenger.requestedSeats || 1;
        await Ride.findByIdAndUpdate(passenger.rideId, {
          $inc: {
            bookedSeats: -freedSeats,
            malePassengers: -((passenger as any).malePassengers || 0),
            femalePassengers: -((passenger as any).femalePassengers || 0),
          },
        });
        if (ride.driverId) {
          await getRedisClient().hincrby(
            `driver:${ride.driverId}:details`,
            'bookedSeats',
            -freedSeats,
          );
        }

        // ── Recalculate fares for Split Ride ────────────────────────────
        if (ride.type === 'split') {
          await recalculateSplitFares(
            passenger.rideId.toString(),
            'passenger_cancelled',
            io
          );
        }

        // ── Cancel ride if no passengers left ───────────────────────────
        const remaining = await Passenger.countDocuments({
          rideId: passenger.rideId,
          status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
        });

        // Only when nobody is left. With one rider left the ride used to be
        // set to cancelled while that rider stayed active on it (possibly in
        // the car): not cancelled, not refunded, not told. The ride goes on
        // for them, as it does when a co-rider cancels (the driver is told
        // above: "You may proceed with the ride").
        if (remaining === 0) {
          await Ride.findByIdAndUpdate(passenger.rideId, {
            status: RIDE_STATUS.cancelled,
            cancellationReason: 'all_passengers_no_show',
            cancelledBy: 'system',
            cancelledAt: new Date(),
          });
          await settleCancellationFeesOnRideCancel(passenger.rideId, 'driver', io);

          const redis = getRedisClient();
          await Promise.all([
            redis.del(`ride:active:${passenger.rideId}`),
            redis.zrem('ride:matching:queue', passenger.rideId.toString()),
            redis.del(`ride:request:${passenger.rideId}`),
          ]);

          if (ride.driverId) {
            const driverId = ride.driverId.toString();
            const cancelMsg = 'All passengers no-show. Ride cancelled.';

            io.to(`driver:${driverId}`).emit('ride:cancelled', {
              rideId: passenger.rideId,
              message: cancelMsg,
            });

            await notifyUserPush({
              userId: driverId,
              message: 'Ride Cancelled',
              description: cancelMsg,
              reference: rideIdStr,
              modelType: modeType.Ride,
              data: {
                type: 'RIDE_CANCELLED_NO_SHOW',
                rideId: rideIdStr,
              },
            });
          }
        }

        console.log(`🚫 No-show processed: passenger ${passenger._id}`);
      } catch (error) {
        console.error(`❌ No-show processing failed for passenger ${passenger._id}:`, error);
      }
    }
  } catch (error) {
    console.error('❌ checkNoShowPassengers error:', error);
  }
};

