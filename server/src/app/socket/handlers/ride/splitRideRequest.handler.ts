// handlers/ride/splitRideRequest.handler.ts
import { getRedisClient } from '../../../config/redis.config';
import { PASSENGER_STATUS } from '../../../modules/passenger/passenger.constant';
import { Passenger } from '../../../modules/passenger/passenger.model';
import { RIDE_STATUS, RIDE_TYPE } from '../../../modules/ride/ride.constant';
import { Ride } from '../../../modules/ride/ride.model';
import { Booking } from '../../../modules/booking/booking.model';
import { BOOKING_STATUS, PAYMENT_STATUS as BOOKING_PAYMENT_STATUS } from '../../../modules/booking/booking.constant';
import { calculateDistance } from '../../../utils/location.utils';
import { getFareType } from '../../../utils/time.utils';
import { roundTo2 } from '../../../utils/number.utils';
import { getRealDistanceAndETA } from '../../../utils/maps.utils';
import { calcSplitPassengerFare, computeSplitPoolKomistraBase, getSplitHoldAmount, getSplitMaxMatchedRiders } from '../../../utils/splitFare.utils';
import { toRiderPriceView } from '../../../utils/riderPriceResponse.utils';
import {
  acquireSplitJoinLock,
  findEligibleExistingSplitRide,
  getCandidateDepartureDates,
  getSplitMatchingTimeWindowMinutes,
  isRequestEligibleForSplitRide,
  releaseSplitJoinLock,
  requestToMatchCandidate,
} from '../../../utils/splitMatching.utils';
import { TSocket } from '../../interface/index.interface';
import eventHandler from '../../utils/eventHandler';
import {
  assertMinimumBookingLeadTime,
  assertSplitMinimumDistance,
  getDepartureDateTime,
  getMatchingLastNotifyHours,
} from '../../../utils/rideSchedule.utils';
import { buildSplitSearchMessage } from '../../../utils/splitSearchWindow.utils';
import { normalizeAndAssertLuggage } from '../../../utils/luggage.utils';

