// handlers/driver/driverCancelRide.handler.ts
import { getRedisClient } from '../../../config/redis.config';
import {
  CANCELLED_BY,
  RIDE_STATUS,
  RIDE_TYPE,
} from '../../../modules/ride/ride.constant';
import {
  DRIVER_CANCEL_BLOCKING_PASSENGER_STATUSES,
  PASSENGER_STATUS,
} from '../../../modules/passenger/passenger.constant';
import { BOOKING_STATUS, PAYMENT_STATUS } from '../../../modules/booking/booking.constant';
import {
  REFUND_STATUS,
  REFUND_TYPE,
} from '../../../modules/refund/refund.constant';
import { Ride } from '../../../modules/ride/ride.model';
import { Passenger } from '../../../modules/passenger/passenger.model';
import { Booking } from '../../../modules/booking/booking.model';
import { Refund } from '../../../modules/refund/refund.model';
import { revertDriverEarningIfCredited } from '../../../utils/driverEarning.utils';
import { Payment } from '../../../modules/payment/payment.model';
import { PaymentService } from '../../../modules/payment/payment.service';
import { modeType } from '../../../modules/notification/notification.interface';
import { notifyUserPushInBackground } from '../../../utils/notifyUser.utils';
import { TSocket } from '../../interface/index.interface';
import { getIO } from '../../socket.init';
import eventHandler from '../../utils/eventHandler';
import { refundToWallet } from '../../../utils/splitFare.utils';
import { settleCancellationFeesOnRideCancel } from '../../../utils/cancellationFee.utils';

const ACTIVE_PASSENGER_STATUSES = [
  PASSENGER_STATUS.confirmed,
  PASSENGER_STATUS.driver_arrived,
  PASSENGER_STATUS.in_progress,
  PASSENGER_STATUS.picked_up,
];

