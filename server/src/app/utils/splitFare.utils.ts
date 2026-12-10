// utils/splitFare.utils.ts
import { getRedisClient } from '../config/redis.config';
import { Passenger } from '../modules/passenger/passenger.model';
import { Ride } from '../modules/ride/ride.model';
import { Booking } from '../modules/booking/booking.model';
import { Payment } from '../modules/payment/payment.model';
import { PAYMENT_STATUS as PAYMENT_RECORD_STATUS } from '../modules/payment/payment.constant';
import { User } from '../modules/user/user.model';
import StripeService from '../config/stripe.config';
import { calculateFareBreakdown, loadFareSettings } from './fareCalculator';
import {
  buildPassengerFareTotals,
  computeDriverPayoutFromPassengerTotal,
  resolveSplitMatchedSurchargePercent,
  roundMoney,
} from './fareMath.utils';
import {
  getCancellationFeePercents,
  getDepartureDateTime,
  getRefundRestrictionHours,
} from './rideSchedule.utils';
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { sendNotification } from './sentPushNotification';
import { modeType } from '../modules/notification/notification.interface';
import { Refund } from '../modules/refund/refund.model';
import {
  REFUND_STATUS,
  REFUND_TYPE,
} from '../modules/refund/refund.constant';
import { Setting } from '../modules/settings/settings.model';

const DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT = 30;
const DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT_3 = 50;
export const DEFAULT_SPLIT_RIDE_MAX_MATCHED_RIDERS = 3;

export interface SplitPassengerFareOptions {
  poolKomistraBase?: number;
}

export const getSplitMaxMatchedRiders = async (): Promise<number> => {
  const setting = await Setting.findOne({ key: 'splitRideMaxMatchedRiders' }).lean();
  const value = Number(setting?.value ?? DEFAULT_SPLIT_RIDE_MAX_MATCHED_RIDERS);
  return value > 0 ? value : DEFAULT_SPLIT_RIDE_MAX_MATCHED_RIDERS;
};

export const computeSplitPoolKomistraBase = async (params: {
  departureTime: string;
  departureDate: Date;
  passengers: Array<{
    estimatedDistanceKm?: number;
    requestedSeats?: number;
    luggageCounts?: number;
  }>;
}): Promise<number> => {
  let total = 0;

  for (const passenger of params.passengers) {
    // Each order's initial upfront (tariff × PMCrfPR → €5 → min).
    const breakdown = await calculateFareBreakdown({
      distanceKm: passenger.estimatedDistanceKm || 0,
      departureDate: params.departureDate,
      departureTime: params.departureTime,
      luggageCount: 0, // FYI only — never billed
      requestedSeats: passenger.requestedSeats || 1,
      rideType: 'split',
      waitingMinutes: 0,
      activeRiderCount: 1,
    });
    total += breakdown.totalFare;
  }

  return roundMoney(total);
};