export const joinSplitRideRequestHandler = eventHandler<any>(
  async (socket: TSocket, data: any, callback?: any) => {
    const {
      pickup,
      destination,
      passengers,
      malePassengers,
      femalePassengers,
      departureDate,
      departureTime,
      largeSuitcase,
      smallSuitcase,
      luggageCounts,
      luggageNote,
      note,
      rideId: requestedRideId,
    } = data;
    const userId = socket.auth?._id?.toString();

    if (!userId) return callback?.({ success: false, message: 'Unauthorized' });
    if (!pickup || !destination)
      return callback?.({ success: false, message: 'Pickup and destination are required' });
    if (!departureDate || !departureTime)
      return callback?.({ success: false, message: 'departureDate and departureTime are required' });

    const requestedSeats = Number(passengers) > 0 ? Number(passengers) : 1;
    const malePassengerCount = Number(malePassengers) > 0 ? Number(malePassengers) : 0;
    const femalePassengerCount = Number(femalePassengers) > 0 ? Number(femalePassengers) : 0;

    const luggage = normalizeAndAssertLuggage({
      largeSuitcase,
      smallSuitcase,
      luggageCounts,
      luggageNote,
      requestedSeats,
    });

    const departureDateTime = getDepartureDateTime(departureDate, departureTime);
    if (departureDateTime.getTime() <= Date.now()) {
      await assertMinimumBookingLeadTime(
        departureDate,
        departureTime,
        RIDE_TYPE.split
      );
    }

    const matchRequest = requestToMatchCandidate({
      pickup: { lat: pickup.lat, lng: pickup.lng },
      destination: { lat: destination.lat, lng: destination.lng },
      departureDate,
      departureTime,
    });

    let actualDistance = 0;
    let actualDuration = 0;
    try {
      const { distanceKm, durationMinutes } = await getRealDistanceAndETA(
        { lat: pickup.lat, lng: pickup.lng },
        { lat: destination.lat, lng: destination.lng }
      );
      actualDistance = distanceKm;
      actualDuration = durationMinutes;
    } catch {
      actualDistance = calculateDistance(
        { lat: pickup.lat, lng: pickup.lng },
        { lat: destination.lat, lng: destination.lng }
      );
      actualDuration = Math.ceil((actualDistance / 30) * 60);
    }

    await assertSplitMinimumDistance(actualDistance);

    const fareType = getFareType(departureDateTime);
    const redis = getRedisClient();
    let selectedRide: any = null;
    let activeSeatsBeforeJoin = 0;
    let activeRidersBeforeJoin = 0;
    const matchedVia = requestedRideId ? 'manual_join' : 'auto_existing';

    if (requestedRideId) {
      const targetRide = await Ride.findOne({
        _id: requestedRideId,
        type: RIDE_TYPE.split,
        splitFareLocked: { $ne: true },
        status: { $in: [RIDE_STATUS.pending, RIDE_STATUS.accepted] },
      }).lean();

      if (!targetRide) {
        return callback?.({
          success: false,
          message: 'Selected split ride was not found or is no longer available.',
        });
      }

      const eligibility = await isRequestEligibleForSplitRide(matchRequest, targetRide, {
        requirePaidBooking: true,
        requestedSeats,
      });

      if (!eligibility.ok) {
        return callback?.({
          success: false,
          message:
            'Selected split ride does not meet matching rules (pickup/destination radius, time window, seats, or capacity).',
          data: { reason: eligibility.reason },
        });
      }

      const alreadyJoined = await Passenger.findOne({
        rideId: targetRide._id,
        userId,
        status: { $nin: [PASSENGER_STATUS.cancelled, PASSENGER_STATUS.rejected] },
      }).lean();
      if (alreadyJoined) {
        return callback?.({
          success: false,
          message: 'You already have an active request on this split ride.',
        });
      }

      selectedRide = targetRide;
      activeSeatsBeforeJoin = eligibility.usedSeats;
      activeRidersBeforeJoin = eligibility.activePassengers.length;
    } else {
      const nearbySplitRides = await Ride.find({
        type: RIDE_TYPE.split,
        splitFareLocked: { $ne: true },
        status: { $in: [RIDE_STATUS.pending, RIDE_STATUS.accepted] },
        departureDate: {
          $in: getCandidateDepartureDates(
            departureDate,
            departureTime,
            await getSplitMatchingTimeWindowMinutes(),
          ),
        },
        $or: [
          { totalSeats: { $in: [0, null] } },
          { totalSeats: { $exists: false } },
          { $expr: { $gte: [{ $subtract: [{ $ifNull: ['$totalSeats', 4] }, { $ifNull: ['$bookedSeats', 0] }] }, requestedSeats] } },
        ],
      })
        .sort({ driverId: -1, createdAt: 1 })
        .lean();

      const auto = await findEligibleExistingSplitRide(matchRequest, nearbySplitRides, {
        requirePaidBooking: true,
        requestedSeats,
        userId,
      });

      if (auto) {
        selectedRide = auto.ride;
        activeSeatsBeforeJoin = auto.usedSeats;
        activeRidersBeforeJoin = auto.activePassengers.length;
      }
    }

    if (!selectedRide) {
      await assertMinimumBookingLeadTime(
        departureDate,
        departureTime,
        RIDE_TYPE.split
      );
      const fareBreakdown = await calcSplitPassengerFare(
        actualDistance,
        requestedSeats,
        1,
        0,
        departureTime,
        departureDateTime,
      );

      const passenger = await Passenger.create({
        userId,
        rideId: null,
        pickup: { address: pickup.address, coordinates: [pickup.lng, pickup.lat] },
        destination: { address: destination.address, coordinates: [destination.lng, destination.lat] },
        departureDate,
        departureTime,
        requestedSeats,
        malePassengers: malePassengerCount,
        femalePassengers: femalePassengerCount,
        fareType,
        initialCharge: fareBreakdown.initialCharge,
        perKmCharge: fareBreakdown.totalKmCharge / (actualDistance || 1),
        totalKmCharge: fareBreakdown.totalKmCharge,
        luggageCharge: 0,
        holidayTripCharge: fareBreakdown.holidayTripCharge,
        vat: fareBreakdown.vatAmount,
        surchargePercent: fareBreakdown.surchargePercent,
        surchargeAmount: fareBreakdown.surchargeAmount,
        estimatedFare: fareBreakdown.estimatedFare,
        totalFare: fareBreakdown.estimatedFare,
        waitingCharge: 0,
        fivePassengerCharge: 0,
        sixPassengerCharge: fareBreakdown.sixPassengerExtraCharge || 0,
        estimatedDistanceKm: actualDistance,
        estimatedDurationMinutes: actualDuration,
        luggageCounts: luggage.luggageCounts,
        largeSuitcase: luggage.largeSuitcase,
        smallSuitcase: luggage.smallSuitcase,
        luggageNote: luggage.luggageNote,
        note: note ?? '',
        status: PASSENGER_STATUS.split_matching,
        originalRideIntent: 'split',
      });

      const booking = await Booking.create({
        passengerId: passenger._id,
        rideId: null,
        userId,
        driverId: null,
        totalFare: passenger.estimatedFare,
        amountPaid: 0,
        bookingStatus: BOOKING_STATUS.pending,
        paymentStatus: BOOKING_PAYMENT_STATUS.pending,
      });

      socket.join(`passenger:${passenger._id}`);

      const ttl = Math.max(
        3600,
        Math.floor((departureDateTime.getTime() - Date.now()) / 1000) + 7200,
      );
      await redis.hset(`split:matching:passenger:${passenger._id}`, {
        userId,
        passengerId: passenger._id.toString(),
        bookingId: booking._id.toString(),
        estimatedFare: fareBreakdown.estimatedFare.toString(),
        matchingStatus: 'awaiting_payment',
        timestamp: Date.now().toString(),
      });
      await redis.expire(`split:matching:passenger:${passenger._id}`, ttl);

      const price = toRiderPriceView({
        estimatedFare: fareBreakdown.estimatedFare,
        vatAmount: fareBreakdown.vatAmount,
        vatPercentage: fareBreakdown.platformVatPercent,
      });

      const requestedRide = {
        rideId: null,
        passengerId: passenger._id.toString(),
        bookingId: booking._id.toString(),
        matchingStatus: PASSENGER_STATUS.split_matching,
        ...price,
        // Card hold = the fare: this rider is alone on the ride for now.
        holdAmount: fareBreakdown.estimatedFare,
        availableSeats: 0,
        departureDate,
        departureTime,
        pickup: { address: pickup.address },
        destination: { address: destination.address },
      };

      return callback?.({
        success: true,
        // The real end of the search for THIS booking: a booking made shortly
        // before pickup has only minutes of search, not the full window.
        message: buildSplitSearchMessage(
          departureDateTime,
          await getMatchingLastNotifyHours(),
        ),
        data: {
          rideId: null,
          passengerId: passenger._id.toString(),
          bookingId: booking._id.toString(),
          matchingStatus: PASSENGER_STATUS.split_matching,
          requestedRide,
          requestedRides: [requestedRide],
          estimatedDistance: roundTo2(actualDistance),
          estimatedDuration: actualDuration,
          luggage: {
            largeSuitcase: luggage.largeSuitcase,
            smallSuitcase: luggage.smallSuitcase,
            luggageNote: luggage.luggageNote,
            luggageCounts: luggage.luggageCounts,
            note: note ?? '',
            ...luggage.sizeGuide,
          },
        },
      });
    }

    const activeRidersAfterJoin = activeRidersBeforeJoin + 1;
    const maxMatchedRiders = await getSplitMaxMatchedRiders();
    if (activeRidersAfterJoin > maxMatchedRiders) {
      return callback?.({
        success: false,
        message: `Split ride allows a maximum of ${maxMatchedRiders} matched riders.`,
      });
    }

    const joinRideId = selectedRide._id.toString();
    const lockAcquired = await acquireSplitJoinLock(joinRideId);
    if (!lockAcquired) {
      return callback?.({
        success: false,
        message: 'Another rider is joining this split ride. Please try again.',
      });
    }

    try {
      // Re-check under lock (race-safe).
      const lockedActive = await Passenger.countDocuments({
        rideId: selectedRide._id,
        status: {
          $nin: [
            PASSENGER_STATUS.cancelled,
            PASSENGER_STATUS.rejected,
            PASSENGER_STATUS.split_matching,
          ],
        },
      });
      if (lockedActive >= maxMatchedRiders) {
        return callback?.({
          success: false,
          message: `Split ride allows a maximum of ${maxMatchedRiders} matched riders.`,
        });
      }

      const ridersAfterJoin = lockedActive + 1;
      let poolKomistraBase: number | undefined;
      if (ridersAfterJoin >= 2) {
        const existingActivePassengers = await Passenger.find({
          rideId: selectedRide._id,
          status: {
            $nin: [
              PASSENGER_STATUS.cancelled,
              PASSENGER_STATUS.rejected,
              PASSENGER_STATUS.split_matching,
            ],
          },
        })
          .select('estimatedDistanceKm requestedSeats luggageCounts')
          .lean();

        poolKomistraBase = await computeSplitPoolKomistraBase({
          departureTime,
          departureDate: departureDateTime,
          passengers: [
            ...existingActivePassengers.map((passenger: any) => ({
              estimatedDistanceKm: passenger.estimatedDistanceKm || 0,
              requestedSeats: passenger.requestedSeats || 1,
              luggageCounts: 0,
            })),
            {
              estimatedDistanceKm: actualDistance,
              requestedSeats,
              luggageCounts: 0,
            },
          ],
        });
      }

      const fareBreakdown = await calcSplitPassengerFare(
        actualDistance,
        requestedSeats,
        ridersAfterJoin,
        0, // luggage FYI only — never billed
        departureTime,
        departureDateTime,
        poolKomistraBase !== undefined ? { poolKomistraBase } : {},
      );

      const passenger = await Passenger.create({
        userId,
        rideId: null,
        pickup: { address: pickup.address, coordinates: [pickup.lng, pickup.lat] },
        destination: { address: destination.address, coordinates: [destination.lng, destination.lat] },
        departureDate,
        departureTime,
        requestedSeats,
        malePassengers: malePassengerCount,
        femalePassengers: femalePassengerCount,
        fareType,
        initialCharge: fareBreakdown.initialCharge,
        perKmCharge: fareBreakdown.totalKmCharge / (actualDistance || 1),
        totalKmCharge: fareBreakdown.totalKmCharge,
        luggageCharge: 0,
        holidayTripCharge: fareBreakdown.holidayTripCharge,
        vat: fareBreakdown.vatAmount,
        surchargePercent: fareBreakdown.surchargePercent,
        surchargeAmount: fareBreakdown.surchargeAmount,
        estimatedFare: fareBreakdown.estimatedFare,
        totalFare: fareBreakdown.estimatedFare,
        waitingCharge: 0,
        fivePassengerCharge: 0,
        sixPassengerCharge: fareBreakdown.sixPassengerExtraCharge || 0,
        estimatedDistanceKm: actualDistance,
        estimatedDurationMinutes: actualDuration,
        luggageCounts: luggage.luggageCounts,
        largeSuitcase: luggage.largeSuitcase,
        smallSuitcase: luggage.smallSuitcase,
        luggageNote: luggage.luggageNote,
        note: note ?? '',
        status: PASSENGER_STATUS.split_matching,
        originalRideIntent: 'split',
      });

      const booking = await Booking.create({
        passengerId: passenger._id,
        rideId: null,
        userId,
        driverId: null,
        totalFare: passenger.estimatedFare,
        amountPaid: 0,
        bookingStatus: BOOKING_STATUS.pending,
        paymentStatus: BOOKING_PAYMENT_STATUS.pending,
      });

      socket.join(`passenger:${passenger._id}`);

      const ttl = Math.max(
        3600,
        Math.floor((departureDateTime.getTime() - Date.now()) / 1000) + 7200
      );
      const intendedRideId = selectedRide._id.toString();
      await redis.hset(`split:matching:passenger:${passenger._id}`, {
        userId,
        passengerId: passenger._id.toString(),
        bookingId: booking._id.toString(),
        intendedRideId,
        matchedVia,
        estimatedFare: fareBreakdown.estimatedFare.toString(),
        matchingStatus: 'awaiting_payment',
        timestamp: Date.now().toString(),
      });
      await redis.expire(`split:matching:passenger:${passenger._id}`, ttl);

      const price = toRiderPriceView({
        estimatedFare: fareBreakdown.estimatedFare,
        vatAmount: fareBreakdown.vatAmount,
        vatPercentage: fareBreakdown.platformVatPercent,
      });

      // What a card payment reserves: the fare as the only rider, so a co-rider
      // leaving before the trip starts never needs a second authorization.
      const holdAmount = await getSplitHoldAmount({
        fareDue: fareBreakdown.estimatedFare,
        distanceKm: actualDistance,
        requestedSeats,
        departureTime,
        departureAt: departureDateTime,
      });

      const requestedRide = {
        rideId: null,
        intendedRideId,
        passengerId: passenger._id.toString(),
        bookingId: booking._id.toString(),
        matchingStatus: PASSENGER_STATUS.split_matching,
        ...price,
        holdAmount,
        availableSeats: selectedRide.totalSeats
          ? selectedRide.totalSeats - activeSeatsBeforeJoin - requestedSeats
          : 0,
        departureDate: selectedRide.departureDate,
        departureTime: selectedRide.departureTime,
        pickup: { address: (selectedRide as any).pickup.address },
        destination: { address: (selectedRide as any).destination.address },
      };

      return callback?.({
        success: true,
        message: requestedRideId
          ? 'Split ride reserved. Complete payment to notify the driver.'
          : 'Matching split ride found. Complete payment to notify the driver.',
        data: {
          rideId: null,
          intendedRideId,
          passengerId: requestedRide.passengerId,
          bookingId: requestedRide.bookingId,
          matchingStatus: PASSENGER_STATUS.split_matching,
          matchedVia,
          requestedRide,
          requestedRides: [requestedRide],
          estimatedDistance: roundTo2(actualDistance),
          estimatedDuration: actualDuration,
          luggage: {
            largeSuitcase: luggage.largeSuitcase,
            smallSuitcase: luggage.smallSuitcase,
            luggageNote: luggage.luggageNote,
            luggageCounts: luggage.luggageCounts,
            note: note ?? '',
            ...luggage.sizeGuide,
          },
        },
      });
    } finally {
      await releaseSplitJoinLock(joinRideId);
    }
  }
);
