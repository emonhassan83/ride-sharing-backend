import Stripe from 'stripe';
import httpStatus from 'http-status';
import QueryBuilder from '../../builder/QueryBuilder';
import { Payment } from './payment.model';
import mongoose, { startSession } from 'mongoose';
import { PAYMENT_METHOD, PAYMENT_STATUS } from './payment.constant';
import { BOOKING_STATUS } from '../booking/booking.constant';
import { User } from '../user/user.model';
import { Chat } from '../chat/chat.models';
import { CHAT_STATUS } from '../chat/chat.constants';
import ApiError from '../../errors/ApiError';
import { config } from '../../config/env.config';
import { Booking } from '../booking/booking.model';
import { generateTransactionId } from '../../utils/generateTransctionId';
import { paymentNotifyToUser } from './payment.utils';
import { StatusCodes } from 'http-status-codes';
import { Passenger } from '../passenger/passenger.model';
import { PASSENGER_STATUS } from '../passenger/passenger.constant';
import { BOOKING_CLOSED_FOR_PAYMENT_MESSAGE, isClosedForPayment } from '../../utils/acceptGuard.utils';
import { USER_ROLE } from '../user/user.constant';
import { Ride } from '../ride/ride.model';
import { RIDE_STATUS, RIDE_TYPE } from '../ride/ride.constant';
import { getIO } from '../../socket/socket.init';
import { joinUserToRideRoom } from '../../socket/utils/userRooms';
import {
  emitNewRideRequestToDriver,
  notifyNearbyDrivers,
  notifyNearbyDriversForSplitRide,
  notifyRiderDriversNotified,
} from '../../utils/notifyDrivers.utils';
import { getRedisClient } from '../../config/redis.config';
import { getSplitHoldAmount, recalculateSplitFares } from '../../utils/splitFare.utils';
import {
  acquireSplitJoinLock,
  enforceSplitMaxRidersAfterJoin,
  releaseSplitJoinLock,
} from '../../utils/splitMatching.utils';
import { assertMinimumBookingLeadTime, assertSplitMinimumDistance, getDepartureDateTime } from '../../utils/rideSchedule.utils';
import { loadFareSettings } from '../../utils/fareCalculator';
import {
  computeDriverPayoutFromPassengerTotal,
  roundMoney,
} from '../../utils/fareMath.utils';
import { toLuggageFyiView } from '../../utils/luggage.utils';
import { MetaService } from '../meta/meta.service';

const stripe = new Stripe(config.pay?.secretKey as string, {
  apiVersion: '2026-06-24.dahlia',
  typescript: true,
});
const isBookingPaymentReadyForMatching = (status: any): boolean =>
  [PAYMENT_STATUS.authorized, PAYMENT_STATUS.paid].includes(status);

const attachIntendedSplitRideAfterPayment = async (
  passenger: any,
  booking: any,
) => {
  const redis = getRedisClient();
  const intendedRideId = await redis.hget(
    `split:matching:passenger:${passenger._id}`,
    'intendedRideId',
  );
  if (!intendedRideId) return null;

  const ride = await Ride.findById(intendedRideId).lean();
  if (
    !ride ||
    (ride as any).splitFareLocked ||
    ![RIDE_STATUS.pending, RIDE_STATUS.accepted].includes(ride.status as any)
  ) {
    return null;
  }

  const locked = await acquireSplitJoinLock(intendedRideId);
  if (!locked) return null;

  try {
    const matchedVia =
      (await redis.hget(
        `split:matching:passenger:${passenger._id}`,
        'matchedVia',
      )) || 'auto_existing';

    const attached = await Passenger.findOneAndUpdate(
      {
        _id: passenger._id,
        status: PASSENGER_STATUS.split_matching,
        rideId: null,
      },
      {
        rideId: ride._id,
        status: PASSENGER_STATUS.pending,
        matchedVia,
        matchedAt: new Date(),
        originalRideIntent: 'split',
      },
      { returnDocument: 'after' },
    );
    if (!attached) return null;

    const cap = await enforceSplitMaxRidersAfterJoin(
      ride._id,
      passenger._id,
      'detach_to_matching',
    );
    if (!cap.ok) return null;

    const updatedBooking = await Booking.findByIdAndUpdate(
      booking._id,
      { rideId: ride._id, driverId: (ride as any).driverId || null },
      { returnDocument: 'after' },
    );
    if (!updatedBooking) return null;

    await recalculateSplitFares(ride._id.toString(), 'passenger_joined', getIO());
    await redis.del(`split:matching:passenger:${passenger._id}`);
    await redis.hset(`ride:request:${ride._id}:${passenger._id}`, {
      userId: passenger.userId.toString(),
      passengerId: passenger._id.toString(),
      rideId: ride._id.toString(),
      bookingId: updatedBooking._id.toString(),
      matchingStatus: 'matched_after_payment',
      timestamp: Date.now().toString(),
    });

    joinUserToRideRoom(getIO(), passenger.userId, ride._id);
    getIO().to(`user:${passenger.userId}`).emit('split-ride:matched', {
      rideId: ride._id,
      passengerId: passenger._id,
      bookingId: updatedBooking._id,
      matchedVia,
      message: 'Your split ride request has been matched. Drivers are being notified.',
    });

    return {
      ride,
      passenger: attached.toObject(),
      booking: updatedBooking.toObject(),
    };
  } finally {
    await releaseSplitJoinLock(intendedRideId);
  }
};