// Helper: cancel single passenger booking + refund + notify.
// Atomic claim: the passenger is moved out of `claimStatuses` before any money
// moves, so two concurrent cancels (driver or rider) never both refund. The
// loser gets `claimed: false` and must not touch the passenger.
const cancelBookingWithRefund = async (
  passengerId: any,
  rideId: string,
  driverId: string,
  reason: string,
  io: any,
  claimStatuses: string[] = ACTIVE_PASSENGER_STATUSES,
) => {
  const passenger: any = await Passenger.findOneAndUpdate(
    { _id: passengerId, status: { $in: claimStatuses as any[] } },
    { $set: { status: PASSENGER_STATUS.cancelled } },
    { returnDocument: 'before' },
  )
    .select('userId status')
    .lean();
  if (!passenger) return { refundAmount: 0, userId: undefined, claimed: false };

  const booking = await Booking.findOne({ passengerId });

  let paidAmount = 0;
  let payment: any = null;

  try {
    if (booking) {
      const paymentForAuthorization = await Payment.findOne({ booking: booking._id });
      const hasAuthorizedHold =
        paymentForAuthorization &&
        [PAYMENT_STATUS.authorized, PAYMENT_STATUS.requires_reauthorization].includes(
          paymentForAuthorization.status as any
        );

      if (hasAuthorizedHold) {
        await PaymentService.cancelAuthorizedBookingPayment(booking._id.toString());
      }

      // A booking already refunded by an earlier attempt must never be paid out twice.
      const alreadyRefunded = booking.paymentStatus === PAYMENT_STATUS.refunded;
      paidAmount = hasAuthorizedHold || alreadyRefunded ? 0 : booking.amountPaid ?? 0;

      // Credit the rider first. If this fails nothing is finalised, so a retry runs the refund once.
      if (paidAmount > 0 && passenger?.userId) {
        await refundToWallet(
          passenger.userId.toString(),
          paidAmount,
          'driver_cancelled',
          io,
        );
      }

      booking.bookingStatus = BOOKING_STATUS.cancelled;
      if (!alreadyRefunded) booking.refundAmount = paidAmount;
      if (paidAmount > 0) {
        booking.paymentStatus = PAYMENT_STATUS.refunded;
      } else if (hasAuthorizedHold) {
        booking.paymentStatus = PAYMENT_STATUS.cancelled_authorization as any;
      }
      await booking.save();

      if (paidAmount > 0 && passenger?.userId) {
        payment = await Payment.findOne({ booking: booking._id, status: PAYMENT_STATUS.paid });
        if (payment) {
          payment.status = PAYMENT_STATUS.refunded as any;
          payment.isPaid = false;
          await payment.save();

          // Only reverses money the driver was actually credited (at completion).
          await revertDriverEarningIfCredited({
            rideId,
            driverId,
            amount: payment.providerEarning,
          });
        }

        await Refund.create({
          user: passenger.userId,
          ride: rideId,
          type: REFUND_TYPE.cancel_ride,
          paymentIntentId: booking.transactionId || payment?.transactionId || '',
          amount: paidAmount,
          reason: `Driver cancelled: ${reason}`,
          note: `Ride ${rideId} cancelled by driver`,
          status: REFUND_STATUS.confirmed,
        });
      }
    }
  } catch (err) {
    // Release the claim so a retry runs the refund once.
    await Passenger.updateOne(
      { _id: passengerId, status: PASSENGER_STATUS.cancelled },
      { $set: { status: (passenger as any).status } },
    );
    throw err;
  }

  const refundAmount = paidAmount;
  const notifyMessage =
    refundAmount > 0
      ? 'Your ride has been cancelled by the driver. Refund added to your wallet.'
      : 'Your ride has been cancelled by the driver.';

  if (passenger?.userId) {
    const userId = passenger.userId.toString();

    io.to(`user:${userId}`).emit('ride:cancelled-by-driver', {
      rideId,
      passengerId: passengerId?.toString?.() || passengerId,
      reason: reason || 'Driver cancelled',
      refundAmount,
      message: notifyMessage,
    });

    notifyUserPushInBackground({
      userId,
      message: 'Ride Cancelled by Driver',
      description: notifyMessage,
      reference: rideId,
      modelType: modeType.Ride,
      data: {
        type: 'RIDE_CANCELLED_BY_DRIVER',
        rideId: String(rideId),
        passengerId: String(passengerId),
        refundAmount,
      },
    });
  }

  return { refundAmount, userId: passenger?.userId, claimed: true };
};

// Riders who asked to join an accepted ride and were not answered yet are
// `pending` on it. When the ride is cancelled their card hold is released and
// they are told at once; before, only the no-driver job did that, after the
// pickup time and with the wrong reason.
const cancelPendingJoinRequests = async (
  rideId: string,
  driverId: string,
  reason: string,
  io: any,
) => {
  const waiting = await Passenger.find({
    rideId,
    status: PASSENGER_STATUS.pending,
  }).select('_id');

  for (const passenger of waiting) {
    const { claimed } = await cancelBookingWithRefund(passenger._id, rideId, driverId, reason, io, [
      PASSENGER_STATUS.pending,
    ]);
    if (!claimed) continue;
    await Passenger.findByIdAndUpdate(passenger._id, {
      status: PASSENGER_STATUS.cancelled,
      cancellationReason: reason || 'Driver cancelled entire ride',
      cancelledBy: CANCELLED_BY.driver,
    });
  }
  return waiting.length;
};

// The driver's own record of the cancellation (notification list and push).
// The riders are told in cancelBookingWithRefund.
const notifyDriverOwnCancellation = (driverId: string, rideId: string) => {
  notifyUserPushInBackground({
    userId: driverId,
    message: 'Ride Cancelled',
    description:
      'You cancelled this ride. The passengers have been notified and any payment has been refunded.',
    reference: rideId,
    modelType: modeType.Ride,
    dedupeKey: `driver-cancelled:${rideId}`,
    data: {
      type: 'RIDE_CANCELLED_BY_DRIVER',
      rideId: String(rideId),
      screen: 'ride_details',
    },
  });
};

