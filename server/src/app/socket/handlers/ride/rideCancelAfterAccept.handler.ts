// handlers/ride/rideCancelAfterAccept.handler.ts
import { getRedisClient } from '../../../config/redis.config';
import { RIDE_STATUS, CANCELLED_BY, RIDE_TYPE } from '../../../modules/ride/ride.constant';
import { BOOKING_STATUS, PAYMENT_STATUS } from '../../../modules/booking/booking.constant';
import { PASSENGER_STATUS } from '../../../modules/passenger/passenger.constant';
import { Ride } from '../../../modules/ride/ride.model';
import { Passenger } from '../../../modules/passenger/passenger.model';
import { Booking } from '../../../modules/booking/booking.model';
import { revertDriverEarningIfCredited } from '../../../utils/driverEarning.utils';
import { Refund } from '../../../modules/refund/refund.model';
import { Payment } from '../../../modules/payment/payment.model';
import { PaymentService } from '../../../modules/payment/payment.service';
import { REFUND_STATUS, REFUND_TYPE } from '../../../modules/refund/refund.constant';
import { modeType } from '../../../modules/notification/notification.interface';
import { notifyUserPushInBackground } from '../../../utils/notifyUser.utils';
import { TSocket } from '../../interface/index.interface';
import { getIO } from '../../socket.init';
import eventHandler from '../../utils/eventHandler';
import { getDepartureDateTime } from '../../../utils/rideSchedule.utils';
import {
  calculateCancellationRefund,
  recalculateSplitFares,
  refundToWallet,
  transferRideOwnership,
} from '../../../utils/splitFare.utils';
import {
  SPLIT_FREE_CANCELLATION_REASON,
  SPLIT_LATE_CANCELLATION_REASON,
  captureCancellationFeeFromHold,
  computeSplitDiscountFee,
  getSplitLateCancellation,
  isFreeSplitCancellation,
  keepCancellationFeeFromPayment,
  recordCancellationFeeOnRide,
  settleCancellationFeesOnRideCancel,
} from '../../../utils/cancellationFee.utils';
import { roundMoney } from '../../../utils/fareMath.utils';

// Statuses a rider may still cancel from (a picked-up rider cannot).
const RIDER_CANCELLABLE_STATUSES = [
  PASSENGER_STATUS.pending,
  PASSENGER_STATUS.confirmed,
  PASSENGER_STATUS.driver_arrived,
  PASSENGER_STATUS.in_progress,
];

// A cancel that lost the claim to a concurrent one answers exactly as a
// repeated cancel does once the other has finished.
const lostCancelClaimResponse = async (rideId: string, passengerId: any) => {
  const current = await Passenger.findById(passengerId).select('status').lean();
  if ((current as any)?.status === PASSENGER_STATUS.picked_up)
    return {
      success: false,
      code: 'CANNOT_CANCEL_AFTER_PICKUP',
      message: 'You cannot cancel a ride after you have been picked up.',
    };
  const ride = await Ride.findById(rideId).select('type status').lean();
  if (!ride) return { success: false, message: 'Ride not found' };
  if (
    ride.type === RIDE_TYPE.private ||
    ![RIDE_STATUS.accepted, RIDE_STATUS.started].includes(ride.status as any)
  )
    return { success: false, message: 'Cannot cancel at this stage' };
  return { success: false, message: 'No active booking found' };
};

// Helper: notify driver (socket + FCM + in-app)
const notifyDriver = async (
  io:        any,
  driverId:  string,
  rideId:    string,
  message:   string,
  extra?:    Record<string, any>,
) => {
  io.to(`driver:${driverId}`).emit('ride:cancelled-by-rider', {
    rideId,
    message,
    ...extra,
  });

  notifyUserPushInBackground({
    userId: driverId,
    message: 'Ride Cancelled by Rider',
    description: message,
    reference: rideId,
    modelType: modeType.Ride,
    data: {
      type: 'RIDE_CANCELLED_BY_RIDER',
      rideId: String(rideId),
    },
  });
};