const startRideMatchingAfterPayment = async (bookingId: string): Promise<number> => {
  let booking: any = await Booking.findById(bookingId).lean();
  if (!booking || !isBookingPaymentReadyForMatching(booking.paymentStatus)) return 0;

  let passenger: any = await Passenger.findById(booking.passengerId).lean();
  if (!passenger) return 0;

  if (passenger.status === PASSENGER_STATUS.split_matching || !booking.rideId) {
    const attached = await attachIntendedSplitRideAfterPayment(passenger, booking);
    if (attached) {
      passenger = attached.passenger;
      booking = attached.booking;
    } else {
      const redis = getRedisClient();
      await redis.hset(`split:matching:passenger:${passenger._id}`, {
        bookingId: booking._id.toString(),
        passengerId: passenger._id.toString(),
        userId: booking.userId.toString(),
        matchingStatus: 'split_matching_authorized',
        lastCheckedAt: Date.now().toString(),
      });
      return 0;
    }
  }

  if (passenger.status !== PASSENGER_STATUS.pending) return 0;

  const ride = await Ride.findById(booking.rideId).lean();
  if (!ride) return 0;

  const rider = await User.findById(booking.userId)
    .select('_id name profileImage')
    .lean();

  const redis = getRedisClient();
  const io = getIO();
  const ridePayload: any = {
    _id: passenger._id,
    userId: {
      _id: rider?._id || null,
      name: rider?.name || '',
      profileImage: rider?.profileImage || null,
    },
    rideId: {
      _id: ride._id,
      type: ride.type,
      id: (ride as any).id || '',
    },
    bookingId: booking._id.toString(),
    // B-15: the passenger's public booking reference (what the rider sees),
    // next to rideId.id (the trip reference).
    bookingShortId: booking.id || null,
    rideShortId: (ride as any).id || null,
    pickup: {
      address: (passenger as any).pickup?.address || (ride as any).pickup?.address,
      coordinates: (passenger as any).pickup?.coordinates || (ride as any).pickup?.coordinates,
    },
    destination: {
      address: (passenger as any).destination?.address || (ride as any).destination?.address,
      coordinates: (passenger as any).destination?.coordinates || (ride as any).destination?.coordinates,
    },
    departureDate: ride.departureDate,
    departureTime: ride.departureTime,
    rideType: ride.type,
    vehicleType: (ride as any).vehicleType || null,
    requestedSeats: (passenger as any).requestedSeats || 1,
    estimatedFare: (passenger as any).estimatedFare || booking.totalFare || 0,
    estimatedDistanceKm: (passenger as any).estimatedDistanceKm || 0,
    estimatedDurationMinutes: (passenger as any).estimatedDurationMinutes || 0,
    status: PASSENGER_STATUS.pending,
    createdAt: (passenger as any).createdAt,
    ...toLuggageFyiView(passenger),
  };

  let notified = 0;
  if (ride.type === RIDE_TYPE.split) {
    const existingDriverId = (ride as any).driverId?.toString();
    if (existingDriverId) {
      const sent = await emitNewRideRequestToDriver(
        io,
        redis,
        existingDriverId,
        ride._id.toString(),
        ridePayload,
      );
      notified = sent ? 1 : 0;

      if (sent) {
        await Ride.findByIdAndUpdate(ride._id, {
          $addToSet: { notifiedDriverIds: existingDriverId },
        });
      }
    } else {
      const pickupCoords = (passenger as any).pickup?.coordinates || (ride as any).pickup?.coordinates;
      notified = await notifyNearbyDriversForSplitRide(
        ride._id.toString(),
        (ride as any).routeGeometry,
        { lat: pickupCoords[1], lng: pickupCoords[0] },
        ridePayload,
        redis,
        io,
        passenger._id.toString()
      );
    }
  } else {
    const pickupCoords = (ride as any).pickup.coordinates;
    const reqMeta = await redis.hgetall(`ride:request:${ride._id}`);
    const selectedDriverId = reqMeta?.selectedDriverId?.trim();
    const targetDriverIds = selectedDriverId ? [selectedDriverId] : undefined;

    notified = await notifyNearbyDrivers(
      ride._id.toString(),
      { lat: pickupCoords[1], lng: pickupCoords[0] },
      ridePayload,
      redis,
      io,
      passenger._id.toString(),
      10,
      targetDriverIds,
    );
  }

  await redis.hset(`ride:request:${ride._id}`, {
    bookingId: booking._id.toString(),
    passengerId: passenger._id.toString(),
    notifiedCount: notified.toString(),
    matchingStatus: notified > 0 ? 'notified' : 'scheduled_pending',
    lastNotifiedAt: notified > 0 ? Date.now().toString() : '',
  });
  await redis.zadd(
    'ride:matching:queue',
    getDepartureDateTime(ride.departureDate, ride.departureTime).getTime(),
    ride._id.toString(),
  );

  // rideRequest / splitRideRequest only create the request; drivers are
  // notified here, after payment authorization. Tell the rider how many.
  // Returns the cumulative count so a retried confirm never reports 0.
  const riderUserId = booking.userId?.toString();
  if (!riderUserId) return notified;

  return notifyRiderDriversNotified({
    io,
    userId: riderUserId,
    rideId: ride._id.toString(),
    passengerId: passenger._id.toString(),
    bookingId: booking._id.toString(),
    newlyNotified: notified,
  });
};

