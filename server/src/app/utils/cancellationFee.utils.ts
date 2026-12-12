// utils/cancellationFee.utils.ts
//
// A rider leaves a MATCHED split ride (client rule, Dec 2026).
//
// Once the driver has STARTED the trip:
//   - the rider who leaves pays a fee equal to the total discount all riders
//     on the ride got from sharing (solo fare - shared fare, summed),
//   - the riders who stay keep their shared fare (no recalculation),
//   - the whole fee goes to the driver, no platform commission.
// The fee is limited to what the leaving rider has on hold or has paid.
//
// Before the trip starts there is no fee: the leaving rider gets everything
// back and the riders who stay are re-priced and told their new fare
// (rideCancelAfterAccept.handler).
//
// A rider who is alone on the ride falls under the general policy
// (calculateCancellationRefund).
import StripeService from '../config/stripe.config';
import { Ride } from '../modules/ride/ride.model';
import { RIDE_STATUS, RIDE_TYPE } from '../modules/ride/ride.constant';
import { Passenger } from '../modules/passenger/passenger.model';
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { Booking } from '../modules/booking/booking.model';
import { Payment } from '../modules/payment/payment.model';
import { PAYMENT_STATUS } from '../modules/payment/payment.constant';
import { Refund } from '../modules/refund/refund.model';
import { REFUND_STATUS, REFUND_TYPE } from '../modules/refund/refund.constant';
import { User } from '../modules/user/user.model';
import { Withdraw } from '../modules/withdraw/withdraw.model';
import { WITHDRAW_STATUS } from '../modules/withdraw/withdraw.constant';
import { calculateFareBreakdown } from './fareCalculator';
import { roundMoney } from './fareMath.utils';
import { getDepartureDateTime } from './rideSchedule.utils';
import { refundToWallet } from './splitFare.utils';

export const SPLIT_LATE_CANCELLATION_REASON = 'split_late_cancellation_fee';
export const SPLIT_FREE_CANCELLATION_REASON = 'split_cancelled_before_trip_start';

/** Riders whose seat still counts on the ride. */
const RIDERS_ON_RIDE = [
  PASSENGER_STATUS.pending,
  PASSENGER_STATUS.confirmed,
  PASSENGER_STATUS.driver_arrived,
  PASSENGER_STATUS.in_progress,
  PASSENGER_STATUS.picked_up,
];

export type TSplitDiscountFee = {
  /** Sum of every rider's (solo fare - shared fare). */
  totalDiscount: number;
  /** What is actually charged: the total discount, limited to `cap`. */
  feeAmount: number;
};

/** Pure fee maths, so it can be tested without a database. */
export const computeSplitDiscountFee = (
  riders: Array<{ soloFare: number; sharedFare: number }>,
  cap: number,
): TSplitDiscountFee => {
  const totalDiscount = roundMoney(
    riders.reduce(
      (sum, r) => sum + Math.max(Number(r.soloFare || 0) - Number(r.sharedFare || 0), 0),
      0,
    ),
  );
  const feeAmount = roundMoney(Math.max(Math.min(totalDiscount, Number(cap) || 0), 0));
  return { totalDiscount, feeAmount };
};

export type TSplitLateCancellation = {
  totalDiscount: number;
  otherRiders: number;
};

/**
 * A rider leaves a split ride the driver has NOT started yet while other riders
 * stay on it: nothing is charged, whatever the payment method. The riders who
 * stay are re-priced instead.
 */
export const isFreeSplitCancellation = async (params: {
  ride: { _id: any; type: string; status?: string };
  passengerId: any;
}): Promise<boolean> => {
  const { ride, passengerId } = params;
  if (ride.type !== RIDE_TYPE.split || ride.status !== RIDE_STATUS.accepted) return false;
  const others = await Passenger.countDocuments({
    rideId: ride._id,
    _id: { $ne: passengerId },
    status: { $in: RIDERS_ON_RIDE },
  });
  return others > 0;
};

/**
 * Does the cancellation fee apply to this rider right now, and what is the
 * total discount on the ride? It applies once the driver has started the trip
 * and at least one other rider is on the ride. `null` means: no such fee.
 */