// Calculate single passenger fare for split ride
export const calcSplitPassengerFare = async (
  distanceKm: number,
  requestedSeats: number,
  activeRiderCount: number,
  luggageCount: number,
  departureTime: string,
  departureDate: Date,
  options: SplitPassengerFareOptions = {},
): Promise<{
  initialCharge: number;
  totalKmCharge: number;
  luggageCharge: number;
  holidayTripCharge: number;
  sixPassengerExtraCharge: number;
  surchargePercent: number;
  surchargeAmount: number;
  minimumFareApplied: boolean;
  minimumFareAmount: number;
  minimumFareAdjustment: number;
  splitSurchargePercent: number;
  splitSurchargeAmount: number;
  splitRideMatchedSurchargePercent: number;
  splitRideMatchedSurchargeAmount: number;
  fareBeforePlatformCommission: number;
  platformVatPercent: number;
  vatAmount: number;
  platformCommissionPercent: number;
  platformCommissionAmount: number;
  activeSplitPassengerCount: number;
  estimatedFare: number;
}> => {
  const s = await loadFareSettings();
  const riderCount = Math.max(Number(activeRiderCount) || 1, 1);
  const matchedSurchargePercent = resolveSplitMatchedSurchargePercent(
    riderCount,
    Number(
      (s as any).splitRideMatchedSurchargePercent ??
        DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT,
    ),
    Number(
      (s as any).splitRideMatchedSurchargePercent3 ??
        DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT_3,
    ),
  );
  const baseFare = roundMoney(Number(s.baseFare || 20));

  const breakdown = await calculateFareBreakdown({
    distanceKm,
    departureDate,
    departureTime,
    luggageCount: 0, // FYI only — never billed
    requestedSeats,
    rideType: 'split',
    waitingMinutes: 0,
    activeRiderCount: 1,
  });

  const fareTotals = buildPassengerFareTotals({
    rideType: 'split',
    riderCount,
    rawComponentFare: breakdown.actualFare,
    baseFare,
    platformVatPercent: Number(s.platformVat || 9),
    platformCommissionPercent: Number(s.platformCommissionPercent || 10),
    splitRideMatchedSurchargePercent: matchedSurchargePercent,
    poolKomistraBase: options.poolKomistraBase,
    fareRoundingBracket: Number(s.fareRoundingBracket || 5),
    splitMinimumFare: Number((s as any).splitRideMinimumFare || 0),
  });

  const perPassengerTotal = fareTotals.totalFare;
  const perPassengerSurcharge = fareTotals.splitSurchargeAmount;
  const perPassengerVat = fareTotals.vatAmount;

  return {
    initialCharge: breakdown.initialCharge,
    totalKmCharge: breakdown.totalKmCharge,
    luggageCharge: breakdown.luggageCharge,
    holidayTripCharge: breakdown.holidaySurcharge,
    sixPassengerExtraCharge: breakdown.sixPassengerExtraCharge,
    surchargePercent: matchedSurchargePercent,
    surchargeAmount: perPassengerSurcharge,
    minimumFareApplied: fareTotals.minimumFareApplied,
    minimumFareAmount: baseFare,
    minimumFareAdjustment: fareTotals.minimumFareAdjustment,
    splitSurchargePercent: matchedSurchargePercent,
    splitSurchargeAmount: perPassengerSurcharge,
    splitRideMatchedSurchargePercent: matchedSurchargePercent,
    splitRideMatchedSurchargeAmount: perPassengerSurcharge,
    fareBeforePlatformCommission: breakdown.actualFare,
    platformVatPercent: fareTotals.platformVatPercent,
    vatAmount: perPassengerVat,
    platformCommissionPercent: 0,
    platformCommissionAmount: 0,
    activeSplitPassengerCount: riderCount,
    estimatedFare: perPassengerTotal,
  };
};

// Split fare recalculation lock
export const acquireRecalculateLock = async (
  rideId: string,
  ttl = 15
): Promise<boolean> => {
  const redis = getRedisClient();
  // ioredis expects SET options as separate arguments. Passing the
  // node-redis options object here can prevent the lock from being acquired.
  const result = await redis.set(
    `ride:recalculate:lock:${rideId}`,
    '1',
    'EX',
    ttl,
    'NX'
  );
  return result === 'OK';
};

export const releaseRecalculateLock = async (rideId: string): Promise<void> => {
  await getRedisClient().del(`ride:recalculate:lock:${rideId}`);
};

// ── Refund to wallet (Case 26 - always wallet, never card) ──
export const refundToWallet = async (
  userId: string,
  amount: number,
  reason: string,
  io?: any
): Promise<void> => {
  if (amount <= 0) return;
  const rounded = Math.round(amount * 100) / 100;

  await User.findByIdAndUpdate(userId, { $inc: { wallet: rounded } });
  console.log(`💰 Wallet refund €${rounded} -> ${userId} (${reason})`);

  const user = await User.findById(userId);
  if (user && user?.fcmToken) {
    sendNotification([user.fcmToken], {
      receiver: userId,
      message: 'Ride refund amount transfer',
      description: `€${rounded.toFixed(2)} refunded to your wallet.`,
      // reference:   rideId,
      modelType: modeType.Refund,
    }).catch((err: any) =>
      console.warn(`FCM failed for passenger ${userId}:`, err)
    );
  }
};