/* =====================================================
   🔹 CREATE PAYMENT INTENT (IN-APP STRIPE SDK)
===================================================== */
const createPaymentIntent = async (payload: {
  booking: string;
  user: string;
  paymentMethodId?: string;
}) => {
  const { booking: bookingId, user: userId, paymentMethodId } = payload;

  // ── 1. Validate booking ───────────────────────────────────────────────────
  const booking = await Booking.findById(bookingId);
  if (!booking) throw new ApiError(StatusCodes.NOT_FOUND, 'Booking not found');
  if (booking.userId.toString() !== userId)
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'This booking does not belong to you'
    );
  if (booking.paymentStatus === PAYMENT_STATUS.paid)
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Payment already completed for this booking'
    );
  const passenger = await Passenger.findById(booking.passengerId).lean();
  if (!passenger) throw new ApiError(StatusCodes.NOT_FOUND, 'Passenger not found');

  // Issue 14: a cancelled/refunded booking must not be paid (and later captured) again.
  if (isClosedForPayment(booking, passenger)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, BOOKING_CLOSED_FOR_PAYMENT_MESSAGE);
  }

  const ride = booking.rideId ? await Ride.findById(booking.rideId).lean() : null;
  if (!ride && passenger.status !== PASSENGER_STATUS.split_matching) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Ride not found');
  }

  const scheduleSource: any = ride || passenger;
  const departureDateTime = getDepartureDateTime(
    scheduleSource.departureDate,
    scheduleSource.departureTime,
  );
  if (departureDateTime.getTime() <= Date.now()) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Cannot pay for a ride whose departure time has already passed',
    );
  }

  const rideTypeForSchedule = ride?.type || RIDE_TYPE.split;
  if (rideTypeForSchedule === RIDE_TYPE.split) {
    await assertSplitMinimumDistance(Number((passenger as any).estimatedDistanceKm || 0));
  }

  // ── 2. Validate user ──────────────────────────────────────────────────────
  const user = await User.findById(userId);
  if (!user || user.isDeleted)
    throw new ApiError(StatusCodes.NOT_FOUND, 'User not found');

  // ── 3. Create / reuse Stripe customer for in-app SDK + saved cards ────────
  let customerId = user.customerId;
  if (!customerId) {
    const customer = await stripe.customers.create({
      name: user.name || 'Customer',
      email: user.email || undefined,
      metadata: { userId: user._id.toString() },
    });

    customerId = customer.id;
    await User.findByIdAndUpdate(userId, { customerId });
  }

  if (paymentMethodId) {
    const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);

    if (paymentMethod.type !== 'card') {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Only card payments are allowed');
    }

    if (
      paymentMethod.customer &&
      paymentMethod.customer.toString() !== customerId
    ) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        'This card does not belong to this user'
      );
    }
  }

  const ephemeralKey = await stripe.ephemeralKeys.create(
    { customer: customerId },
    { apiVersion: '2026-06-24.dahlia' }
  );

  // ── 4. Get platform commission from settings ──────────────────────────────
  const totalFare = Math.round(booking.totalFare * 100) / 100;
  const rideType = (ride?.type || RIDE_TYPE.private) as 'private' | 'split';
  const isMatchedSplit =
    rideType === RIDE_TYPE.split &&
    Number((passenger as any).surchargeAmount || 0) > 0;
  const { platformCommission, providerEarning, commissionPercent } =
    await getCommissionBreakdown(totalFare, rideType, isMatchedSplit);

  if (totalFare <= 0) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Invalid payment amount');
  }

  // Split riders are authorized for their solo fare (see getSplitHoldAmount);
  // `totalFare` stays the amount that is captured.
  const holdAmount =
    rideTypeForSchedule === RIDE_TYPE.split
      ? await getSplitHoldAmount({
          fareDue: totalFare,
          distanceKm: (passenger as any).estimatedDistanceKm,
          requestedSeats: (passenger as any).requestedSeats,
          departureTime: scheduleSource.departureTime,
          departureAt: departureDateTime,
        })
      : totalFare;

  console.log(
    `💰 Fare: ${totalFare} | Hold: ${holdAmount} | Commission (${commissionPercent}%): ${platformCommission} | Provider: ${providerEarning}`
  );

  // ── 5. Check existing unpaid payment ──────────────────────────────────────
  const transactionId = generateTransactionId();

  // A refunded or released payment is a closed record: never reuse it (it would
  // overwrite the refund history and could be flipped back to "paid").
  let payment = await Payment.findOne({
    booking: bookingId,
    user: userId,
    isPaid: false,
    status: { $nin: [PAYMENT_STATUS.refunded, PAYMENT_STATUS.cancelled_authorization] },
  });

  if (!payment) {
    payment = await Payment.create({
      user: userId,
      provider: booking.driverId,
      booking: bookingId,
      method: PAYMENT_METHOD.card,
      transactionId,
      amount: totalFare,
      authorizedAmount: holdAmount,
      amountToCapture: totalFare,
      authorizationExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      platformCommission,
      providerEarning,
      status: PAYMENT_STATUS.unpaid,
      isPaid: false,
    });
  } else {
    payment.transactionId = transactionId;
    payment.amount = totalFare;
    payment.authorizedAmount = holdAmount;
    payment.amountToCapture = totalFare;
    payment.authorizationExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    payment.platformCommission = platformCommission;
    payment.providerEarning = providerEarning;
    payment.method = PAYMENT_METHOD.card;
    await payment.save();
  }

  // ── 6. Create Stripe PaymentIntent for frontend Stripe SDK ────────────────
  const paymentIntent = await stripe.paymentIntents.create({
    amount: Math.round(holdAmount * 100),
    currency: 'eur',
    customer: customerId,
    payment_method_types: ['card'],
    capture_method: 'manual',
    ...(paymentMethodId
      ? { payment_method: paymentMethodId, confirm: true }
      : {}),
    metadata: {
      bookingId: bookingId.toString(),
      userId: userId.toString(),
      paymentId: payment._id.toString(),
    },
    description: `Ride Booking - ${booking._id}`,
  });

  payment.paymentIntentId = paymentIntent.id;
  payment.authorizedAmount = holdAmount;
  payment.amountToCapture = totalFare;
  payment.authorizationExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await payment.save();

  return {
    fareAmount: totalFare,
    holdAmount,
    clientSecret: paymentIntent.client_secret,
    paymentIntentId: paymentIntent.id,
    paymentStatus: paymentIntent.status,
    requiresAction: paymentIntent.status === 'requires_action',
    paymentId: payment._id,
    customerId,
    ephemeralKey: ephemeralKey.secret,
    bookingShortId: (booking as any).id,
    notifiedDrivers: 0,
  };
};

