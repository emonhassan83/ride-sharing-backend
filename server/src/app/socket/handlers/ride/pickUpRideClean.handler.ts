// handlers/ride/pickUpRideClean.handler.ts
import { getRedisClient } from '../../../config/redis.config';
import { RIDE_STATUS, RIDE_TYPE } from '../../../modules/ride/ride.constant';
import { PASSENGER_STATUS } from '../../../modules/passenger/passenger.constant';
import { BOOKING_STATUS } from '../../../modules/booking/booking.constant';
import { Ride } from '../../../modules/ride/ride.model';
import { Passenger } from '../../../modules/passenger/passenger.model';
import { Booking } from '../../../modules/booking/booking.model';
import { Payment } from '../../../modules/payment/payment.model';
import { PAYMENT_STATUS } from '../../../modules/payment/payment.constant';
import { PaymentService } from '../../../modules/payment/payment.service';
import { modeType } from '../../../modules/notification/notification.interface';
import { notifyUserPush } from '../../../utils/notifyUser.utils';
import { TSocket } from '../../interface/index.interface';
import { getIO } from '../../socket.init';
import eventHandler from '../../utils/eventHandler';
import { getEarliestTripStart } from '../../../utils/rideSchedule.utils';
import {
  isPassengerStartOtpVerified,
  sendRideStartOtp,
  verifyRideStartOtp,
} from '../../../utils/rideStartOtp.utils';