export const getSplitLateCancellation = async (params: {
  ride: {
    _id: any;
    type: string;
    status?: string;
    departureDate: any;
    departureTime: any;
  };
  passengerId: any;
}): Promise<TSplitLateCancellation | null> => {
  const { ride, passengerId } = params;
  if (ride.type !== RIDE_TYPE.split || ride.status !== RIDE_STATUS.started) return null;

  const departureAt = getDepartureDateTime(ride.departureDate, ride.departureTime);

  const riders = await Passenger.find({ rideId: ride._id, status: { $in: RIDERS_ON_RIDE } })
    .select('_id estimatedFare estimatedDistanceKm requestedSeats')
    .lean();
  const otherRiders = riders.filter((r: any) => String(r._id) !== String(passengerId)).length;
  if (otherRiders < 1) return null;

  const fares: Array<{ soloFare: number; sharedFare: number }> = [];
  for (const rider of riders as any[]) {
    // Same "initial upfront" the shared fare is built from: this rider alone.
    const solo = await calculateFareBreakdown({
      distanceKm: rider.estimatedDistanceKm || 0,
      departureDate: departureAt,
      departureTime: ride.departureTime,
      luggageCount: 0,
      requestedSeats: rider.requestedSeats || 1,
      rideType: 'split',
      waitingMinutes: 0,
      activeRiderCount: 1,
    });
    fares.push({ soloFare: solo.totalFare, sharedFare: Number(rider.estimatedFare || 0) });
  }

  return {
    totalDiscount: computeSplitDiscountFee(fares, Number.MAX_SAFE_INTEGER).totalDiscount,
    otherRiders,
  };
};

/**
 * Take the fee out of the rider's card hold. Stripe captures that part and
 * releases the rest of the hold. Returns the amount captured; 0 means nothing
 * could be taken and the caller must release the hold as before.
 */
export const captureCancellationFeeFromHold = async (params: {
  bookingId: any;
  driverId: any;
  feeAmount: number;
}): Promise<number> => {
  const payment = await Payment.findOne({
    booking: params.bookingId,
    status: PAYMENT_STATUS.authorized,
    isPaid: false,
  });
  if (!payment || !payment.paymentIntentId) return 0;

  const stripe = StripeService.getStripe();
  const intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
  if (intent.status !== 'requires_capture') return 0;

  const capturable = roundMoney(Number(intent.amount_capturable || 0) / 100);
  const fee = roundMoney(Math.min(Number(params.feeAmount) || 0, capturable));
  if (fee <= 0) return 0;

  const feeCents = Math.round(fee * 100);
  // Idempotent: a retried fee capture of the same amount is not taken twice.
  const captured = await stripe.paymentIntents.capture(
    payment.paymentIntentId,
    { amount_to_capture: feeCents },
    { idempotencyKey: `capture:payment:${payment._id}:cancellation-fee:amount:${feeCents}` },
  );
  if (captured.status !== 'succeeded') return 0;

  if (params.driverId) payment.provider = params.driverId;
  payment.amount = fee;
  payment.amountToCapture = fee;
  payment.platformCommission = 0;
  payment.providerEarning = fee;
  payment.status = PAYMENT_STATUS.paid as any;
  payment.isPaid = true;
  payment.isCancellationFee = true;
  await payment.save();

  const booking = await Booking.findById(params.bookingId);
  if (booking) {
    booking.paymentStatus = PAYMENT_STATUS.paid as any;
    booking.amountPaid = fee;
    await booking.save();
    await Passenger.findByIdAndUpdate(booking.passengerId, {
      paymentStatus: PAYMENT_STATUS.paid,
      paidAmount: fee,
    });
  }

  return fee;
};

/**
 * Keep the fee from a payment that was already collected (wallet, or a card
 * captured at pickup). The caller refunds the rest to the rider's wallet.
 */
export const keepCancellationFeeFromPayment = async (params: {
  bookingId: any;
  feeAmount: number;
}): Promise<void> => {
  const fee = roundMoney(params.feeAmount);
  await Payment.findOneAndUpdate(
    { booking: params.bookingId, status: PAYMENT_STATUS.paid },
    { $set: { amount: fee, platformCommission: 0, providerEarning: fee, isCancellationFee: true } },
  );
};

/** Record the fee on the ride and freeze the fares of the riders who stay. */
export const recordCancellationFeeOnRide = async (params: {
  rideId: any;
  passengerId: any;
  feeAmount: number;
}): Promise<void> => {
  const fee = roundMoney(params.feeAmount);
  if (fee > 0) {
    await Passenger.findByIdAndUpdate(params.passengerId, { cancellationFeeAmount: fee });
  }
  await Ride.updateOne(
    { _id: params.rideId },
    { ...(fee > 0 ? { $inc: { cancellationFeeAmount: fee } } : {}) },
  );
  // "Rider B should not be affected": no recalculation after this point.
  await Ride.updateOne(
    { _id: params.rideId, splitFareLocked: { $ne: true } },
    {
      $set: {
        splitFareLocked: true,
        splitFareLockedAt: new Date(),
        splitFareLockReason: 'late_cancellation',
      },
    },
  );
};