const confirmPayment = async (
  payload: Record<string, any>,
  requester?: { userId: string; role: string },
) => {
  const { paymentIntentId: requestedPaymentIntentId, paymentId } = payload;

  const session = await startSession();
  let paymentIntentId: string | null = requestedPaymentIntentId || null;
  let transactionStarted = false;
  let committed = false;
  // Security: the auto-refund below used to run on ANY error. Anyone could post a
  // real (already captured) intent id with a bogus paymentId and get the money
  // refunded while the ride stayed "paid". It now runs only when this call has
  // verified the intent belongs to the caller's payment, the money was taken,
  // and recording it failed before the transaction committed.
  let refundOnFailure = false;
  // Stripe idempotency key of that auto-refund (one full refund per payment).
  let autoRefundKey = '';
  let recalcRideId: string | null = null;

  try {
    if (!paymentIntentId && !paymentId) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Payment intent ID or payment ID is required'
      );
    }

    const paymentIntent = paymentIntentId
      ? await stripe.paymentIntents.retrieve(paymentIntentId)
      : null;

    if (
      paymentIntent &&
      !['succeeded', 'requires_capture'].includes(paymentIntent.status)
    ) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Payment authorization not successful on Stripe'
      );
    }

    paymentIntentId = paymentIntent?.id || paymentIntentId;
    const resolvedPaymentId = paymentId || paymentIntent?.metadata?.paymentId;

    if (!resolvedPaymentId) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Payment ID is required');
    }

    session.startTransaction();
    transactionStarted = true;

    // ── 1. Payment check ──
    const payment = await Payment.findById(resolvedPaymentId).session(session);
    if (!payment) throw new ApiError(httpStatus.NOT_FOUND, 'Payment not found');

    // Only the rider who owns the payment (or an admin) may confirm it.
    if (
      requester &&
      requester.role !== USER_ROLE.admin &&
      String(payment.user) !== String(requester.userId)
    ) {
      throw new ApiError(httpStatus.FORBIDDEN, 'This payment does not belong to you');
    }

    // The Stripe intent must be the one created for this payment.
    if (paymentIntent && String(paymentIntent.metadata?.paymentId || '') !== String(payment._id)) {
      throw new ApiError(httpStatus.BAD_REQUEST, 'Payment intent does not match this payment');
    }

    // ✅ Idempotency guard - already paid, skip everything
    if (payment.isPaid) {
      await session.commitTransaction();
      committed = true;
      return payment;
    }

    // ── 2. Booking check ──
    const booking = await Booking.findById(payment.booking).session(session);
    if (!booking) throw new ApiError(httpStatus.NOT_FOUND, 'Booking not found');

    // Issue 14: refund paths set isPaid=false, so the isPaid guard above let a
    // repeated confirm turn a refunded payment back into "paid" (rider kept the
    // wallet refund too). Refunded/released payments and closed bookings are final.
    if (
      [PAYMENT_STATUS.refunded, PAYMENT_STATUS.cancelled_authorization].includes(payment.status as any) ||
      isClosedForPayment(booking, null)
    ) {
      throw new ApiError(httpStatus.BAD_REQUEST, BOOKING_CLOSED_FOR_PAYMENT_MESSAGE);
    }

    // From here on the request is legitimate: if the money was actually taken and
    // recording it fails, give it back.
    refundOnFailure = paymentIntent?.status === 'succeeded';
    autoRefundKey = `refund:payment:${payment._id}:confirm-failure:full`;

    if (paymentIntent?.status === 'requires_capture') {
      payment.isPaid = false;
      payment.status = PAYMENT_STATUS.authorized;
      payment.paymentIntentId = paymentIntent.id;
      payment.authorizedAmount = Math.round(((paymentIntent.amount || payment.amount * 100) / 100) * 100) / 100;
      payment.amountToCapture = payment.amountToCapture || payment.authorizedAmount;
      payment.authorizationExpiresAt = payment.authorizationExpiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await payment.save({ session });

      booking.paymentStatus = PAYMENT_STATUS.authorized as any;
      booking.amountPaid = 0;
      await booking.save({ session });

      await Passenger.findByIdAndUpdate(
        booking.passengerId,
        { paymentStatus: PAYMENT_STATUS.authorized },
        { session }
      );

      await session.commitTransaction();
      committed = true;
      const notifiedDrivers = await startRideMatchingAfterPayment(booking._id.toString());
      return {
        success: true,
        message: 'Payment authorized successfully. It will be captured at the correct ride payment capture point.',
        payment,
        bookingShortId: (booking as any).id,
        notifiedDrivers,
      };
    }

    if (!booking.driverId) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Driver has not accepted this booking yet. Payment can only be captured after driver acceptance.'
      );
    }

    if (booking.paymentStatus === PAYMENT_STATUS.paid) {
      // Booking already paid but payment record not updated - sync it
      await Payment.findByIdAndUpdate(
        payment._id,
        { isPaid: true, status: PAYMENT_STATUS.paid, paymentIntentId },
        { session }
      );
      await session.commitTransaction();
      committed = true;
      return payment;
    }

    // ── 3. Update payment ──
    payment.isPaid = true;
    payment.status = PAYMENT_STATUS.paid;
    payment.paymentIntentId = paymentIntentId as string;
    await payment.save({ session });

    // ── 4. Update booking ──
    booking.paymentStatus = PAYMENT_STATUS.paid;
    booking.bookingStatus = BOOKING_STATUS.accepted;
    booking.amountPaid = booking.totalFare;
    await booking.save({ session });

    // ── 4.5:  Update passenger ──
    await Passenger.findByIdAndUpdate(
      booking.passengerId,
      { paymentStatus: PAYMENT_STATUS.paid },
      { returnDocument: 'after' }
    );

    // ── 5. Update passenger & ride ──
    const passenger = await Passenger.findById(booking.passengerId).session(
      session
    );
    if (!passenger)
      throw new ApiError(httpStatus.NOT_FOUND, 'Passenger not found');

    const ride = await Ride.findById(booking.rideId).session(session);
    if (!ride) throw new ApiError(httpStatus.NOT_FOUND, 'Ride not found');

    if (ride.type === RIDE_TYPE.split) {
      recalcRideId = ride._id.toString();
      payment.providerEarning = 0;
      await payment.save({ session });
    }

    // ✅ Seat availability check
    const newBookedSeats =
      (ride.bookedSeats || 0) + (passenger.requestedSeats || 1);
    if (newBookedSeats > ride.totalSeats) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Not enough seats available in the ride'
      );
    }

    // ✅ Bug 5 fix: bookedSeats + malePassengers + femalePassengers all here
    await Ride.findByIdAndUpdate(
      ride._id,
      {
        $inc: {
          bookedSeats: passenger.requestedSeats || 1,
          malePassengers: passenger.malePassengers || 0, // ✅ added
          femalePassengers: passenger.femalePassengers || 0, // ✅ added
        },
      },
      { session }
    );

    // ✅ Redis bookedSeats sync - also update driver hash
    const driverId = booking.driverId?.toString();
    if (driverId) {
      const redis = getRedisClient();
      await redis.hincrby(
        `driver:${driverId}:details`,
        'bookedSeats',
        passenger.requestedSeats || 1
      );
    }

    // ── 6. Provider wallet update - duplicate safe ──
    // Only increment wallet if providerEarning > 0 and not already credited
    // We use paymentIntentId as the idempotency key stored on payment doc
    // Since payment.isPaid was false above, this is guaranteed to run once only
    // Provider wallet is credited only after ride completion.

    // ── 7. Create chat ──
    const existingChat = await Chat.findOne({ booking: booking._id }).session(
      session
    );
    if (!existingChat) {
      await Chat.create(
        [
          {
            booking: booking._id,
            participants: [booking.userId, booking.driverId as any],
            status: CHAT_STATUS.accepted,
          },
        ],
        { session }
      );
    }

    /* ========= 6. Notifications ========= */
    const user = await User.findById(booking.userId);
    if (user?.fcmToken) await paymentNotifyToUser('SUCCESS', payment, user);

    await session.commitTransaction();
    committed = true;

    if (recalcRideId) {
      // Do not report payment completion before existing split passengers
      // have received their fare adjustment.
      try {
        await recalculateSplitFares(recalcRideId, 'passenger_paid', getIO());
      } catch (err) {
        // The payment transaction is already committed. A recalculation
        // failure must not trigger the payment rollback/refund path below.
        console.error('Recalculate error after payment:', err);
      }
    }

    return payment;
  } catch (error: any) {
    if (transactionStarted && !committed) await session.abortTransaction();

    // Auto-refund only for a verified request whose captured money could not be
    // recorded (never for validation failures, and never after a commit). A closed
    // booking is rejected before this flag is set, so it is never refunded twice.
    if (refundOnFailure && !committed && paymentIntentId) {
      try {
        await stripe.refunds.create(
          { payment_intent: paymentIntentId },
          { idempotencyKey: autoRefundKey },
        );
      } catch (refundError: any) {
        console.error('Refund failed:', refundError.message);
      }
    }

    if (error instanceof ApiError) throw error;
    throw new ApiError(httpStatus.BAD_GATEWAY, error.message);
  } finally {
    session.endSession();
  }
};

/* =====================================================
   🔹 PAY WITH WALLET (Direct Deduction)
===================================================== */
type TCaptureAuthorizedOptions = {
  incrementRideSeats?: boolean;
  createChat?: boolean;
  recalculateSplit?: boolean;
  updateBookingStatus?: boolean;
};