// When a split ride is cancelled although a rider is still on it (the ride could not be handed
// to them), that rider did not choose to cancel: cancel them, release or fully refund their
// payment, and tell them.
const cancelRemainingPassengers = async (
  io: any,
  redis: any,
  ride: { driverId?: any },
  rideId: string,
  excludePassengerId: any,
) => {
  const remaining = await Passenger.find({
    rideId,
    _id: { $ne: excludePassengerId },
    status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
  });

  const message = 'Ride was cancelled because not enough passengers remained.';

  for (const p of remaining) {
    const riderId = p.userId?.toString();
    let refunded = 0;

    const booking = await Booking.findOne({ passengerId: p._id });
    if (booking) {
      const payment = await Payment.findOne({ booking: booking._id });
      const hasAuthorizedHold =
        !!payment &&
        [PAYMENT_STATUS.authorized, PAYMENT_STATUS.requires_reauthorization].includes(payment.status as any);

      if (hasAuthorizedHold) {
        await PaymentService.cancelAuthorizedBookingPayment(booking._id.toString());
      }

      const alreadyRefunded = booking.paymentStatus === PAYMENT_STATUS.refunded;
      const paid = hasAuthorizedHold || alreadyRefunded ? 0 : booking.amountPaid ?? 0;

      // Credit the rider first; the booking is only finalised once the money is back.
      if (paid > 0 && riderId) {
        await refundToWallet(riderId, paid, 'cancel_not_enough_passengers', io);
        refunded = paid;
      }

      booking.bookingStatus = BOOKING_STATUS.cancelled;
      if (refunded > 0) {
        booking.refundAmount = refunded;
        booking.paymentStatus = PAYMENT_STATUS.refunded as any;
      }
      await booking.save();

      if (refunded > 0) {
        if (payment && payment.status === PAYMENT_STATUS.paid) {
          payment.status = PAYMENT_STATUS.refunded as any;
          payment.isPaid = false;
          await payment.save();

          // Only reverses money the driver was actually credited (at completion).
          await revertDriverEarningIfCredited({
            rideId,
            driverId: ride.driverId,
            amount: payment.providerEarning,
          });
        }

        await Refund.create({
          user: p.userId,
          ride: rideId,
          type: REFUND_TYPE.cancel_ride,
          paymentIntentId: booking.transactionId || payment?.transactionId || '',
          amount: refunded,
          reason: 'Ride cancelled: not enough passengers remained',
          note: `Ride ${rideId} cancelled after another rider left`,
          status: REFUND_STATUS.confirmed,
        });
      }
    }

    await Passenger.findByIdAndUpdate(p._id, {
      status:             PASSENGER_STATUS.cancelled,
      cancellationReason: 'Only one passenger remaining. Ride cancelled.',
      cancelledBy:        CANCELLED_BY.system,
      refundAmount:       refunded,
    });

    if (ride.driverId) {
      await redis.hincrby(
        `driver:${ride.driverId}:details`,
        'bookedSeats',
        -(p.requestedSeats || 1),
      );
    }

    if (!riderId) continue;

    io.to(`user:${riderId}`).emit('ride:cancelled', {
      rideId,
      message,
      refundAmount: refunded,
    });

    notifyUserPushInBackground({
      userId: riderId,
      message: 'Ride Cancelled',
      description: message,
      reference: rideId,
      modelType: modeType.Ride,
      data: { type: 'RIDE_CANCELLED', rideId: String(rideId) },
    });
  }
};

