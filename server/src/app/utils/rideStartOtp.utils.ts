import { StatusCodes } from 'http-status-codes';
import moment from 'moment';
import twilio from 'twilio';
import ApiError from '../errors/ApiError';
import { getRedisClient } from '../config/redis.config';
import { config } from '../config/env.config';
import { Ride } from '../modules/ride/ride.model';
import { RIDE_STATUS, RIDE_TYPE } from '../modules/ride/ride.constant';
import { Passenger } from '../modules/passenger/passenger.model';
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { User } from '../modules/user/user.model';
import { USER_ROLE } from '../modules/user/user.constant';
import { generateOtp } from './generateOtp';
import { getEmailQueueInstance } from './queueHelper';
import { notifyUserPush } from './notifyUser.utils';
import { modeType } from '../modules/notification/notification.interface';
import { getIO } from '../socket/socket.init';

const RIDE_START_OTP_TTL_SECONDS = 10 * 60; // 10 minutes
const OTP_REUSE_MIN_REMAINING_SECONDS = 60;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const RIDE_START_VERIFIED_TTL_SECONDS = 2 * 60 * 60; // 2 hours
const MAX_OTP_VERIFY_ATTEMPTS = 5;

const getRideStartOtpAttemptsKey = (rideId: string, passengerId: string) =>
  `ride:start:otp:attempts:${rideId}:${passengerId}`;

export const getRideStartOtpKey = (rideId: string, passengerId: string) =>
  `ride:start:otp:${rideId}:${passengerId}`;

export const getRideStartOtpFallbackKey = (rideId: string) =>
  `ride:start:otp:${rideId}`;

export const getRideStartVerifiedKey = (rideId: string, passengerId: string) =>
  `ride:start:verified:${rideId}:${passengerId}`;

export const isPassengerStartOtpVerified = async (
  rideId: string,
  passengerId: string,
  passengerDoc?: any,
): Promise<boolean> => {
  if (passengerDoc?.isStartOtpVerified) return true;
  const redis = getRedisClient();
  const cached = await redis.get(getRideStartVerifiedKey(rideId, passengerId));
  if (cached === 'true') return true;
  const fresh = await Passenger.findById(passengerId)
    .select('isStartOtpVerified')
    .lean();
  return !!fresh?.isStartOtpVerified;
};