const getCommissionBreakdown = async (
  totalFare: number,
  rideType: 'private' | 'split' = 'private',
  isMatchedSplit = false,
) => {
  const settings = await loadFareSettings();
  const payout = computeDriverPayoutFromPassengerTotal(
    totalFare,
    rideType,
    settings,
    isMatchedSplit,
  );

  return {
    platformCommission: roundMoney(
      payout.driverPlatformFeeAmount + payout.driverVatAmount,
    ),
    providerEarning: payout.driverEarningAmount,
    commissionPercent: settings.driverPlatformFeePercent,
    vatPercent: settings.driverVatPercent,
    driverGrossAmount: payout.komistraGross,
    driverPlatformFeeAmount: payout.driverPlatformFeeAmount,
    driverVatAmount: payout.driverVatAmount,
  };
};

const isMongoWriteConflict = (error: any): boolean => {
  const msg = String(error?.message || error || '');
  return (
    error?.code === 112 ||
    error?.codeName === 'WriteConflict' ||
    error?.errorLabels?.includes?.('TransientTransactionError') ||
    /Write conflict/i.test(msg)
  );
};

/**
 * Capture Stripe first (outside Mongo txn), then apply a short DB transaction.
 * Holding a txn open during Stripe API calls caused:
 * "Write conflict during plan execution and yielding is disabled".
 */
const captureAuthorizedBookingPayment = async (
  bookingId: string,
  driverId: string,
  options: TCaptureAuthorizedOptions = {}
) => {
  const {
    incrementRideSeats = true,
    createChat = true,
    recalculateSplit = true,
    updateBookingStatus = true,
  } = options;

  const bookingPre = await Booking.findById(bookingId);
  if (!bookingPre) throw new ApiError(httpStatus.NOT_FOUND, 'Booking not found');

  const paymentPre = await Payment.findOne({
    booking: bookingId,
    status: {
      $in: [PAYMENT_STATUS.authorized, PAYMENT_STATUS.requires_reauthorization, PAYMENT_STATUS.paid],
    },
  });

  // Already captured — just ensure driver is linked and exit
  if (paymentPre?.status === PAYMENT_STATUS.paid && paymentPre.isPaid) {
    await Booking.findByIdAndUpdate(bookingId, {
      $set: {
        driverId: new mongoose.Types.ObjectId(driverId),
        ...(updateBookingStatus ? { bookingStatus: BOOKING_STATUS.accepted } : {}),
      },
    });
    return paymentPre;
  }

  if (!paymentPre || paymentPre.isPaid) {
    await Booking.findByIdAndUpdate(bookingId, {
      $set: {
        driverId: new mongoose.Types.ObjectId(driverId),
        ...(updateBookingStatus ? { bookingStatus: BOOKING_STATUS.accepted } : {}),
      },
    });
    return null;
  }

  if (paymentPre.status === PAYMENT_STATUS.requires_reauthorization) {
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      'Payment requires re-authorization before this ride can be started'
    );
  }

  const finalFare =
    Math.round(
      Number(paymentPre.amountToCapture || bookingPre.totalFare || paymentPre.amount) * 100,
    ) / 100;
  const captureAmount = Math.round(finalFare * 100);

  // ── Stripe OUTSIDE Mongo transaction (critical) ──────────────────────────
  let capturedIntent: Stripe.PaymentIntent | null = null;
  if (paymentPre.paymentIntentId) {
    const intent = await stripe.paymentIntents.retrieve(paymentPre.paymentIntentId);
    if (intent.status === 'requires_capture') {
      // Idempotent: a retried capture of the same amount is not taken twice.
      capturedIntent = await stripe.paymentIntents.capture(
        paymentPre.paymentIntentId,
        { amount_to_capture: captureAmount },
        { idempotencyKey: `capture:payment:${paymentPre._id}:amount:${captureAmount}` },
      );
    } else if (intent.status === 'succeeded') {
      capturedIntent = intent;
    } else {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        `Payment cannot be captured. Current status: ${intent.status}`
      );
    }
  }

  if (capturedIntent && capturedIntent.status !== 'succeeded') {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Payment capture failed');
  }

  const passengerPre = await Passenger.findById(bookingPre.passengerId).lean();
  if (!passengerPre) throw new ApiError(httpStatus.NOT_FOUND, 'Passenger not found');

  const ridePre = bookingPre.rideId
    ? await Ride.findById(bookingPre.rideId).select('type').lean()
    : null;
  const rideType = (ridePre?.type || RIDE_TYPE.private) as 'private' | 'split';
  const isMatchedSplit =
    rideType === RIDE_TYPE.split && Number((passengerPre as any).surchargeAmount || 0) > 0;
  const { platformCommission, providerEarning } = await getCommissionBreakdown(
    finalFare,
    rideType,
    isMatchedSplit,
  );

  let recalcRideId: string | null = null;
  let savedPayment: any = null;

  // ── Short Mongo txn with retry on write conflict ─────────────────────────
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const session = await startSession();
    try {
      session.startTransaction();

      const booking = await Booking.findById(bookingId).session(session);
      if (!booking) throw new ApiError(httpStatus.NOT_FOUND, 'Booking not found');

      const payment = await Payment.findOne({
        booking: bookingId,
        status: { $in: [PAYMENT_STATUS.authorized, PAYMENT_STATUS.paid] },
      }).session(session);

      if (!payment) {
        booking.driverId = new mongoose.Types.ObjectId(driverId) as any;
        if (updateBookingStatus) booking.bookingStatus = BOOKING_STATUS.accepted;
        await booking.save({ session });
        await session.commitTransaction();
        savedPayment = null;
        break;
      }

      // Idempotent if another attempt already marked paid
      if (payment.status === PAYMENT_STATUS.paid && payment.isPaid) {
        booking.driverId = new mongoose.Types.ObjectId(driverId) as any;
        if (updateBookingStatus) booking.bookingStatus = BOOKING_STATUS.accepted;
        await booking.save({ session });
        await session.commitTransaction();
        savedPayment = payment;
        break;
      }

      const passenger = await Passenger.findById(booking.passengerId).session(session);
      if (!passenger) throw new ApiError(httpStatus.NOT_FOUND, 'Passenger not found');

      const ride = booking.rideId
        ? await Ride.findById(booking.rideId).session(session)
        : null;

      payment.provider = new mongoose.Types.ObjectId(driverId) as any;
      payment.amount = finalFare;
      payment.amountToCapture = finalFare;
      payment.platformCommission = platformCommission;
      payment.providerEarning =
        ride?.type === RIDE_TYPE.split ? 0 : providerEarning;
      payment.status = PAYMENT_STATUS.paid;
      payment.isPaid = true;
      await payment.save({ session });

      booking.driverId = new mongoose.Types.ObjectId(driverId) as any;
      booking.paymentStatus = PAYMENT_STATUS.paid as any;
      if (updateBookingStatus) booking.bookingStatus = BOOKING_STATUS.accepted;
      booking.totalFare = finalFare;
      booking.amountPaid = finalFare;
      await booking.save({ session });

      await Passenger.findByIdAndUpdate(
        booking.passengerId,
        { paymentStatus: PAYMENT_STATUS.paid, paidAmount: finalFare },
        { session },
      );

      if (ride) {
        if (ride.type === RIDE_TYPE.split && recalculateSplit) {
          recalcRideId = ride._id.toString();
        }
        if (incrementRideSeats) {
          await Ride.findByIdAndUpdate(
            ride._id,
            {
              $inc: {
                bookedSeats: passenger.requestedSeats || 1,
                malePassengers: passenger.malePassengers || 0,
                femalePassengers: passenger.femalePassengers || 0,
              },
            },
            { session },
          );
        }
      }

      if (createChat) {
        const existingChat = await Chat.findOne({ booking: booking._id }).session(session);
        if (!existingChat) {
          await Chat.create(
            [
              {
                booking: booking._id,
                participants: [booking.userId, booking.driverId as any],
                status: CHAT_STATUS.accepted,
              },
            ],
            { session },
          );
        }
      }

      await session.commitTransaction();
      savedPayment = payment;
      break;
    } catch (error: any) {
      try {
        await session.abortTransaction();
      } catch {
        /* ignore */
      }

      if (isMongoWriteConflict(error) && attempt < maxAttempts) {
        console.warn(
          `captureAuthorizedBookingPayment write conflict (attempt ${attempt}/${maxAttempts}), retrying...`,
        );
        await new Promise((r) => setTimeout(r, 50 * attempt));
        continue;
      }

      if (error instanceof ApiError) throw error;
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        error.message || 'Payment capture failed',
      );
    } finally {
      session.endSession();
    }
  }

  if (recalcRideId) {
    try {
      await recalculateSplitFares(recalcRideId, 'passenger_paid', getIO());
    } catch (err) {
      console.error('Recalculate error after capture:', err);
    }
  }

  return savedPayment;
};