// ── Charge user - wallet first, card fallback (Case 11) ──
export const chargeUser = async (
  userId: string,
  amount: number,
  rideId: string,
  reason: string,
  io?: any
): Promise<{ success: boolean; method: string; failReason?: string }> => {
  if (amount <= 0) return { success: true, method: 'none' };

  const rounded = Math.round(amount * 100) / 100;

  // ── Idempotency check (Case 33) ──
  const redis = getRedisClient();
  const idemKey = `payment:charged:${rideId}:${userId}:${Math.round(
    rounded * 100
  )}`;
  const already = await redis.get(idemKey);
  if (already) return { success: true, method: 'already_charged' };

  // The money has already moved when this runs, so a Redis failure must not undo or fail the charge.
  const markCharged = async (method: string) => {
    try {
      await redis.set(idemKey, method, 'EX', 86400);
    } catch (err: any) {
      console.error(
        `Charge of ${userId} succeeded but the idempotency key was not stored:`,
        err?.message || err,
      );
    }
  };

  const user = await User.findById(userId).select('wallet customerId').lean();
  if (!user)
    return { success: false, method: 'none', failReason: 'user_not_found' };

  const wallet = user.wallet ?? 0;

  // ── Full wallet ──
  if (wallet >= rounded) {
    await User.findByIdAndUpdate(userId, { $inc: { wallet: -rounded } });
    await markCharged('wallet');
    io?.to(`user:${userId}`).emit('ride:payment-charged', {
      amount: rounded,
      method: 'wallet',
      reason,
    });
    return { success: true, method: 'wallet' };
  }

  // ── Partial wallet + card ──
  const walletPortion = wallet;
  const cardPortion = Math.round((rounded - walletPortion) * 100) / 100;

  if (walletPortion > 0) {
    await User.findByIdAndUpdate(userId, { $inc: { wallet: -walletPortion } });
  }

  if (user.customerId && cardPortion > 0) {
    try {
      const stripe = StripeService.getStripe();
      const customer = (await stripe.customers.retrieve(
        user.customerId
      )) as any;
      const defaultPM = customer.invoice_settings?.default_payment_method;

      if (!defaultPM) throw new Error('no_default_card');

      await stripe.paymentIntents.create({
        amount: Math.round(cardPortion * 100),
        currency: 'eur',
        customer: user.customerId,
        payment_method: defaultPM,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: { rideId, userId, reason },
      });
    } catch (err: any) {
      // ── Rollback wallet (Case 11) ──
      if (walletPortion > 0) {
        await User.findByIdAndUpdate(userId, {
          $inc: { wallet: walletPortion },
        });
      }
      console.error(`âŒ Payment failed for ${userId}:`, err.message);
      io?.to(`user:${userId}`).emit('ride:payment-failed', {
        amount: rounded,
        reason,
        message: 'Payment failed. Please update your payment method.',
      });
      return { success: false, method: 'failed', failReason: err.message };
    }

    // The card is charged: everything after this point is bookkeeping and never rolls back.
    const method = walletPortion > 0 ? 'wallet+card' : 'card';
    await markCharged(method);
    io?.to(`user:${userId}`).emit('ride:payment-charged', {
      amount: rounded,
      method,
      reason,
    });
    return { success: true, method };
  }

  // No card available
  if (walletPortion > 0) {
    await User.findByIdAndUpdate(userId, { $inc: { wallet: walletPortion } }); // rollback
  }
  io?.to(`user:${userId}`).emit('ride:payment-failed', {
    amount: rounded,
    reason,
    message: 'No payment method found.',
  });
  return { success: false, method: 'failed', failReason: 'no_payment_method' };
};

const DEFAULT_VEHICLE_SEATS = 4;

// Seats of the driver's vehicle as cached when they went online; 4 (the default
// used by matching and socket init) when the cache is missing or unreadable.
const getDriverVehicleSeats = async (driverId: string): Promise<number> => {
  try {
    const seats = await getRedisClient().hget(`driver:${driverId}:details`, 'seats');
    const n = Number(seats);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_VEHICLE_SEATS;
  } catch {
    return DEFAULT_VEHICLE_SEATS;
  }
};