export const rideCancelAfterAcceptHandler = eventHandler<any>(
  async (socket: TSocket, data: any, callback?: any) => {
    const { rideId, passengerId, reason = '' } = data;
    const userId = socket.auth?._id?.toString();

    if (!rideId || !userId)
      return callback?.({ success: false, message: 'Missing required fields' });

    const io    = getIO();
    const redis = getRedisClient();

    const ride = await Ride.findById(rideId);
    if (!ride)
      return callback?.({ success: false, message: 'Ride not found' });

    if (![RIDE_STATUS.accepted, RIDE_STATUS.started].includes(ride.status as any))
      return callback?.({ success: false, message: 'Cannot cancel at this stage' });

    // ── Find passenger ──
    let passenger: any;

    if (ride.type === RIDE_TYPE.split) {
      if (!passengerId)
        return callback?.({ success: false, message: 'passengerId is required for split ride cancellation' });

      passenger = await Passenger.findOne({
        _id:    passengerId,
        rideId,
        userId,
        status: {
          $in: [
            PASSENGER_STATUS.pending,
            PASSENGER_STATUS.confirmed,
            PASSENGER_STATUS.driver_arrived,
            PASSENGER_STATUS.in_progress,
            PASSENGER_STATUS.picked_up,
          ],
        },
      });
    } else {
      passenger = await Passenger.findOne({
        rideId,
        userId,
        status: {
          $in: [
            PASSENGER_STATUS.pending,
            PASSENGER_STATUS.confirmed,
            PASSENGER_STATUS.driver_arrived,
            PASSENGER_STATUS.in_progress,
            PASSENGER_STATUS.picked_up,
          ],
        },
      });
    }

    if (!passenger)
      return callback?.({ success: false, message: 'No active booking found' });

    // A rider who has boarded can no longer cancel (the driver has the same
    // rule, CANNOT_CANCEL_AFTER_PICKUP). The app offers the cancel on a
    // started ride only until pickup.
    if (passenger.status === PASSENGER_STATUS.picked_up)
      return callback?.({
        success: false,
        code: 'CANNOT_CANCEL_AFTER_PICKUP',
        message: 'You cannot cancel a ride after you have been picked up.',
      });

    const booking = await Booking.findOne({ passengerId: passenger._id });
    let paidAmount = booking?.amountPaid ?? 0;

    // Split ride with other riders on it (client rule, Dec 2026):
    //  - the driver has started the trip (`lateSplit`): the fee is the total
    //    discount the riders got from sharing, the other riders keep their fare
    //    and the driver gets the fee;
    //  - the trip has not started (`freeSplit`): nothing is charged, the riders
    //    who stay are re-priced further down.
    // Neither: the general policy below applies.
    const lateSplit = await getSplitLateCancellation({ ride, passengerId: passenger._id });
    const freeSplit =
      !lateSplit && (await isFreeSplitCancellation({ ride, passengerId: passenger._id }));
    let lateFeeAmount = 0;
    let heldAmount = 0;

    // Atomic claim: only the request that moves the passenger out of an active
    // status goes on to release/capture the hold and refund. A concurrent
    // cancel (rider or driver) that loses gets the answer a repeated cancel
    // gets once the booking is cancelled.
    const previousStatus = passenger.status;
    const claimed = await Passenger.findOneAndUpdate(
      { _id: passenger._id, status: { $in: RIDER_CANCELLABLE_STATUSES } },
      { $set: { status: PASSENGER_STATUS.cancelled } },
      { returnDocument: 'before' },
    );
    if (!claimed) return callback?.(await lostCancelClaimResponse(rideId, passenger._id));

    let refundAmount = 0;
    let platformAmount = 0;
    let refundReason = '';
    let feeAmount = 0;
    let feeInfo: Record<string, any> = {};

    try {
      if (booking) {
        const payment = await Payment.findOne({ booking: booking._id });
        if (
          payment &&
          [PAYMENT_STATUS.authorized, PAYMENT_STATUS.requires_reauthorization].includes(payment.status as any)
        ) {
          heldAmount = roundMoney(Number(payment.authorizedAmount || payment.amount || 0));
          if (lateSplit && payment.status === PAYMENT_STATUS.authorized) {
            // The hold can be larger than the fare (a split rider is authorized
            // for the solo fare); the fee never exceeds the rider's own fare.
            const fareDue = roundMoney(
              Number(payment.amountToCapture || booking.totalFare || heldAmount),
            );
            const wanted = computeSplitDiscountFee(
              [{ soloFare: lateSplit.totalDiscount, sharedFare: 0 }],
              Math.min(heldAmount, fareDue),
            ).feeAmount;
            if (wanted > 0) {
              try {
                lateFeeAmount = await captureCancellationFeeFromHold({
                  bookingId: booking._id,
                  driverId: ride.driverId,
                  feeAmount: wanted,
                });
              } catch (err: any) {
                // The rider must still be able to cancel; the hold is released below.
                console.error(`Cancellation fee capture failed | ride ${rideId}:`, err?.message || err);
              }
            }
          }
          // Nothing captured: release the whole hold. (A partial capture already
          // released the rest of it.)
          if (lateFeeAmount <= 0) {
            await PaymentService.cancelAuthorizedBookingPayment(booking._id.toString());
          }
          paidAmount = 0;
        }
        // No fallback to the estimated fare: only money that was actually captured is refundable.
      }

      // ── Cancellation refund ──
      const departureDateTime = getDepartureDateTime(ride.departureDate, ride.departureTime);

      if (lateSplit) {
        if (paidAmount > 0) {
          // Already collected (wallet, or captured at pickup): keep the fee, refund the rest.
          lateFeeAmount = computeSplitDiscountFee(
            [{ soloFare: lateSplit.totalDiscount, sharedFare: 0 }],
            paidAmount,
          ).feeAmount;
          refundAmount = roundMoney(paidAmount - lateFeeAmount);
          if (lateFeeAmount > 0 && booking) {
            await keepCancellationFeeFromPayment({ bookingId: booking._id, feeAmount: lateFeeAmount });
          }
        }
        refundReason = SPLIT_LATE_CANCELLATION_REASON;
      } else if (freeSplit) {
        // Money already collected (wallet) goes back in full; a card hold was released above.
        refundAmount = roundMoney(paidAmount);
        refundReason = SPLIT_FREE_CANCELLATION_REASON;
      } else {
        ({ refundAmount, platformAmount, refundReason } = await calculateCancellationRefund(
          paidAmount,
          departureDateTime,
          ride.type as any,
        ));
      }

      // B-04: the app showed a hard-coded "20% fee" while the backend applied its own
      // policy. Return the fee actually applied, so the app can display it.
      feeAmount = lateSplit ? lateFeeAmount : platformAmount;
      const feeBase = paidAmount > 0 ? paidAmount : heldAmount;
      feeInfo = {
        paidAmount,
        feeAmount,
        feePercent: feeBase > 0 && feeAmount > 0 ? Math.round((feeAmount / feeBase) * 10000) / 100 : 0,
        refundDestination: refundAmount > 0 ? 'wallet' : null,
        ...(lateSplit ? { feeRecipient: 'driver', totalDiscount: lateSplit.totalDiscount } : {}),
      };

      // Credit the rider first. If this fails the passenger stays active, so the rider can retry.
      if (refundAmount > 0 && booking) {
        await refundToWallet(userId, refundAmount, `cancel_${refundReason}`, io);
      }

      // ── Update passenger & booking ──
      await Passenger.findByIdAndUpdate(passenger._id, {
        status:             PASSENGER_STATUS.cancelled,
        cancellationReason: reason || 'Rider cancelled',
        cancelledBy:        CANCELLED_BY.user,
        refundAmount,
      });
    } catch (err) {
      // Nothing was finalised: release the claim so the rider can retry.
      await Passenger.updateOne(
        { _id: passenger._id, status: PASSENGER_STATUS.cancelled },
        { $set: { status: previousStatus } },
      );
      throw err;
    }

    const bookingDoc = await Booking.findOne({ passengerId: passenger._id });
    if (bookingDoc) {
      bookingDoc.bookingStatus = BOOKING_STATUS.cancelled;
      bookingDoc.refundAmount = refundAmount;
      if (lateSplit && lateFeeAmount > 0) {
        // The fee stays collected; only what is left of it counts as paid.
        bookingDoc.amountPaid = lateFeeAmount;
      } else if (refundAmount > 0) {
        bookingDoc.paymentStatus = PAYMENT_STATUS.refunded as any;
      }
      await bookingDoc.save();
    }

    if (refundAmount > 0 && bookingDoc) {
      // 1. Find and update the payment record
      const payment = await Payment.findOne({ booking: bookingDoc._id, status: PAYMENT_STATUS.paid });
      // A payment that now holds a cancellation fee stays "paid".
      if (payment && !(lateSplit && lateFeeAmount > 0)) {
        payment.status = PAYMENT_STATUS.refunded as any;
        payment.isPaid = false;
        await payment.save();

        // 2. Revert the driver's wallet credit, only if one was actually made (at completion)
        await revertDriverEarningIfCredited({
          rideId,
          driverId: ride.driverId,
          amount: payment.providerEarning,
        });
      }

      // 3. Create Refund record
      await Refund.create({
        user: userId,
        ride: rideId,
        type: REFUND_TYPE.cancel_ride,
        paymentIntentId: bookingDoc.transactionId || payment?.transactionId || '',
        amount: refundAmount,
        reason: `Rider cancelled: ${reason || refundReason}`,
        note: `Ride ${rideId} cancelled by rider. Reason: ${refundReason}`,
        status: REFUND_STATUS.confirmed,
      });
    }

    if (platformAmount > 0) {
      console.log(`💼 Platform revenue €${platformAmount} | ride ${rideId}`);
    }

    if (lateSplit) {
      await recordCancellationFeeOnRide({
        rideId,
        passengerId: passenger._id,
        feeAmount: lateFeeAmount,
      });
      console.log(
        `💼 Late split cancellation | ride ${rideId} | discount €${lateSplit.totalDiscount} | fee €${lateFeeAmount} -> driver`,
      );
    }

    // ── Decrement seats ──
    await Ride.findByIdAndUpdate(rideId, {
      $inc: {
        bookedSeats:      -(passenger.requestedSeats  || 1),
        malePassengers:   -(passenger.malePassengers  || 0),
        femalePassengers: -(passenger.femalePassengers || 0),
      },
    });
    if (ride.driverId) {
      await redis.hincrby(
        `driver:${ride.driverId}:details`,
        'bookedSeats',
        -(passenger.requestedSeats || 1),
      );
    }

    // The cancelling rider used to get only the ack, which is sent last (after
    // fare recalculation and every driver/co-rider push). Confirm the cancel
    // right away with the same numbers as the ack.
    // `feeAmount` is the fee actually kept (see feeInfo). A private ride
    // cancelled inside the restriction window keeps the whole payment: the
    // rider's notification used to say only "Your ride has been cancelled."
    const riderMessage = refundAmount > 0
      ? `Your ride has been cancelled. €${refundAmount.toFixed(2)} has been refunded to your wallet.`
      : feeAmount > 0
        ? `Your ride has been cancelled. A cancellation fee of €${feeAmount.toFixed(2)} was charged.`
        : 'Your ride has been cancelled.';

    io.to(`user:${userId}`).emit('ride:cancelled', {
      rideId,
      passengerId: passenger._id.toString(),
      cancelledBy: CANCELLED_BY.user,
      refundAmount,
      refundReason,
      ...feeInfo,
      message: riderMessage,
    });

    // The rider's own record of the cancellation (notification list and push),
    // as before acceptance. After acceptance it existed only as the socket
    // event above, so nothing was left in the rider's notifications.
    notifyUserPushInBackground({
      userId,
      message: 'Ride Cancelled',
      description: riderMessage,
      reference: rideId,
      modelType: modeType.Ride,
      dedupeKey: `rider-cancelled:${passenger._id}`,
      data: {
        type: 'RIDE_CANCELLED_BY_RIDER',
        rideId: String(rideId),
        passengerId: String(passenger._id),
        refundAmount: String(refundAmount),
        screen: 'ride_details',
      },
    });

    // ── PRIVATE RIDE ──
    if (ride.type === RIDE_TYPE.private) {
      await Ride.findByIdAndUpdate(rideId, {
        status:             RIDE_STATUS.cancelled,
        cancellationReason: reason || 'Rider cancelled',
        cancelledBy:        CANCELLED_BY.user,
        cancelledAt:        new Date(),
      });

      await Promise.all([
        redis.del(`ride:active:${rideId}`),
        redis.zrem('ride:matching:queue', rideId),
        redis.del(`ride:request:${rideId}`),
      ]);

      // ✅ Notify driver ──- only ride:cancelled-by-rider
      // The text is fixed: the rider's own words (free text) used to be the
      // whole notification. They go along as `reason`.
      if (ride.driverId) {
        await notifyDriver(
          io,
          ride.driverId.toString(),
          rideId,
          'Rider cancelled the ride.',
          { refundAmount, rideCancelled: true, ...(reason ? { reason } : {}) },
        );
      }

      return callback?.({
        success: true,
        message: 'Ride cancelled.',
        data:    { refundAmount, refundReason, ...feeInfo, rideCancelled: true },
      });
    }

    // ── SPLIT RIDE ──

    // The trip has started and other riders are on it: the ride goes on and
    // nobody else's fare changes (the leaving rider paid the fee above).
    if (lateSplit) {
      if (ride.rideCreatedBy?.toString() === userId) {
        await transferRideOwnership(rideId, userId, io);
      }

      const remainingRiders = await Passenger.find({
        rideId,
        _id:    { $ne: passenger._id },
        status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
      }).select('userId');

      if (ride.driverId) {
        await notifyDriver(
          io,
          ride.driverId.toString(),
          rideId,
          `A passenger cancelled. ${remainingRiders.length} passenger(s) remaining.`,
          {
            passengerId:           passenger._id,
            remainingPassengers:   remainingRiders.length,
            cancellationFeeAmount: lateFeeAmount,
          },
        );
      }

      for (const p of remainingRiders) {
        const coUserId = p.userId.toString();
        io.to(`user:${coUserId}`).emit('ride:co-passenger-cancelled', {
          rideId,
          cancelledPassengerId: passenger._id,
          fareChanged:          false,
          message:              'Another passenger cancelled their booking.',
        });

        notifyUserPushInBackground({
          userId: coUserId,
          message: 'Co-passenger Cancelled',
          description: 'Another passenger has cancelled. Your fare stays the same.',
          reference: rideId,
          modelType: modeType.Ride,
          data: {
            type: 'CO_PASSENGER_CANCELLED',
            rideId: String(rideId),
            cancelledPassengerId: String(passenger._id),
          },
        });
      }

      return callback?.({
        success: true,
        message: 'Booking cancelled.',
        data: {
          passengerId:         passenger._id,
          refundAmount,
          refundReason,
          ...feeInfo,
          rideCancelled:       false,
          remainingPassengers: remainingRiders.length,
        },
      });
    }

    // Otherwise the ride goes on for the riders who stay, at their new fare
    // (before the trip starts: "the other riders get a notification about the
    // price increase"). It is cancelled only when nobody is left on it.
    const stayerFilter = {
      rideId,
      _id:    { $ne: passenger._id },
      status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
    };
    const stayersBefore = await Passenger.find(stayerFilter).select('userId estimatedFare');
    const fareBefore = new Map<string, number>(
      stayersBefore.map((p: any) => [p._id.toString(), roundMoney(Number(p.estimatedFare || 0))]),
    );
    const creatorLeft = ride.rideCreatedBy?.toString() === userId;

    // The creator's ride passes to the next rider. `false`: nobody else is left
    // on it (other passengers of the same account do not count).
    const rideGoesOn =
      stayersBefore.length > 0 &&
      (!creatorLeft || (await transferRideOwnership(rideId, userId, io)));

    if (!rideGoesOn) {
      await Ride.findByIdAndUpdate(rideId, {
        status:             RIDE_STATUS.cancelled,
        cancellationReason: creatorLeft
          ? 'Creator cancelled, no passengers remaining'
          : 'Last passenger cancelled',
        cancelledBy:        CANCELLED_BY.user,
        cancelledAt:        new Date(),
      });
      await Promise.all([
        redis.del(`ride:active:${rideId}`),
        redis.zrem('ride:matching:queue', rideId),
      ]);
      // Anyone still on it (another passenger of the same rider, which the
      // ownership transfer skips) is cancelled and refunded too.
      await cancelRemainingPassengers(io, redis, ride, rideId, passenger._id);
      await settleCancellationFeesOnRideCancel(rideId, 'driver', io);

      // ✅ Notify driver ──- only ride:cancelled-by-rider
      if (ride.driverId) {
        await notifyDriver(
          io,
          ride.driverId.toString(),
          rideId,
          creatorLeft
            ? 'Ride creator cancelled. No passengers remaining.'
            : 'All passengers cancelled. Ride is now cancelled.',
          // The driver app closes the trip screen on this flag.
          { passengerId: passenger._id, rideCancelled: true },
        );
      }

      return callback?.({
        success: true,
        message: 'Ride cancelled - no other passengers.',
        data:    { refundAmount, refundReason, ...feeInfo, rideCancelled: true },
      });
    }

    // Re-price the riders who stay. Before the trip starts this also runs when
    // the fare was already frozen at the pickup time.
    const recalculated = await recalculateSplitFares(rideId, 'passenger_cancelled', io, {
      ignoreLock: ride.status !== RIDE_STATUS.started,
    });

    const stayers = await Passenger.find(stayerFilter).select('userId estimatedFare');
    const remainingCount = stayers.length;

    // ✅ Notify driver ──- only ride:cancelled-by-rider (not passenger-cancelled)
    if (ride.driverId) {
      await notifyDriver(
        io,
        ride.driverId.toString(),
        rideId,
        `A passenger cancelled. ${remainingCount} passenger(s) remaining.`,
        {
          passengerId:         passenger._id,
          remainingPassengers: remainingCount,
        },
      );
    }

    // Tell each rider who stays what they pay now.
    for (const p of stayers as any[]) {
      const coUserId = p.userId.toString();
      const oldFare = fareBefore.get(p._id.toString());
      const newFare = roundMoney(Number(p.estimatedFare || 0));
      const fareChanged = oldFare !== undefined && Math.abs(newFare - oldFare) >= 0.01;
      const text = fareChanged
        ? `Another passenger has cancelled. Your fare is now €${newFare.toFixed(2)} (was €${oldFare!.toFixed(2)}).`
        : recalculated
          ? 'Another passenger has cancelled. Your fare stays the same.'
          : 'Another passenger has cancelled. Your fare may be updated.';

      io.to(`user:${coUserId}`).emit('ride:co-passenger-cancelled', {
        rideId,
        cancelledPassengerId: passenger._id,
        fareChanged,
        ...(fareChanged ? { oldFare, newFare } : {}),
        message:              text,
      });

      notifyUserPushInBackground({
        userId: coUserId,
        message: fareChanged ? 'Fare Updated' : 'Co-passenger Cancelled',
        description: text,
        reference: rideId,
        modelType: modeType.Ride,
        data: {
          type: 'CO_PASSENGER_CANCELLED',
          rideId: String(rideId),
          cancelledPassengerId: String(passenger._id),
          ...(fareChanged
            ? { oldFare: oldFare!.toFixed(2), newFare: newFare.toFixed(2) }
            : {}),
        },
      });
    }

    return callback?.({
      success: true,
      message: 'Booking cancelled.',
      data: {
        passengerId:         passenger._id,
        refundAmount,
        refundReason,
        ...feeInfo,
        rideCancelled:       false,
        remainingPassengers: remainingCount,
      },
    });
  },
);