const cancelAuthorizedBookingPayment = async (bookingId: string) => {
  const payment = await Payment.findOne({
    booking: bookingId,
    status: { $in: [PAYMENT_STATUS.authorized, PAYMENT_STATUS.requires_reauthorization] },
    isPaid: false,
  });

  if (!payment) return false;

  if (payment.paymentIntentId) {
    try {
      const intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
      if (intent.status === 'requires_capture') {
        await stripe.paymentIntents.cancel(payment.paymentIntentId);
      }
    } catch (error: any) {
      console.error('Failed to cancel authorized payment:', error.message);
    }
  }

  payment.status = PAYMENT_STATUS.cancelled_authorization;
  payment.isPaid = false;
  payment.amountToCapture = 0;
  await payment.save();

  const booking = await Booking.findById(bookingId);
  if (booking) {
    booking.paymentStatus = PAYMENT_STATUS.cancelled_authorization as any;
    booking.amountPaid = 0;
    await booking.save();

    await Passenger.findByIdAndUpdate(booking.passengerId, {
      paymentStatus: PAYMENT_STATUS.cancelled_authorization,
    });
  }

  return true;
};
const payWithWallet = async (payload: { booking: string; user: string }) => {
  const { booking: bookingId, user: userId } = payload;

  const session = await mongoose.startSession();
  let recalcRideId: string | null = null;
  let walletBalanceAfter = 0;
  session.startTransaction();

  try {
    // ── 1. Validate Booking ──
    const booking = await Booking.findById(bookingId).session(session);
    if (!booking)
      throw new ApiError(StatusCodes.NOT_FOUND, 'Booking not found');

    if (booking.userId.toString() !== userId) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        'This booking does not belong to you'
      );
    }

    if (booking.paymentStatus === PAYMENT_STATUS.paid) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Payment already completed');
    }
    if (isClosedForPayment(booking, null)) {
      throw new ApiError(StatusCodes.BAD_REQUEST, BOOKING_CLOSED_FOR_PAYMENT_MESSAGE);
    }

    // ── 2. Validate User & Wallet Balance ──
    const user = await User.findById(userId).session(session);
    if (!user || user.isDeleted) {
      throw new ApiError(StatusCodes.NOT_FOUND, 'User not found');
    }

    const totalFare = booking.totalFare;

    if (user.wallet < totalFare) {
      throw new ApiError(
        StatusCodes.BAD_REQUEST,
        `Insufficient wallet balance. Required: ${totalFare}, Available: ${user.wallet}`
      );
    }

    const ride = booking.rideId
      ? await Ride.findById(booking.rideId).session(session)
      : null;
    const passenger = await Passenger.findById(booking.passengerId).session(session);
    const rideType = (ride?.type || RIDE_TYPE.private) as 'private' | 'split';
    const isMatchedSplit =
      rideType === RIDE_TYPE.split && Number((passenger as any)?.surchargeAmount || 0) > 0;

    const isMatchingPayment = !booking.driverId;

    // Calculate driver-side commission estimate
    const { platformCommission, providerEarning } = await getCommissionBreakdown(
      totalFare,
      rideType,
      isMatchedSplit,
    );

    const transactionId = generateTransactionId();

    const payment = await Payment.create(
      [
        {
          user: userId,
          provider: booking.driverId,
          booking: bookingId,
          method: PAYMENT_METHOD.wallet,
          transactionId,
          amount: totalFare,
          platformCommission,
          providerEarning,
          status: PAYMENT_STATUS.paid,
          isPaid: true,
          paymentIntentId: null as any,
        },
      ],
      { session }
    );

    // B-01: debit atomically and only if the balance still covers the fare, so a
    // concurrent payment or withdrawal can't take the wallet below zero.
    const debitedUser = await User.findOneAndUpdate(
      { _id: userId, wallet: { $gte: totalFare } },
      { $inc: { wallet: -totalFare } },
      { session, returnDocument: 'after' }
    );
    if (!debitedUser) {
      throw new ApiError(StatusCodes.BAD_REQUEST, 'Insufficient wallet balance');
    }
    walletBalanceAfter = Math.round(Number(debitedUser.wallet || 0) * 100) / 100;

    booking.paymentStatus = PAYMENT_STATUS.paid;
    booking.amountPaid = totalFare;
    if (!isMatchingPayment) {
      booking.bookingStatus = BOOKING_STATUS.accepted;
    }
    await booking.save({ session });

    if (ride?.type === RIDE_TYPE.split) {
      payment[0].providerEarning = 0;
      await payment[0].save({ session });
    }

    if (passenger) {
      await Passenger.findByIdAndUpdate(
        booking.passengerId,
        { paymentStatus: PAYMENT_STATUS.paid },
        { session }
      );

      if (ride && !isMatchingPayment) {
        if (ride.type === RIDE_TYPE.split) {
          recalcRideId = ride._id.toString();
        }

        await Ride.findByIdAndUpdate(
          ride._id,
          {
            $inc: {
              bookedSeats: passenger.requestedSeats || 1,
              malePassengers: passenger.malePassengers || 0,
              femalePassengers: passenger.femalePassengers || 0,
            },
          },
          { session }
        );

        const driverId = booking.driverId?.toString();
        if (driverId) {
          const redis = getRedisClient();
          await redis.hincrby(
            `driver:${driverId}:details`,
            'bookedSeats',
            passenger.requestedSeats || 1
          );
        }
      }
    }

    if (!isMatchingPayment) {
      const existingChat = await Chat.findOne({ booking: booking._id }).session(
        session
      );
      if (!existingChat) {
        await Chat.create(
          [
            {
              booking: booking._id,
              participants: [booking.userId, booking.driverId as any],
              status: CHAT_STATUS.accepted,
            },
          ],
          { session }
        );
      }
    }

    await session.commitTransaction();

    // Notify only after the debit is committed, so a failed transaction never
    // produces a "payment successful" push.
    if (user?.fcmToken) {
      try {
        await paymentNotifyToUser('SUCCESS', payment[0], user);
      } catch (err: any) {
        console.warn('Wallet payment push failed:', err?.message || err);
      }
    }

    let notifiedDrivers = 0;
    if (isMatchingPayment) {
      notifiedDrivers = await startRideMatchingAfterPayment(booking._id.toString());
    }

    if (recalcRideId) {
      try {
        await recalculateSplitFares(recalcRideId, 'passenger_paid', getIO());
      } catch (err) {
        console.error('Recalculate error after wallet payment:', err);
      }
    }

    return {
      success: true,
      message: isMatchingPayment
        ? notifiedDrivers > 0
          ? `Payment successful via Wallet. ${notifiedDrivers} nearby driver(s) notified.`
          : 'Payment successful via Wallet. We will keep looking for a driver.'
        : 'Payment successful via Wallet',
      payment: payment[0],
      booking,
      // B-01: same public reference as the card flow, plus the spendable balance.
      bookingShortId: (booking as any).id,
      walletBalance: walletBalanceAfter,
      notifiedDrivers,
    };
  } catch (error: any) {
    if (session.inTransaction()) await session.abortTransaction();
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      error.message || 'Wallet payment failed'
    );
  } finally {
    session.endSession();
  }
};