/**
 * Fees waiting on a ride that is about to be completed. Marks them settled
 * and returns the amount to add to the driver's earning (0 if none).
 */
export const claimCancellationFeesForCompletion = async (rideId: any): Promise<number> => {
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, cancellationFeeAmount: { $gt: 0 }, cancellationFeeSettled: { $ne: true } },
    { $set: { cancellationFeeSettled: true, cancellationFeeSettledTo: 'driver' } },
    { returnDocument: 'after' },
  ).lean();
  return ride ? roundMoney(Number((ride as any).cancellationFeeAmount || 0)) : 0;
};

/**
 * A ride that holds cancellation fees was cancelled instead of completed.
 *  - `driver`: the riders or the system ended it; the driver still gets the fees.
 *  - `riders`: the driver cancelled; the fees go back to the riders' wallets.
 * Safe to call on any ride and more than once.
 */
export const settleCancellationFeesOnRideCancel = async (
  rideId: any,
  to: 'driver' | 'riders',
  io?: any,
): Promise<number> => {
  const ride = await Ride.findOneAndUpdate(
    { _id: rideId, cancellationFeeAmount: { $gt: 0 }, cancellationFeeSettled: { $ne: true } },
    { $set: { cancellationFeeSettled: true, cancellationFeeSettledTo: to } },
    { returnDocument: 'after' },
  ).lean();
  if (!ride) return 0;

  const total = roundMoney(Number((ride as any).cancellationFeeAmount || 0));
  const driverId = (ride as any).driverId;

  if (to === 'driver') {
    if (!driverId || total <= 0) return 0;
    await User.findByIdAndUpdate(driverId, { $inc: { wallet: total } });
    await Ride.updateOne({ _id: rideId }, { $set: { driverEarningAmount: total } });
    await Withdraw.findOneAndUpdate(
      { user: driverId, ride: rideId },
      {
        $setOnInsert: {
          user: driverId,
          ride: rideId,
          booking: null,
          amount: total,
          status: WITHDRAW_STATUS.pending,
          note: `Cancellation fees of cancelled split ride ${(ride as any).id}`,
        },
      },
      { upsert: true },
    );
    console.log(`💼 Cancellation fees €${total} credited to driver ${driverId} | ride ${rideId}`);
    return total;
  }

  const feePayers = await Passenger.find({ rideId, cancellationFeeAmount: { $gt: 0 } });
  let returned = 0;
  for (const payer of feePayers as any[]) {
    const fee = roundMoney(Number(payer.cancellationFeeAmount || 0));
    if (fee <= 0 || !payer.userId) continue;

    await refundToWallet(payer.userId.toString(), fee, 'cancellation_fee_returned', io);
    returned = roundMoney(returned + fee);

    const booking = await Booking.findOne({ passengerId: payer._id });
    let paymentIntentId = '';
    if (booking) {
      const payment = await Payment.findOne({ booking: booking._id, status: PAYMENT_STATUS.paid });
      if (payment) {
        payment.status = PAYMENT_STATUS.refunded as any;
        payment.isPaid = false;
        payment.providerEarning = 0;
        await payment.save();
        paymentIntentId = payment.transactionId || '';
      }
      booking.paymentStatus = PAYMENT_STATUS.refunded as any;
      booking.refundAmount = roundMoney(Number(booking.refundAmount || 0) + fee);
      await booking.save();
      paymentIntentId = booking.transactionId || paymentIntentId;
    }

    await Passenger.findByIdAndUpdate(payer._id, {
      cancellationFeeAmount: 0,
      $inc: { refundAmount: fee },
    });

    await Refund.create({
      user: payer.userId,
      ride: rideId,
      type: REFUND_TYPE.cancel_ride,
      paymentIntentId,
      amount: fee,
      reason: 'Cancellation fee returned: driver cancelled the ride',
      note: `Ride ${rideId} was cancelled by the driver after this rider paid a late cancellation fee`,
      status: REFUND_STATUS.confirmed,
    });
  }
  return returned;
};