export const pickUpRideHandler = eventHandler<any>(
  async (socket: TSocket, data: any, callback?: any) => {
    const { rideId, passengerId, otp } = data || {};
    const driverId = socket.auth?._id?.toString();

    if (!driverId || !rideId) {
      return callback?.({
        success: false,
        code: 'MISSING_FIELDS',
        message: 'Missing required fields: rideId',
      });
    }

    const ride = await Ride.findById(rideId);
    if (!ride) {
      return callback?.({ success: false, code: 'RIDE_NOT_FOUND', message: 'Ride not found' });
    }

    if (ride.driverId?.toString() !== driverId) {
      return callback?.({
        success: false,
        code: 'NOT_ASSIGNED_DRIVER',
        message: 'You are not assigned to this ride',
      });
    }

    if (
      ride.status !== RIDE_STATUS.accepted &&
      ride.status !== RIDE_STATUS.started
    ) {
      return callback?.({
        success: false,
        code: 'INVALID_RIDE_STATUS',
        message: `Cannot pick up passenger when ride status is ${ride.status}`,
        data: { rideStatus: ride.status },
      });
    }

    // B-21: picking up on an accepted ride also starts the trip, so the same
    // server-side start window applies here.
    if (ride.status === RIDE_STATUS.accepted) {
      const earliestStart = await getEarliestTripStart(ride.departureDate, ride.departureTime);
      if (earliestStart) {
        return callback?.({
          success: false,
          code: 'TRIP_START_TOO_EARLY',
          message: 'It is too early to start this trip.',
          data: { earliestStartAt: earliestStart.toISOString() },
        });
      }
    }

    const io = getIO();
    const redis = getRedisClient();

    const passengerQuery: Record<string, any> = {
      rideId,
      status: {
        $in: [
          PASSENGER_STATUS.confirmed,
          PASSENGER_STATUS.driver_arrived,
          PASSENGER_STATUS.in_progress,
        ],
      },
    };
    if (passengerId) {
      passengerQuery._id = passengerId;
    }

    const passengers = await Passenger.find(passengerQuery);
    if (!passengers.length) {
      return callback?.({
        success: false,
        code: 'NO_ACTIVE_PASSENGER',
        message: 'No active passenger found to pick up',
      });
    }

    // ── Verify OTP if provided in payload (SPLIT-051) ─────────────────────────
    if (otp) {
      try {
        await verifyRideStartOtp({
          rideId: String(rideId),
          passengerId: passengerId ? String(passengerId) : passengers[0]._id.toString(),
          otp,
          requesterId: driverId,
          requesterRole: 'provider',
        });
      } catch (otpErr: any) {
        return callback?.({
          success: false,
          code: 'INVALID_OTP',
          requiresOtp: true,
          message:
            otpErr?.message ||
            'Invalid or expired ride start OTP. Please verify the passenger OTP.',
        });
      }
    }

    for (const passenger of passengers) {
      const verified = await isPassengerStartOtpVerified(
        String(rideId),
        passenger._id.toString(),
        passenger,
      );
      if (!verified) {
        try {
          await sendRideStartOtp({
            rideId: String(rideId),
            passengerId: passenger._id.toString(),
            requesterId: driverId,
            requesterRole: 'provider',
          });
        } catch {
          /* ignore send error */
        }

        return callback?.({
          success: false,
          code: 'OTP_REQUIRED',
          requiresOtp: true,
          message:
            'Passenger OTP authorization is required before pickup. An OTP has been sent to the passenger via notification and email.',
          data: {
            rideId: ride._id,
            passengerId: passenger._id,
            requiresOtp: true,
          },
        });
      }
    }

    const now = new Date();
    if (ride.status === RIDE_STATUS.accepted) {
      // Atomic start: only an accepted ride of this driver moves to started, and
      // only the fields below are written. A whole-document save() here used to
      // overwrite a status another request had set meanwhile.
      const startFields: Record<string, any> = {
        status: RIDE_STATUS.started,
        tripStartedAt: now,
      };
      if (ride.type === RIDE_TYPE.split) {
        startFields.splitFareLocked = true;
        startFields.splitFareLockedAt = now;
      }
      const started = await Ride.updateOne(
        { _id: ride._id, status: RIDE_STATUS.accepted, driverId: ride.driverId },
        { $set: startFields },
      );

      if (!started.matchedCount) {
        // Another request changed the ride first. A concurrent pickup that
        // already started it is fine (it also captured the payments); any other
        // status means the ride can no longer be picked up.
        const current = await Ride.findById(ride._id).select('status').lean();
        if (current?.status !== RIDE_STATUS.started) {
          return callback?.({
            success: false,
            code: 'INVALID_RIDE_STATUS',
            message: `Cannot pick up passenger when ride status is ${current?.status}`,
            data: { rideStatus: current?.status },
          });
        }
      } else if (ride.type === RIDE_TYPE.split) {
        const bookings = await Booking.find({
          rideId,
          bookingStatus: { $ne: BOOKING_STATUS.cancelled },
        });
        for (const b of bookings) {
          const payment = await Payment.findOne({ booking: b._id });
          if (payment && payment.status === PAYMENT_STATUS.authorized) {
            try {
              await PaymentService.captureAuthorizedBookingPayment(
                b._id.toString(),
                driverId,
                {
                  incrementRideSeats: false,
                  createChat: false,
                  recalculateSplit: false,
                  updateBookingStatus: false,
                }
              );
            } catch {
              /* ignore capture error */
            }
          }
        }
      }
    }

    for (const passenger of passengers) {
      let wasAlreadyPickedUp =
        passenger.status === PASSENGER_STATUS.picked_up;

      const pickupFields: Record<string, any> = {
        pickedUpAt: now,
        status: PASSENGER_STATUS.picked_up,
      };
      if (passenger.arriveAt) {
        pickupFields.pickupDelaySeconds = Math.max(
          0,
          Math.floor((now.getTime() - new Date(passenger.arriveAt).getTime()) / 1000),
        );
      }

      // Atomic pickup: applies only while the passenger still has the status
      // read above, and writes only the pickup fields (was a whole-document save()).
      const pickedUp = await Passenger.updateOne(
        { _id: passenger._id, status: passenger.status },
        { $set: pickupFields },
      );

      if (pickedUp.matchedCount) {
        Object.assign(passenger, pickupFields);

        await Booking.findOneAndUpdate(
          { passengerId: passenger._id, bookingStatus: { $ne: BOOKING_STATUS.cancelled } },
          { bookingStatus: BOOKING_STATUS.running },
        );

        await redis.rpush(
          `ride:${rideId}:live`,
          JSON.stringify({
            event: 'PASSENGER_PICKED_UP',
            driverId,
            passengerId: passenger._id,
            timestamp: now.getTime(),
          }),
        );
      } else {
        // Changed meanwhile. A concurrent pickup already wrote everything: the
        // events below still go out as before, the push is not repeated.
        // Any other change (e.g. cancelled) must not be overwritten.
        const current = await Passenger.findById(passenger._id).select('status').lean();
        if (current?.status !== PASSENGER_STATUS.picked_up) continue;
        wasAlreadyPickedUp = true;
      }

      io.to(`user:${passenger.userId}`).emit('ride:passenger-picked-up', {
        rideId,
        passengerId: passenger._id,
        driverId,
        pickedUpAt: now,
        message: 'You have been picked up. Your ride has started!',
      });

      io.to(`ride:${rideId}`).emit('ride:trip-started', {
        rideId,
        passengerId: passenger._id,
        driverId,
        startTime: now,
        message: 'Your ride has started. Enjoy the trip!',
      });

      if (!wasAlreadyPickedUp) {
        // Dedupe key: two concurrent pickup taps both saw "not picked up yet"
        // and each sent this push (issue 9).
        notifyUserPush({
          userId: passenger.userId.toString(),
          message: 'Trip Started!',
          description: 'Your ride has started. Enjoy the trip!',
          reference: String(rideId),
          modelType: modeType.Ride,
          dedupeKey: `picked-up:${passenger._id.toString()}`,
          data: {
            type: 'PASSENGER_PICKED_UP',
            rideId: String(rideId),
            passengerId: passenger._id.toString(),
          },
        }).catch(() => {});
      }
    }

    return callback?.({
      success: true,
      message: 'Passenger picked up and ride started successfully',
      data: {
        rideId: ride._id,
        passengerIds: passengers.map((p) => p._id),
        pickedUpAt: now,
      },
    });
  },
);