const getAllPaymentsFromDB = async (query: Record<string, any>) => {
  const filter: any = {
    status: PAYMENT_STATUS.paid,
    isPaid: true,
    isDeleted: { $ne: true },
  };

  // Optional status filter (admin transactions page). Without it the list is
  // paid payments only, as before. "all" adds the refunded ones; `$and` keeps
  // the search `$or` below free.
  const statusParam = typeof query.status === 'string' ? query.status : '';
  if (statusParam === 'all') {
    delete filter.status;
    delete filter.isPaid;
    filter.$and = [
      {
        $or: [
          { status: PAYMENT_STATUS.paid, isPaid: true },
          { status: PAYMENT_STATUS.refunded },
        ],
      },
    ];
  } else if (statusParam === PAYMENT_STATUS.refunded) {
    filter.status = PAYMENT_STATUS.refunded;
    delete filter.isPaid;
  }

  // Date range in Cyprus wall-clock (Europe/Nicosia), not raw UTC midnight
  if (query.dateFrom || query.dateTo) {
    filter.createdAt = {};
    if (query.dateFrom) {
      filter.createdAt.$gte = getDepartureDateTime(String(query.dateFrom), '00:00');
    }
    if (query.dateTo) {
      // Inclusive end of local day
      const end = getDepartureDateTime(String(query.dateTo), '23:59');
      filter.createdAt.$lte = new Date(end.getTime() + 59 * 1000 + 999);
    }
  }

  // Amount range — treat "0" as valid; ignore empty / NaN
  const minAmountRaw = query.minAmount;
  const maxAmountRaw = query.maxAmount;
  const minAmount =
    minAmountRaw !== undefined && minAmountRaw !== null && minAmountRaw !== ''
      ? Number(minAmountRaw)
      : undefined;
  const maxAmount =
    maxAmountRaw !== undefined && maxAmountRaw !== null && maxAmountRaw !== ''
      ? Number(maxAmountRaw)
      : undefined;

  if (
    (minAmount !== undefined && !Number.isNaN(minAmount)) ||
    (maxAmount !== undefined && !Number.isNaN(maxAmount))
  ) {
    filter.amount = {};
    if (minAmount !== undefined && !Number.isNaN(minAmount)) {
      filter.amount.$gte = minAmount;
    }
    if (maxAmount !== undefined && !Number.isNaN(maxAmount)) {
      filter.amount.$lte = maxAmount;
    }
  }

  // Search: transactionId / payment id / user name (e.g. RavenOrg)
  const searchTerm =
    typeof query.searchTerm === 'string' ? query.searchTerm.trim() : '';
  if (searchTerm) {
    const matchedUsers = await User.find({
      name: { $regex: searchTerm, $options: 'i' },
      isDeleted: { $ne: true },
    })
      .select('_id')
      .lean();

    const userIds = matchedUsers.map((u) => u._id);
    filter.$or = [
      { transactionId: { $regex: searchTerm, $options: 'i' } },
      { id: { $regex: searchTerm, $options: 'i' } },
      ...(userIds.length ? [{ user: { $in: userIds } }] : []),
    ];
  }

  // Strip helpers so QueryBuilder never treats them as document fields.
  // Keep amount/createdAt when value is asc|desc — QueryBuilder.sort() handles those.
  const {
    minAmount: _min,
    maxAmount: _max,
    dateFrom: _from,
    dateTo: _to,
    searchTerm: _search,
    role: _role,
    status: _status,
    ...builderQuery
  } = query;

  // If amount is a real number filter (not asc/desc), apply equality and strip from builder
  if (
    builderQuery.amount !== undefined &&
    builderQuery.amount !== null &&
    builderQuery.amount !== '' &&
    !['asc', 'desc', 'ascending', 'descending', '1', '-1'].includes(
      String(builderQuery.amount).toLowerCase(),
    )
  ) {
    const exactAmount = Number(builderQuery.amount);
    if (!Number.isNaN(exactAmount)) {
      filter.amount = exactAmount;
    }
    delete builderQuery.amount;
  }

  const paymentModel = new QueryBuilder(
    Payment.find(filter).populate([
      { path: 'user', select: 'name profileImage' },
    ]),
    builderQuery,
  )
    .filter()
    .sort()
    .paginate()
    .fields();

  const data = await paymentModel.modelQuery;
  const meta = await paymentModel.countTotal();

  return {
    data,
    meta,
  };
};