export const sendRideStartOtp = async (params: {
  rideId: string;
  passengerId?: string;
  requesterId?: string;
  requesterRole?: string;
  /** Explicit "Resend" from the app: re-deliver the code even inside the cooldown. */
  resend?: boolean;
  /**
   * false = do not open the code popup in the rider's app (the code still goes
   * out by push, SMS and email). Used on arrival: the app shows the Wait Time
   * Notice then, and the code popup only once the driver asks for the code.
   */
  inApp?: boolean;
}) => {
  const {
    rideId,
    passengerId,
    requesterId,
    requesterRole,
    resend = false,
    inApp = true,
  } = params;
  if (!rideId) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'rideId is required');
  }

  if (!passengerId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'passengerId is required to send ride start OTP.',
    );
  }

  const ride = await Ride.findById(rideId).lean();
  if (!ride) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Ride not found');
  }

  if (
    ride.status === RIDE_STATUS.cancelled ||
    ride.status === RIDE_STATUS.rejected ||
    ride.status === RIDE_STATUS.completed
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Cannot send start OTP for a ${ride.status} ride.`,
    );
  }

  if (
    requesterRole === USER_ROLE.provider &&
    requesterId &&
    ride.driverId &&
    ride.driverId.toString() !== requesterId
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'You are not the assigned driver for this ride.',
    );
  }

  const passengerFilter: Record<string, any> = {
    _id: passengerId,
    rideId: ride._id,
    status: {
      $in: [
        PASSENGER_STATUS.confirmed,
        PASSENGER_STATUS.driver_arrived,
        PASSENGER_STATUS.in_progress,
      ],
    },
  };

  const passengers = await Passenger.find(passengerFilter).lean();
  if (!passengers.length) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'No active confirmed passenger found for this ride with the provided passengerId.',
    );
  }

  const redis = getRedisClient();
  let io: any = null;
  try {
    io = getIO();
  } catch {
    /* socket may not be initialized in worker context */
  }

  const results: Array<{
    passengerId: string;
    userId: string;
    expiresInSeconds: number;
    otp?: string;
    phone?: string;
  }> = [];

  for (const passenger of passengers) {
    const pid = passenger._id.toString();
    const uid = passenger.userId.toString();
    // B-10: a code the passenger already has stays valid until it expires.
    // Re-opening the "Verify passenger" sheet (or a pickup retry) used to issue
    // a new code once less than a minute was left, so the passenger's code was
    // rejected. The existing code is now always reused; if it is about to
    // expire (or on an explicit resend) its lifetime is extended instead.
    const otpKey = getRideStartOtpKey(rideId, pid);
    const [existingOtp, existingTtl] = await Promise.all([
      redis.get(otpKey),
      redis.ttl(otpKey),
    ]);
    const reuse = !!existingOtp && Number(existingTtl) > 0;
    // Guaranteed 6-digit OTP
    const otp = reuse ? String(existingOtp) : String(generateOtp()).padStart(6, '0');
    let expiresInSeconds = reuse ? Number(existingTtl) : RIDE_START_OTP_TTL_SECONDS;

    if (!reuse) {
      await Promise.all([
        redis.setex(otpKey, RIDE_START_OTP_TTL_SECONDS, otp),
        redis.del(getRideStartOtpAttemptsKey(rideId, pid)),
      ]);
    } else if (resend || expiresInSeconds <= OTP_REUSE_MIN_REMAINING_SECONDS) {
      await redis.expire(otpKey, RIDE_START_OTP_TTL_SECONDS);
      expiresInSeconds = RIDE_START_OTP_TTL_SECONDS;
    }

    // Same code is texted/emailed at most once per OTP_RESEND_COOLDOWN_SECONDS,
    // unless the driver explicitly asked to resend it.
    const smsKey = `ride-start-otp:sms:${pid}:${otp}`;
    let smsAllowed = true;
    if (resend) {
      await redis.set(smsKey, '1', 'EX', OTP_RESEND_COOLDOWN_SECONDS);
    } else {
      smsAllowed =
        (await redis.set(smsKey, '1', 'EX', OTP_RESEND_COOLDOWN_SECONDS, 'NX')) === 'OK';
    }

    const riderUser = await User.findById(uid)
      .select('name email phone fcmToken')
      .lean();

    // 1. Real-time socket events to passenger listener (ensuring passenger receives it)
    if (io && inApp) {
      const otpSocketPayload = {
        rideId: String(ride._id),
        passengerId: pid,
        otp,
        expiresInSeconds,
        // The driver opened the code entry ("Pick up ride"): the app shows the
        // code right away, in place of the Wait Time Notice.
        requestedByDriver: true,
        message: `Your ride start OTP is ${otp}. Share this code with your driver when boarding.`,
      };
      // Plan P2.2: one emit to both rooms. The rider's socket is usually in
      // both, and two emits delivered the code popup twice.
      io.to([`user:${uid}`, `passenger:${pid}`]).emit('ride:start-otp', otpSocketPayload);
      io.to(`user:${uid}`).emit('passenger:start-otp', otpSocketPayload);
      io.to(`user:${uid}`).emit('driver:send-start-otp', otpSocketPayload);
    }

    // B-09: the push used to wait for the Twilio SMS, and the driver's ack
    // waited for every channel. The push now goes out first and all channels
    // run in parallel in the background.
    const sendPush = () =>
      notifyUserPush({
        userId: uid,
        message: 'Ride Start OTP Code',
        description: `Your 6-digit verification code to start the ride is ${otp}. Share this OTP with your driver when boarding.`,
        reference: String(ride._id),
        modelType: modeType.Ride,
        // An explicit resend must not be swallowed by the dedupe slot.
        ...(resend
          ? {}
          : {
              dedupeKey: `ride-start-otp:${pid}:${otp}`,
              dedupeTtlSeconds: OTP_RESEND_COOLDOWN_SECONDS,
            }),
        data: {
          type: 'RIDE_START_OTP',
          rideId: String(ride._id),
          passengerId: pid,
          otp,
          screen: 'ride_details',
        },
      }).catch((err) => {
        console.warn(`Failed to send ride start OTP push to ${uid}:`, err);
      });

    const sendSms = async () => {
      if (!riderUser?.phone || !smsAllowed) return;
      if (config.exposeDevSecrets) {
        console.log(`🔑 [RIDE START OTP] Passenger Phone: ${riderUser.phone}`);
        console.log(`🔑 [RIDE START OTP] 6-digit Code: ${otp}`);
        console.log('⚠️  Real SMS skipped in development mode');
        return;
      }
      if (config.twilio?.accountSid && config.twilio?.authToken && config.twilio?.phoneNumber) {
        try {
          const twilioClient = twilio(config.twilio.accountSid, config.twilio.authToken);
          await twilioClient.messages.create({
            body: `Your ride start OTP is ${otp}. It expires in 10 minutes. Please share this 6-digit code with your driver when boarding.`,
            from: config.twilio.phoneNumber,
            to: riderUser.phone,
          });
        } catch (twilioErr: any) {
          console.error(`Twilio SMS failed for passenger ${uid}:`, twilioErr?.message || twilioErr);
        }
      }
    };

    const sendEmail = async () => {
      if (!riderUser?.email || !smsAllowed) return;
      try {
        const expiresAt = moment().add(10, 'minute');
        const emailQueue = await getEmailQueueInstance();
        await emailQueue.add(
          'send-verification-email',
          {
            email: riderUser.email,
            name: riderUser.name || 'Rider',
            otp,
            expiresAt: expiresAt.format('LT'),
          },
          {
            priority: 1,
            attempts: 3,
            backoff: {
              type: 'exponential',
              delay: 2000,
            },
          },
        );
      } catch (emailErr) {
        console.warn(`Failed to queue ride start OTP email for passenger ${uid}:`, emailErr);
      }
    };

    void Promise.allSettled([sendPush(), sendSms(), sendEmail()]);

    results.push({
      passengerId: pid,
      userId: uid,
      phone: riderUser?.phone || '',
      expiresInSeconds,
      ...(config.exposeDevSecrets ? { otp } : {}),
    });
  }

  return {
    rideId: String(ride._id),
    passengerId: results[0]?.passengerId || passengerId,
    expiresInSeconds: RIDE_START_OTP_TTL_SECONDS,
    passengers: results,
    ...(config.exposeDevSecrets && results[0]?.otp
      ? { otp: results[0].otp, mock: true }
      : {}),
  };
};

export const verifyRideStartOtp = async (params: {
  rideId: string;
  otp: string | number;
  passengerId?: string;
  requesterId?: string;
  requesterRole?: string;
}) => {
  const { rideId, otp, passengerId, requesterId, requesterRole } = params;
  const submittedOtp = String(otp ?? '').trim();

  if (!rideId || !submittedOtp) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'rideId and otp are required to authorize ride start.',
    );
  }

  if (!passengerId) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'passengerId is required to verify OTP.',
    );
  }

  const ride = await Ride.findById(rideId).lean();
  if (!ride) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Ride not found');
  }

  if (
    requesterRole === USER_ROLE.provider &&
    requesterId &&
    ride.driverId &&
    ride.driverId.toString() !== requesterId
  ) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      'You are not the assigned driver for this ride.',
    );
  }

  const passengerFilter: Record<string, any> = {
    _id: passengerId,
    rideId: ride._id,
    status: {
      $in: [
        PASSENGER_STATUS.confirmed,
        PASSENGER_STATUS.driver_arrived,
        PASSENGER_STATUS.in_progress,
      ],
    },
  };

  const passengers = await Passenger.find(passengerFilter);
  if (!passengers.length) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      'No active passenger found for OTP verification with the provided passengerId.',
    );
  }

  const redis = getRedisClient();
  let matchedPassenger: any = null;

  // B-10: brute-force guard. Five wrong codes lock this passenger's OTP until
  // it expires and a new one is issued.
  const attemptsKey = getRideStartOtpAttemptsKey(rideId, passengerId);
  const priorAttempts = Number((await redis.get(attemptsKey)) || 0);
  if (priorAttempts >= MAX_OTP_VERIFY_ATTEMPTS) {
    throw new ApiError(
      StatusCodes.TOO_MANY_REQUESTS,
      'Too many wrong OTP attempts. Please wait for the code to expire and request a new one.',
    );
  }

  for (const p of passengers) {
    const pid = p._id.toString();
    const storedForPassenger = await redis.get(getRideStartOtpKey(rideId, pid));
    if (storedForPassenger && storedForPassenger.trim() === submittedOtp) {
      matchedPassenger = p;
      break;
    }
  }

  // B-10: the ride-level fallback key held whichever split passenger's code was
  // written last, so on a split ride passenger A's code could verify passenger
  // B. It is no longer written; it is only read on private rides, for codes
  // issued before this change.
  if (!matchedPassenger && passengers.length === 1 && ride.type === RIDE_TYPE.private) {
    const fallbackStored = await redis.get(getRideStartOtpFallbackKey(rideId));
    if (fallbackStored && fallbackStored.trim() === submittedOtp) {
      matchedPassenger = passengers[0];
    }
  }

  if (!matchedPassenger) {
    await redis.incr(attemptsKey);
    await redis.expire(attemptsKey, RIDE_START_OTP_TTL_SECONDS);
    const storedOtp = await redis.get(getRideStartOtpKey(rideId, passengerId));
    const fallbackExists = await redis.get(getRideStartOtpFallbackKey(rideId));
    const hasActiveOtp = !!storedOtp || !!fallbackExists;

    if (!hasActiveOtp) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        'Ride start OTP has expired or was not requested. Please request a new OTP.',
      );
    }

    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Invalid ride start OTP. Please check the 6-digit code with the passenger.',
    );
  }

  const pid = matchedPassenger._id.toString();
  const uid = matchedPassenger.userId.toString();

  matchedPassenger.isStartOtpVerified = true;
  await matchedPassenger.save();

  await Promise.all([
    redis.setex(
      getRideStartVerifiedKey(rideId, pid),
      RIDE_START_VERIFIED_TTL_SECONDS,
      'true',
    ),
    redis.del(getRideStartOtpKey(rideId, pid)),
    redis.del(getRideStartOtpFallbackKey(rideId)),
    redis.del(getRideStartOtpAttemptsKey(rideId, pid)),
  ]);

  try {
    const io = getIO();
    const eventPayload = {
      rideId: String(ride._id),
      passengerId: pid,
      userId: uid,
      isStartOtpVerified: true,
      message: 'Passenger OTP verified. Ride is now approved to start.',
    };

    // Both sides: passenger socket rooms
    // Plan P2.2: one emit per event to the union of rooms (no duplicates).
    io.to([`user:${uid}`, `passenger:${pid}`]).emit('ride:start-otp-verified', eventPayload);
    io.to(`user:${uid}`).emit('driver:verify-start-otp', eventPayload);
    io.to(`user:${uid}`).emit('driver:start-otp-verified', eventPayload);

    // Both sides: driver socket rooms
    if (ride.driverId) {
      const did = ride.driverId.toString();
      io.to([`driver:${did}`, `user:${did}`]).emit('ride:start-otp-verified', eventPayload);
      io.to(`driver:${did}`).emit('driver:verify-start-otp', eventPayload);
      io.to(`driver:${did}`).emit('driver:start-otp-verified', eventPayload);
    }
  } catch {
    /* ignore socket error */
  }

  return {
    rideId: String(ride._id),
    passengerId: pid,
    isStartOtpVerified: true,
  };
};

