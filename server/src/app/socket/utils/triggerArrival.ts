// utils/triggerArrival.ts
import { Types } from 'mongoose';
import { PASSENGER_STATUS } from '../../modules/passenger/passenger.constant';
import { Passenger } from '../../modules/passenger/passenger.model';
import { modeType } from '../../modules/notification/notification.interface';
import { notifyUserPush } from '../../utils/notifyUser.utils';
import { buildWaitTimeNotice } from '../../utils/waitTimeNotice.utils';
import { sendRideStartOtp } from '../../utils/rideStartOtp.utils';

export async function triggerArrival(
  rideId: string,
  passengerId: string | Types.ObjectId,
  driverId: string,
  lat: number,
  lng: number,
  io: any,
  redis: any,
  options: { autoDetected?: boolean } = {},
) {
  const autoDetected = options.autoDetected ?? true;
  try {
    const passenger = await Passenger.findOneAndUpdate(
      { _id: passengerId, arrivedNotified: { $ne: true } },
      {
        $set: {
          arriveAt: new Date(),
          arrivedNotified: true,
          status: PASSENGER_STATUS.driver_arrived,
        },
      },
      { returnDocument: 'after' },
    );
    if (!passenger) {
      console.log(`triggerArrival: passenger ${passengerId} already notified or not found`);
      return;
    }

    const waitNotice = buildWaitTimeNotice();

    await redis.set(`ride:${rideId}:lastArrivalNotify`, Date.now().toString(), 'EX', 60);

    await redis.rpush(`ride:${rideId}:live`, JSON.stringify({
      driverId,
      event: 'ARRIVED_AT_PICKUP',
      passengerId: passenger._id,
      lat,
      lng,
      timestamp: Date.now(),
    }));

    io.to(`user:${passenger.userId}`).emit('ride:driver-arrived', {
      rideId,
      passengerId: passenger._id,
      driverId,
      message: 'Your driver has arrived at your pickup location',
      waitingTime: waitNotice.maxWaitMinutes,
      waitTimeNotice: waitNotice,
      autoDetected,
      // Issue 13: explicit state so the app can drop "Driver arriving in N min".
      passengerStatus: PASSENGER_STATUS.driver_arrived,
      phase: 'arrived',
      eta: 0,
    });

    await notifyUserPush({
      userId: passenger.userId.toString(),
      message: 'Driver Has Arrived!',
      description: 'Your driver has arrived at your pickup location',
      reference: String(rideId),
      modelType: modeType.Ride,
      dedupeKey: `driver-arrived:${passenger._id.toString()}`,
      data: {
        type: 'DRIVER_ARRIVED',
        rideId: String(rideId),
        passengerId: String(passenger._id),
        screen: 'ride_details',
      },
    });

    // B-09: the start OTP used to be created only when the driver tapped
    // pickup / "Resend", so the passenger waited for it at the car. Issue it on
    // arrival; later sends reuse this same code (B-10).
    // `inApp: false`: the rider already has it by push / SMS / email, but the
    // code popup opened in the same moment as the Wait Time Notice and the two
    // covered each other. The popup now comes when the driver asks for the code.
    Promise.resolve()
      .then(() =>
        sendRideStartOtp({
          rideId: String(rideId),
          passengerId: passenger._id.toString(),
          requesterId: driverId,
          requesterRole: 'provider',
          inApp: false,
        }),
      )
      .catch((err: any) =>
        console.warn(`Start OTP on arrival failed for passenger ${String(passenger._id)}:`, err?.message || err),
      );

    const remaining = await Passenger.countDocuments({
      rideId,
      status: { $in: [PASSENGER_STATUS.confirmed, PASSENGER_STATUS.in_progress] },
      arrivedNotified: false,
    });

    if (remaining === 0) {
      io.to(`ride:${rideId}`).emit('ride:all-passengers-arrived', {
        rideId,
        message: 'Driver has arrived at all pickup locations.',
      });
    }

    // Warning only — does NOT start a charge or change locked fare.
    setTimeout(async () => {
      const p = await Passenger.findById(passengerId);
      if (!p || p.pickedUpAt || p.status !== PASSENGER_STATUS.driver_arrived) {
        return;
      }

      const followUpNotice = buildWaitTimeNotice('follow_up');

      io.to(`user:${passenger.userId}`).emit('ride:wait-time-notice', {
        rideId,
        passengerId: passenger._id,
        ...followUpNotice,
      });

      io.to(`driver:${driverId}`).emit('ride:wait-time-notice', {
        rideId,
        passengerId: passenger._id,
        ...followUpNotice,
      });

      await notifyUserPush({
        userId: passenger.userId.toString(),
        message: 'Please Board Soon',
        description: followUpNotice.message,
        reference: rideId,
        modelType: modeType.Ride,
        dedupeKey: `board-soon:${passenger._id.toString()}`,
        data: {
          type: 'BOARD_SOON',
          rideId: String(rideId),
          passengerId: passenger._id.toString(),
        },
      });
    }, waitNotice.maxWaitMinutes * 60 * 1000);

    console.log(`Auto-arrival triggered: ride=${rideId}, passenger=${passengerId}`);
  } catch (error) {
    console.error('Error in triggerArrival:', error);
  }
}