// Same admin dashboard figures as GET /meta (read-only aggregation).
const getDashboardDataFromDB = async (query: Record<string, unknown>) =>
  MetaService.fetchDashboardMetaData(query);

type TPaymentRequester = { userId: string; role: string };

const idOf = (v: any): string => String(v?._id ?? v ?? '');

/** Admin, the rider on the booking, or the booking's driver. */
const canSeeBookingPayments = (
  requester: TPaymentRequester | undefined,
  owners: { userId?: any; driverId?: any; provider?: any },
): boolean => {
  if (!requester) return false;
  if (requester.role === USER_ROLE.admin) return true;
  const me = String(requester.userId);
  return [owners.userId, owners.driverId, owners.provider].some((o) => o && idOf(o) === me);
};

const getAPaymentsFromDB = async (id: string, requester?: TPaymentRequester) => {
  const payment = await Payment.findById(id).populate([
    { path: 'booking', select: 'user status paymentStatus driverId' },
    { path: 'user', select: 'name email photoUrl phone' },
  ]);
  if (!payment || payment?.isDeleted) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Payment not found!');
  }

  // Security: any logged-in user could read any payment (with the payer's email and phone).
  if (
    !canSeeBookingPayments(requester, {
      userId: payment.user,
      provider: payment.provider,
      driverId: (payment.booking as any)?.driverId,
    })
  ) {
    throw new ApiError(httpStatus.FORBIDDEN, 'You do not have access to this payment');
  }

  return payment;
};

/** Payments of one booking; only for the booking's rider, its driver, or an admin. */
const getPaymentsForBooking = async (
  bookingId: string,
  query: Record<string, any>,
  requester: TPaymentRequester,
) => {
  if (!mongoose.Types.ObjectId.isValid(bookingId)) {
    throw new ApiError(httpStatus.NOT_FOUND, 'Booking not found');
  }
  const booking = await Booking.findById(bookingId).select('userId driverId').lean();
  if (!booking) throw new ApiError(httpStatus.NOT_FOUND, 'Booking not found');
  if (!canSeeBookingPayments(requester, { userId: booking.userId, driverId: booking.driverId })) {
    throw new ApiError(httpStatus.FORBIDDEN, 'You do not have access to this payment');
  }
  return getAllPaymentsFromDB({ ...query, booking: bookingId });
};

const refundPayment = async (payload: { intendId: string; amount: number }) => {
  if (!payload?.intendId) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Payment intent ID is required');
  }

  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const refundData = {
      payment_intent: payload.intendId,
      ...(payload.amount && {
        amount: payload.amount * 100,
        reason: 'requested_by_customer' as const,
      }),
    };

    // Find and update payment status. Only a captured, not-yet-refunded payment
    // can be refunded: cancellation paths already refund to the wallet and mark
    // the payment refunded, and refunding the card again would pay twice.
    const payment = await Payment.findOneAndUpdate(
      { paymentIntentId: payload.intendId, status: PAYMENT_STATUS.paid, isPaid: true },
      { status: PAYMENT_STATUS.refunded, isPaid: false },
      { returnDocument: 'after', session }
    );
    if (!payment || payment?.isDeleted) {
      const existing = await Payment.exists({ paymentIntentId: payload.intendId }).session(session);
      throw existing
        ? new ApiError(httpStatus.BAD_REQUEST, 'This payment has already been refunded or was never captured')
        : new ApiError(httpStatus.NOT_FOUND, 'Payment record not found');
    }

    // Validate and update booking status
    const booking = await Booking.findById(payment.booking).session(session);
    if (!booking) {
      throw new ApiError(httpStatus.NOT_FOUND, 'Booking record not found');
    }

    if (booking.bookingStatus !== BOOKING_STATUS.cancelled) {
      throw new ApiError(
        httpStatus.BAD_REQUEST,
        'Only cancelled bookings can be refunded. Please cancel the booking first.'
      );
    }

    await Booking.findByIdAndUpdate(
      payment.booking,
      { paymentStatus: PAYMENT_STATUS.refunded },
      { returnDocument: 'after', session }
    );

    // Process refund via Stripe
    // Idempotent per payment and amount: a retry of this refund is not paid twice.
    const response = await stripe.refunds.create(refundData, {
      idempotencyKey: `refund:payment:${payment._id}:admin:amount:${(refundData as { amount?: number }).amount ?? 'full'}`,
    });

    // fatch user
    const user = await User.findById(payment.user);
    if (!user || user?.isDeleted) {
      throw new ApiError(httpStatus.NOT_FOUND, 'User not found!');
    }

    // Commit transaction
    await session.commitTransaction();
    session.endSession();

    // sent notify to user when payment is refund
    if (user?.fcmToken) await paymentNotifyToUser('REFUND', payment, user);

    return response;
  } catch (error: any) {
    await session.abortTransaction();
    session.endSession();
    console.error('Refund Error:', error);
    throw new ApiError(
      httpStatus.BAD_REQUEST,
      error.message || 'Refund processing failed'
    );
  }
};

/**
 * After a failed capture: has the rider's money actually been taken?
 *  - 'captured'      Stripe intent succeeded, or the payment is already paid.
 *  - 'not_captured'  the card hold is still uncaptured / capture never happened.
 *  - 'unknown'       could not tell (e.g. Stripe unreachable); callers must be safe.
 * Used by driver accept (issue 8) to release a claim only when no money moved.
 */
const getBookingCaptureState = async (
  bookingId: string,
): Promise<'captured' | 'not_captured' | 'unknown'> => {
  try {
    const payment = await Payment.findOne({ booking: bookingId })
      .sort({ createdAt: -1 })
      .lean();
    if (!payment) return 'not_captured';
    if (payment.status === PAYMENT_STATUS.paid || payment.isPaid) return 'captured';
    if (!payment.paymentIntentId) return 'not_captured';

    const intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
    return intent.status === 'succeeded' ? 'captured' : 'not_captured';
  } catch {
    return 'unknown';
  }
};

export const PaymentService = {
  createPaymentIntent,
  confirmPayment,
  captureAuthorizedBookingPayment,
  getBookingCaptureState,
  cancelAuthorizedBookingPayment,
  payWithWallet,
  getAllPaymentsFromDB,
  getDashboardDataFromDB,
  getAPaymentsFromDB,
  getPaymentsForBooking,
  refundPayment,
};