// ── Helper: cancel entire ride (all active passengers) ──
const cancelEntireRide = async (
  rideId: string,
  driverId: string,
  reason: string,
  io: any,
  redis: any,
) => {
  const activePassengers = await Passenger.find({
    rideId,
    status: { $in: ACTIVE_PASSENGER_STATUSES },
  }).select('_id userId requestedSeats');

  let totalRefunded = 0

  // Cancel all passengers + refund
  for (const passenger of activePassengers) {
    const { refundAmount, claimed } = await cancelBookingWithRefund(
      passenger._id,
      rideId,
      driverId,
      reason,
      io,
    );
    if (!claimed) continue;

    totalRefunded += refundAmount

    await Passenger.findByIdAndUpdate(passenger._id, {
      status: PASSENGER_STATUS.cancelled,
      cancellationReason: reason || 'Driver cancelled entire ride',
      cancelledBy: CANCELLED_BY.driver,
    });
  }
  await cancelPendingJoinRequests(rideId, driverId, reason, io);

  // Cancel the ride itself
  await Ride.findByIdAndUpdate(rideId, {
    status: RIDE_STATUS.cancelled,
    cancellationReason: reason || 'Driver cancelled entire ride',
    cancelledBy: CANCELLED_BY.driver,
    cancelledAt: new Date(),
  });
  // The driver ended the ride: late-cancellation fees go back to the riders.
  await settleCancellationFeesOnRideCancel(rideId, 'riders', io);

  // Redis cleanup
  await Promise.all([
    redis.del(`ride:active:${rideId}`),
    redis.del(`ride:request:${rideId}`),
    redis.del(`driver:${driverId}:activeRide`),
    redis.zrem('ride:matching:queue', rideId),
    redis.hset(`driver:${driverId}:details`, 'bookedSeats', 0),
  ]);

  return {
    cancelledPassengerCount: activePassengers.length,
    totalRefunded,
  };
};