// ── Main recalculate (Cases 6, 29, 30, 31) ──
export const recalculateSplitFares = async (
  rideId: string,
  reason:
    | 'passenger_joined'
    | 'passenger_paid'
    | 'passenger_cancelled'
    | 'passenger_rejected',
  io?: any,
  // ignoreLock: a rider left before the trip started. The riders who stay are
  // re-priced even if the fare was already frozen at the pickup time.
  options: { ignoreLock?: boolean } = {},
): Promise<boolean> => {
  // ── Acquire lock (Case 31) ──
  let locked = false;
  for (let i = 0; i < 3; i++) {
    locked = await acquireRecalculateLock(rideId);
    if (locked) break;
    await new Promise((r) => setTimeout(r, 600));
  }
  if (!locked) {
    console.warn(`⚠️  Could not acquire recalculate lock for ride ${rideId}`);
    return false;
  }

  try {
    const activePassengers = await Passenger.find({
      rideId,
      status: {
        $in: [
          PASSENGER_STATUS.pending,
          PASSENGER_STATUS.confirmed,
          PASSENGER_STATUS.in_progress,
          PASSENGER_STATUS.driver_arrived,
        ],
      },
    }).lean();

    if (!activePassengers.length) return true;

    const activeRiderCount = activePassengers.length;
    const fareSettings = await loadFareSettings();
    const newSurchargePercent = resolveSplitMatchedSurchargePercent(
      activeRiderCount,
      Number(
        (fareSettings as any).splitRideMatchedSurchargePercent ??
          DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT,
      ),
      Number(
        (fareSettings as any).splitRideMatchedSurchargePercent3 ??
          DEFAULT_SPLIT_RIDE_MATCHED_SURCHARGE_PERCENT_3,
      ),
    );

    const ride = await Ride.findById(rideId).lean();
    if (!ride) return true;
    if ((ride as any).splitFareLocked && !options.ignoreLock) {
      console.log(`Split fare already locked | ride: ${rideId}`);
      return true;
    }

    const depDate = getDepartureDateTime(
      (ride as any).departureDate,
      (ride as any).departureTime
    );

    const poolKomistraBase =
      activeRiderCount >= 2
        ? await computeSplitPoolKomistraBase({
            departureTime: (ride as any).departureTime,
            departureDate: depDate,
            passengers: activePassengers.map((passenger) => ({
              estimatedDistanceKm: passenger.estimatedDistanceKm || 0,
              requestedSeats: passenger.requestedSeats || 1,
              luggageCounts: 0,
            })),
          })
        : undefined;

    for (const passenger of activePassengers) {
      const newFare = await calcSplitPassengerFare(
        passenger.estimatedDistanceKm || 0,
        passenger.requestedSeats || 1,
        activeRiderCount,
        0, // FYI only — never billed
        (ride as any).departureTime,
        depDate,
        poolKomistraBase !== undefined ? { poolKomistraBase } : {},
      );

      const oldFare = passenger.estimatedFare || 0;
      const diff = Math.round((newFare.estimatedFare - oldFare) * 100) / 100;

      const booking = await Booking.findOne({
        passengerId: passenger._id,
        rideId,
      });
      const payment = booking
        ? await Payment.findOne({ booking: booking._id })
        : null;
      // Same commission split as payment.service getCommissionBreakdown (the quote itself carries 0).
      const payout = computeDriverPayoutFromPassengerTotal(
        Number(newFare.estimatedFare || 0),
        'split',
        fareSettings as any,
        activeRiderCount >= 2,
      );
      const nextPlatformCommission = roundMoney(
        payout.driverPlatformFeeAmount + payout.driverVatAmount,
      );
      const nextProviderEarning = payout.driverEarningAmount;

      if (Math.abs(diff) < 0.01) {
        // Case 13 - no charge/refund for rounding noise. B-06: but the matched
        // state still changed (e.g. the €20 minimum hides the surcharge), so
        // keep the commission split and surcharge fields in sync; otherwise the
        // payment stays priced as an unmatched rider and capture uses that.
        await Passenger.findByIdAndUpdate(passenger._id, {
          surchargePercent: newFare.surchargePercent,
          surchargeAmount: newFare.surchargeAmount,
        });
        if (
          payment &&
          [
            PAYMENT_RECORD_STATUS.authorized,
            PAYMENT_RECORD_STATUS.requires_reauthorization,
          ].includes(payment.status as any)
        ) {
          payment.platformCommission = nextPlatformCommission;
          payment.providerEarning = nextProviderEarning;
          await payment.save();
        }
        continue;
      }

      if (
        payment &&
        [
          PAYMENT_RECORD_STATUS.authorized,
          PAYMENT_RECORD_STATUS.requires_reauthorization,
        ].includes(payment.status as any)
      ) {
        const authorizedAmount = Math.round(
          Number(payment.authorizedAmount || payment.amount || oldFare) * 100
        ) / 100;

        payment.amount = newFare.estimatedFare;
        payment.platformCommission = nextPlatformCommission;
        payment.providerEarning = nextProviderEarning;
        payment.amountToCapture = Math.min(newFare.estimatedFare, authorizedAmount);

        if (newFare.estimatedFare > authorizedAmount + 0.01) {
          payment.status = PAYMENT_RECORD_STATUS.requires_reauthorization;
          await Passenger.findByIdAndUpdate(passenger._id, {
            paymentStatus: PAYMENT_RECORD_STATUS.requires_reauthorization,
          });
          if (booking) {
            booking.paymentStatus = PAYMENT_RECORD_STATUS.requires_reauthorization as any;
          }

          // Drivers must not accept until rider re-auths — clear stale request cards.
          if (io) {
            const driverIds = new Set<string>(
              ((ride as any).notifiedDriverIds || []).map((id: any) =>
                id.toString(),
              ),
            );
            if ((ride as any).driverId) {
              driverIds.add((ride as any).driverId.toString());
            }
            for (const notifiedDriverId of driverIds) {
              io.to(`driver:${notifiedDriverId}`).emit('ride:request-removed', {
                rideId,
                passengerId: passenger._id,
                reason: 'payment_requires_reauthorization',
                message:
                  'Passenger must re-authorize the updated fare. Request removed for now.',
              });
            }
          }
        } else {
          payment.status = PAYMENT_RECORD_STATUS.authorized;
          await Passenger.findByIdAndUpdate(passenger._id, {
            paymentStatus: PAYMENT_RECORD_STATUS.authorized,
          });
          if (booking) {
            booking.paymentStatus = PAYMENT_RECORD_STATUS.authorized as any;
          }
        }

        await payment.save();
        if (booking) {
          booking.totalFare = newFare.estimatedFare;
          booking.amountPaid = 0;
          await booking.save();
        }
      } else if (!payment || payment.status === PAYMENT_RECORD_STATUS.unpaid) {
        if (payment) {
          payment.amount = newFare.estimatedFare;
          payment.platformCommission = nextPlatformCommission;
          payment.providerEarning = nextProviderEarning;
          await payment.save();
        }
        if (booking) {
          booking.totalFare = newFare.estimatedFare;
          await booking.save();
        }
      } else if (payment.status === PAYMENT_RECORD_STATUS.paid && diff < 0) {
        const refundAmount = Math.abs(diff);
        const refundReason = `fare_recalculate_${reason}`;

        payment.amount = newFare.estimatedFare;
        payment.platformCommission = nextPlatformCommission;
        payment.providerEarning = nextProviderEarning;
        await payment.save();

        if (booking) {
          booking.totalFare = newFare.estimatedFare;
          booking.amountPaid = newFare.estimatedFare;
          booking.refundAmount = Math.round(((booking.refundAmount || 0) + refundAmount) * 100) / 100;
          await booking.save();
        }

        // Captured/legacy payments get wallet refund for split adjustment.
        await Refund.create({
          user: passenger.userId,
          ride: rideId,
          amount: refundAmount,
          type: REFUND_TYPE.split_ride,
          reason: refundReason,
          note: `Fare automatically adjusted for split ride. Reason: ${reason}.`,
          status: REFUND_STATUS.confirmed,
        });

        await refundToWallet(
          passenger.userId.toString(),
          refundAmount,
          refundReason,
          io
        );
      } else if (payment.status === PAYMENT_RECORD_STATUS.paid && diff > 0) {
        // Captured/legacy fare increase -> existing wallet/card recovery path.
        const result = await chargeUser(
          passenger.userId.toString(),
          diff,
          rideId,
          `fare_recalculate_${reason}`,
          io
        );
        if (!result.success) {
          await Passenger.findByIdAndUpdate(passenger._id, {
            paymentStatus: 'pending_recovery',
          });
        }
      }
      // Update passenger fare
      await Passenger.findByIdAndUpdate(passenger._id, {
        estimatedFare: newFare.estimatedFare,
        totalFare: newFare.estimatedFare,
        surchargePercent: newFare.surchargePercent,
        surchargeAmount: newFare.surchargeAmount,
        totalKmCharge: newFare.totalKmCharge,
        luggageCharge: newFare.luggageCharge,
        holidayTripCharge: newFare.holidayTripCharge,
      });

      // Notify passenger (Case 30)
      if (io && Math.abs(diff) >= 0.01) {
        io.to(`user:${passenger.userId}`).emit('ride:fare-adjusted', {
          rideId,
          oldFare,
          newFare: newFare.estimatedFare,
          diff,
          surchargePercent: newFare.surchargePercent,
          reason,
          message:
            diff > 0
              ? `Your fare increased by €${diff.toFixed(2)}.`
              : `You saved €${Math.abs(diff).toFixed(2)}!`,
        });
      }
    }

    const exactBookedSeats = activePassengers.reduce(
      (sum: number, p: any) => sum + (Number(p.requestedSeats) || 1),
      0,
    );

    // Update ride surcharge and exact bookedSeats
    await Ride.findByIdAndUpdate(rideId, {
      currentSurchargePercent: newSurchargePercent,
      bookedSeats: exactBookedSeats,
    });

    // B-07: drivers' request cards kept showing the first rider's "1 seat · €20"
    // after a second rider joined, because nothing told them the ride changed.
    try {
      const emitter = io || (global as any).socketio;
      const updatedRide = emitter
        ? await Ride.findById(rideId).select('notifiedDriverIds driverId totalSeats').lean()
        : null;
      if (emitter && updatedRide) {
        const driverIds = new Set<string>(
          ((updatedRide as any).notifiedDriverIds || []).map((id: any) => String(id)),
        );
        if ((updatedRide as any).driverId) driverIds.add(String((updatedRide as any).driverId));
        if (driverIds.size) {
          const fresh = await Passenger.find({ _id: { $in: activePassengers.map((p: any) => p._id) } })
            .select('_id requestedSeats estimatedFare')
            .lean();
          // The app keys on `passenger_joined` / `passenger_left`; the internal
          // cancel/reject reasons were leaking through and matched neither.
          const cardReason =
            reason === 'passenger_cancelled' || reason === 'passenger_rejected'
              ? 'passenger_left'
              : reason;
          const rideTotalSeats = Number((updatedRide as any).totalSeats || 0);
          const payload = {
            rideId: String(rideId),
            reason: cardReason,
            bookedSeats: exactBookedSeats,
            totalSeats: rideTotalSeats,
            riders: activeRiderCount,
            surchargePercent: newSurchargePercent,
            totalFare:
              Math.round(fresh.reduce((s: number, p: any) => s + Number(p.estimatedFare || 0), 0) * 100) / 100,
            passengers: fresh.map((p: any) => ({
              passengerId: String(p._id),
              requestedSeats: Number(p.requestedSeats) || 1,
              estimatedFare: Number(p.estimatedFare || 0),
            })),
          };
          for (const id of driverIds) {
            // totalSeats stays 0 on the ride until a driver accepts (the vehicle
            // is unknown before that), so each notified driver gets their own
            // vehicle's seats, the same capacity their request card was built on.
            const totalSeats = rideTotalSeats > 0 ? rideTotalSeats : await getDriverVehicleSeats(id);
            emitter.to(`driver:${id}`).emit('ride:request-updated', { ...payload, totalSeats });
          }
        }
      }
    } catch (err: any) {
      console.warn('ride:request-updated emit failed:', err?.message || err);
    }

    console.log(
      `✅ Recalculated | ride: ${rideId} | reason: ${reason} | riders: ${activeRiderCount} | surcharge: ${newSurchargePercent}%`
    );
    return true;
  } finally {
    await releaseRecalculateLock(rideId);
  }
};