export const driverCancelRideHandler = eventHandler<any>(
  async (socket: TSocket, data: any, callback?: any) => {
    const { rideId, passengerId, reason = '' } = data;
    const driverId = socket.auth?._id?.toString();

    if (!driverId || !rideId)
      return callback?.({ success: false, message: 'Missing required fields' });

    const ride = await Ride.findById(rideId);
    if (!ride) return callback?.({ success: false, message: 'Ride not found' });
    if (ride.driverId?.toString() !== driverId)
      return callback?.({ success: false, message: 'Not assigned to this ride' });

    const cancellableStatuses = [RIDE_STATUS.accepted, RIDE_STATUS.started];
    if (!cancellableStatuses.includes(ride.status as any))
      return callback?.({ success: false, message: 'Cannot cancel now' });

    // Client rule (Dec 2026): the driver may cancel an ongoing ride when
    // necessary, also with riders on board. They are refunded in full, as in
    // every other driver cancellation, and the driver earns nothing.
    // B-23 still holds from the first drop-off on: that rider's trip is
    // delivered and charged, and a ride flipped to "cancelled" would leave the
    // money stuck (complete-trip refuses a cancelled ride, so the driver was
    // never paid). The ride then has to be completed.
    const deliveredPassenger = await Passenger.exists({
      rideId,
      status: { $in: DRIVER_CANCEL_BLOCKING_PASSENGER_STATUSES },
    });
    if (deliveredPassenger)
      return callback?.({
        success: false,
        code: 'CANNOT_CANCEL_AFTER_DROP_OFF',
        message:
          'You cannot cancel a ride after a passenger has been dropped off. Complete the ride instead.',
      });

    const redis = getRedisClient();
    const io = getIO();

    const redisCleanup = async () => {
      await Promise.all([
        redis.del(`ride:active:${rideId}`),
        redis.del(`ride:request:${rideId}`),
        redis.del(`driver:${driverId}:activeRide`),
        redis.zrem('ride:matching:queue', rideId),
      ]);
    };

    // ── PRIVATE RIDE ──
    if (ride.type === RIDE_TYPE.private) {
      const passenger = passengerId
        ? await Passenger.findOne({
            _id: passengerId,
            rideId,
            status: { $in: ACTIVE_PASSENGER_STATUSES },
          })
        : await Passenger.findOne({
            rideId,
            status: { $in: ACTIVE_PASSENGER_STATUSES },
          });

      if (!passenger)
        return callback?.({ success: false, message: 'No active passenger found' });

      const { refundAmount, claimed } = await cancelBookingWithRefund(
        passenger._id,
        rideId,
        driverId,
        reason,
        io,
      );
      // A concurrent cancel already took this booking: answer as for a cancelled ride.
      if (!claimed) return callback?.({ success: false, message: 'Cannot cancel now' });

      await Passenger.findByIdAndUpdate(passenger._id, {
        status: PASSENGER_STATUS.cancelled,
        cancellationReason: reason || 'Driver cancelled',
        cancelledBy: CANCELLED_BY.driver,
      });

      await Ride.findByIdAndUpdate(rideId, {
        status: RIDE_STATUS.cancelled,
        cancellationReason: reason || 'Driver cancelled',
        cancelledBy: CANCELLED_BY.driver,
        cancelledAt: new Date(),
      });
      // The driver ended the ride: late-cancellation fees go back to the riders.
      await settleCancellationFeesOnRideCancel(rideId, 'riders', io);

      await redis.hincrby(
        `driver:${driverId}:details`,
        'bookedSeats',
        -(passenger.requestedSeats || 1),
      );
      await redisCleanup();
      notifyDriverOwnCancellation(driverId, rideId);

      return callback?.({
        success: true,
        message: 'Private ride cancelled',
        data: { passengerCount: 1, rideCancelled: true, refundAmount },
      });
    }

    // ── SPLIT RIDE ──
    if (ride.type === RIDE_TYPE.split) {

      // ✅ Case 1: passengerId নেই ──- পুরো ride cancel করো
      if (!passengerId) {
        // Atomic claim on the ride: of two concurrent whole-ride cancels only
        // one goes on; the other answers as for a cancelled ride.
        const claimedRide = await Ride.findOneAndUpdate(
          { _id: rideId, status: { $in: cancellableStatuses } },
          { $set: { status: RIDE_STATUS.cancelled } },
          { returnDocument: 'before' },
        )
          .select('status')
          .lean();
        if (!claimedRide) return callback?.({ success: false, message: 'Cannot cancel now' });

        let result: Awaited<ReturnType<typeof cancelEntireRide>>;
        try {
          result = await cancelEntireRide(rideId, driverId, reason, io, redis);
        } catch (err) {
          // Release the claim so the driver can retry (riders already
          // refunded are cancelled and are not refunded again).
          await Ride.updateOne(
            { _id: rideId, status: RIDE_STATUS.cancelled },
            { $set: { status: (claimedRide as any).status } },
          );
          throw err;
        }
        const { cancelledPassengerCount, totalRefunded } = result;

        // Notify driver
        io.to(`driver:${driverId}`).emit('ride:cancelled-by-driver', {
          rideId,
          reason: reason || 'Driver cancelled entire ride',
          message: `Entire ride cancelled. ${cancelledPassengerCount} passenger(s) notified and refunded.`,
        });
        notifyDriverOwnCancellation(driverId, rideId);

        return callback?.({
          success: true,
          message: `Entire split ride cancelled. ${cancelledPassengerCount} passenger(s) affected.`,
          data: {
            rideCancelled: true,
            cancelledPassengerCount,
            totalRefunded,
          },
        });
      }

      // Case 2: passengerId আছে — শুধু সেই passenger cancel করো
      const passenger = await Passenger.findOne({
        _id: passengerId,
        rideId,
        status: { $in: ACTIVE_PASSENGER_STATUSES },
      });

      if (!passenger)
        return callback?.({ success: false, message: 'Passenger not found or not active' });

      const { refundAmount, claimed } = await cancelBookingWithRefund(
        passenger._id,
        rideId,
        driverId,
        reason,
        io,
      );
      if (!claimed) {
        // A concurrent cancel already took this passenger: answer as a repeated cancel does.
        const current = await Ride.findById(rideId).select('status').lean();
        return callback?.(
          current && cancellableStatuses.includes(current.status as any)
            ? { success: false, message: 'Passenger not found or not active' }
            : { success: false, message: 'Cannot cancel now' },
        );
      }

      await Passenger.findByIdAndUpdate(passenger._id, {
        status: PASSENGER_STATUS.cancelled,
        cancellationReason: reason || 'Driver cancelled passenger',
        cancelledBy: CANCELLED_BY.driver,
      });

      await Ride.findByIdAndUpdate(rideId, {
        $inc: {
          bookedSeats:      -(passenger.requestedSeats  || 1),
          malePassengers:   -(passenger.malePassengers  || 0),
          femalePassengers: -(passenger.femalePassengers || 0),
        },
      });

      await redis.hincrby(
        `driver:${driverId}:details`,
        'bookedSeats',
        -(passenger.requestedSeats || 1),
      );

      // Remaining active passengers except the one just cancelled
      const remainingPassengers = await Passenger.find({
        rideId,
        _id: { $ne: passenger._id },
        status: { $in: ACTIVE_PASSENGER_STATUSES },
      }).select('_id userId requestedSeats malePassengers femalePassengers');

      const updatedRide = await Ride.findById(rideId)
        .select('bookedSeats totalSeats')
        .lean();
      const remainingSeats =
        (updatedRide?.totalSeats ?? 0) - (updatedRide?.bookedSeats ?? 0);

      // ≤1 left → cancel whole ride + refund/notify remaining passenger(s)
      let rideCancelled = false;
      if (remainingPassengers.length <= 1) {
        for (const p of remainingPassengers) {
          const { claimed } = await cancelBookingWithRefund(
            p._id,
            rideId,
            driverId,
            reason || 'Only one passenger remaining. Ride cancelled.',
            io,
          );
          if (!claimed) continue;
          await Passenger.findByIdAndUpdate(p._id, {
            status: PASSENGER_STATUS.cancelled,
            cancellationReason:
              remainingPassengers.length === 0
                ? 'No passengers left'
                : 'Only one passenger remaining. Ride cancelled.',
            cancelledBy: CANCELLED_BY.driver,
          });
        }

        await Ride.findByIdAndUpdate(rideId, {
          status: RIDE_STATUS.cancelled,
          cancellationReason:
            remainingPassengers.length === 0
              ? 'No passengers left'
              : 'Only one passenger remaining. Ride cancelled.',
          cancelledBy: CANCELLED_BY.driver,
          cancelledAt: new Date(),
        });
        await cancelPendingJoinRequests(
          rideId,
          driverId,
          reason || 'Only one passenger remaining. Ride cancelled.',
          io,
        );
        // The driver ended the ride: late-cancellation fees go back to the riders.
        await settleCancellationFeesOnRideCancel(rideId, 'riders', io);
        await redisCleanup();
        notifyDriverOwnCancellation(driverId, rideId);
        rideCancelled = true;
      } else {
        // Notify co-passengers that one rider was removed
        for (const p of remainingPassengers) {
          const userId = p.userId.toString();
          io.to(`user:${userId}`).emit('ride:co-passenger-cancelled', {
            rideId,
            cancelledPassengerId: passenger._id,
            remainingSeats,
            message: 'A passenger has been removed by the driver.',
          });

          notifyUserPushInBackground({
            userId,
            message: 'Passenger Removed',
            description:
              'A passenger has been removed from your split ride by the driver.',
            reference: rideId,
            modelType: modeType.Ride,
            data: {
              type: 'CO_PASSENGER_REMOVED_BY_DRIVER',
              rideId: String(rideId),
              cancelledPassengerId: String(passenger._id),
            },
          });
        }
      }

      return callback?.({
        success: true,
        message: rideCancelled
          ? 'Only one passenger remaining. Ride cancelled.'
          : 'Passenger cancelled from split ride.',
        data: {
          remainingPassengers: rideCancelled ? 0 : remainingPassengers.length,
          rideCancelled,
          refundAmount,
        },
      });
    }

    return callback?.({ success: false, message: 'Unknown ride type' });
  },
);