/**
 * Amount to authorize on a split rider's card: the rider's fare as the ONLY
 * rider on the ride, never less than the fare due now.
 *
 * When a co-rider leaves before the trip starts the fare goes back up, at most
 * to this amount, so the hold always covers it and nobody has to authorize
 * again. Only the fare due is captured; Stripe releases the rest of the hold.
 */
export const getSplitHoldAmount = async (params: {
  fareDue: number;
  distanceKm: number;
  requestedSeats: number;
  departureTime: string;
  departureAt: Date;
}): Promise<number> => {
  const alone = await calcSplitPassengerFare(
    Number(params.distanceKm) || 0,
    Number(params.requestedSeats) || 1,
    1,
    0,
    params.departureTime,
    params.departureAt,
  );
  return Math.max(roundMoney(params.fareDue), roundMoney(alone.estimatedFare));
};

// ── Cancellation refund (Cases 20, 21) ──
export const calculateCancellationRefund = async (
  paidAmount: number,
  departureTime: Date,
  rideType: 'private' | 'split'
): Promise<{
  refundAmount: number;
  platformAmount: number;
  refundReason: string;
}> => {
  if (paidAmount <= 0) {
    return {
      refundAmount: 0,
      platformAmount: 0,
      refundReason: 'no_amount_paid',
    };
  }

  const restrictionHours = await getRefundRestrictionHours(rideType);
  const now = new Date();
  const hoursBeforeDep = (departureTime.getTime() - now.getTime()) / 3600000;

  if (hoursBeforeDep < 0) {
    return {
      refundAmount: 0,
      platformAmount: paidAmount,
      refundReason: 'cancelled_after_departure',
    };
  }

  // Fee percentages come from settings (defaults: 0% outside, 100% inside the window).
  const fees = await getCancellationFeePercents();
  const split = (feePercent: number) => {
    const platformAmount = roundMoney((paidAmount * feePercent) / 100);
    // Refund = paid - fee, so the two always add up to exactly what was paid.
    return { platformAmount, refundAmount: roundMoney(paidAmount - platformAmount) };
  };

  if (hoursBeforeDep <= restrictionHours) {
    return {
      ...split(fees.late),
      refundReason: `${rideType}_refund_restricted_${restrictionHours}h_before_pickup`,
    };
  }

  return {
    ...split(fees.early),
    refundReason: 'outside_refund_restriction_window',
  };
};
export const transferRideOwnership = async (
  rideId: string,
  cancelledUserId: string,
  io?: any
): Promise<boolean> => {
  const remaining = await Passenger.find({
    rideId,
    userId: { $ne: cancelledUserId },
    status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
  })
    .sort({ createdAt: 1 })
    .lean();

  if (!remaining.length) return false;

  const newOwner = remaining[0];

  await Ride.findByIdAndUpdate(rideId, {
    rideCreatedBy: newOwner.userId,
    pickup: newOwner.pickup,
    destination: newOwner.destination,
  });

  const ride = await Ride.findById(rideId).select('driverId').lean();
  if (ride?.driverId && io) {
    io.to(`driver:${ride.driverId}`).emit('ride:pickup-updated', {
      rideId,
      newPickup: newOwner.pickup,
      newDestination: newOwner.destination,
      message: 'Pickup updated - original creator cancelled.',
    });
  }

  console.log(`✅ Ride ${rideId} ownership -> user ${newOwner.userId}`);
  return true;
};


export const lockSplitRideFare = async (
  rideId: string,
  reason: 'departure_time' | 'trip_start',
  io?: any
): Promise<boolean> => {
  const ride = await Ride.findById(rideId);
  if (!ride || ride.type !== 'split') return false;
  if ((ride as any).splitFareLocked) return true;

  // Never lock on stale estimates: if the recalculation could not run, leave the ride unlocked
  // so the next attempt (cron or trip start) recalculates first.
  const recalculated = await recalculateSplitFares(rideId, 'passenger_joined', io);
  if (!recalculated) return false;

  const lockedRide = await Ride.findOneAndUpdate(
    { _id: rideId, splitFareLocked: { $ne: true } },
    {
      splitFareLocked: true,
      splitFareLockedAt: new Date(),
      splitFareLockReason: reason,
    },
    { returnDocument: 'after' }
  );

  if (lockedRide && io) {
    io.to(`ride:${rideId}`).emit('ride:split-fare-locked', {
      rideId,
      reason,
      lockedAt: lockedRide.splitFareLockedAt,
      message: 'Split ride fare has been finalized.',
    });
  }

  return Boolean(lockedRide || (ride as any).splitFareLocked);
};













