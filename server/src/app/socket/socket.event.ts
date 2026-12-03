// src/app/socket/socket.event.ts
import { Socket } from 'socket.io';
import { TSocket } from './interface/index.interface';

// Chat events
import { myChatListHandler } from './handlers/chat/myChatList.handler';
import { sendMessageHandler } from './handlers/chat/sendMessage.handler';
import { editMessageHandler } from './handlers/chat/editMessage.handler';
import { deleteMessageHandler } from './handlers/chat/deleteMessage.handler';
import { seenHandler } from './handlers/chat/seen.handler';
import { typingHandler } from './handlers/chat/typing.handler';
import { stopTypingHandler } from './handlers/chat/stopTyping.handler';
import {
  joinChatHandler,
  leaveChatHandler,
} from './handlers/chat/chatPresence.handler';

// Driver events
import { driverGoOnlineHandler } from './handlers/ride/driverGoOnline.handler';
import { driverGoOfflineSocketHandler } from './handlers/ride/driverGoOffline.handler';
import { driverLocationUpdateHandler } from './handlers/ride/driverLocationUpdate.handler';
import { driverAcceptRideHandler } from './handlers/ride/driverAcceptRide.handler';
import { driverRejectRideHandler } from './handlers/ride/driverRejectRide.handler';
import { releaseRematchThrottle } from '../utils/notifyDrivers.utils';
import { driverCancelRideHandler } from './handlers/ride/driverCancelRide.handler';
import { driverArrivedHandler } from './handlers/ride/driverArrivedClean.handler';
import { driverStartTripHandler } from './handlers/ride/driverStartTrip.handler';
import { pickUpRideHandler } from './handlers/ride/pickUpRideClean.handler';
import { driverDropOffPassengerHandler } from './handlers/ride/driverDropOffPassenger.handler';
import { driverCompleteTripHandler } from './handlers/ride/driverCompleteTrip.handler';

// Passenger/Ride events
import { getNearbyDriversHandler } from './handlers/ride/getNearbyDrivers.handler';
import { fareBreakdownHandler } from './handlers/ride/fareBreakdown.handler';
import { rideRequestHandler } from './handlers/ride/rideRequest.handler';
import { rideCancelBeforeAcceptHandler } from './handlers/ride/rideCancelBeforeAccept.handler';
import { rideCancelAfterAcceptHandler } from './handlers/ride/rideCancelAfterAccept.handler';
import { submitRatingHandler } from './handlers/ride/submitRating.handler';
import { ratePassengerHandler } from './handlers/ride/ratePassenger.handler';
import { findNearbySplitRideHandler } from './handlers/ride/findNearBySplitRide.handler';
import { joinSplitRideRequestHandler } from './handlers/ride/splitRideRequest.handler';

// Disconnect handler
import disconnectHandler from './handlers/disconnect.handler';
import { getRidePassengersHandler } from './handlers/ride/getRidePassengers.handler';
import {
  sendRideStartOtp,
  verifyRideStartOtp,
} from '../utils/rideStartOtp.utils';
import eventHandler from './utils/eventHandler';
import { getCancellationQuote } from '../utils/cancellationQuote.utils';

const cancelQuoteHandler = eventHandler<any>(async (socket, data, callback) => {
  const quote = await getCancellationQuote({
    rideId: data?.rideId,
    passengerId: data?.passengerId,
    userId: socket.auth?._id?.toString() as string,
  });
  callback?.({
    success: true,
    message: 'Cancellation quote retrieved successfully',
    data: quote,
  });
});

/** After a driver frees up (cancel / trip complete), let waiting rides reach them quickly. */
const rematchOnSuccess = (callback: any) => (response: any) => {
  if (response?.success !== false) void releaseRematchThrottle();
  return callback?.(response);
};

export const registerSocketEvents = (socket: Socket) => {
  const tSocket = socket as TSocket; // Cast to TSocket

  // ==================== CHAT EVENTS ====================
  tSocket.on('join_chat', (data, callback) =>
    joinChatHandler.call(tSocket, data, callback)
  );
  tSocket.on('join-chat', (data, callback) =>
    joinChatHandler.call(tSocket, data, callback)
  );
  tSocket.on('leave_chat', (data, callback) =>
    leaveChatHandler.call(tSocket, data, callback)
  );
  tSocket.on('leave-chat', (data, callback) =>
    leaveChatHandler.call(tSocket, data, callback)
  );
  tSocket.on('my-chat-list', (data, callback) =>
    myChatListHandler.call(tSocket, data, callback)
  );
  tSocket.on('send-message', (data, callback) =>
    sendMessageHandler.call(tSocket, data, callback)
  );
  tSocket.on('edit-message', (data, callback) =>
    editMessageHandler.call(tSocket, data, callback)
  );
  tSocket.on('delete-message', (data, callback) =>
    deleteMessageHandler.call(tSocket, data, callback)
  );
  tSocket.on('seen', (data, callback) =>
    seenHandler.call(tSocket, data, callback)
  );
  tSocket.on('typing', (data, callback) => typingHandler.call(tSocket, data, callback));
  tSocket.on('stop-typing', (data, callback) => stopTypingHandler.call(tSocket, data, callback));

  // ==================== RIDE EVENTS ====================

  // ---------- DRIVER EVENTS ----------
  // Driver Online/Offline
  tSocket.on('driver:go-online', (data, callback) =>
    driverGoOnlineHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:go-offline', (data, callback) =>
    driverGoOfflineSocketHandler.call(tSocket, data, callback)
  );

  // Driver Location
  tSocket.on('driver:location-update', (data, callback) =>
    driverLocationUpdateHandler.call(tSocket, data, callback)
  );

  // Driver Ride Actions
  tSocket.on('driver:accept-ride', (data, callback) =>
    driverAcceptRideHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:reject-ride', (data, callback) =>
    driverRejectRideHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:cancel-ride', (data, callback) =>
    driverCancelRideHandler.call(tSocket, data, rematchOnSuccess(callback))
  );
  tSocket.on('driver:arrived-pickup', (data, callback) =>
    driverArrivedHandler.call(tSocket, data, callback)
  );
  const handleSendStartOtp = async (data: any, callback: any) => {
    try {
      const result = await sendRideStartOtp({
        rideId: data?.rideId,
        passengerId: data?.passengerId,
        requesterId: tSocket.auth?._id?.toString(),
        requesterRole: tSocket.auth?.role,
        // B-10: only an explicit "Resend" re-delivers inside the cooldown; the
        // code itself is reused while it is still valid.
        resend: data?.resend === true || data?.resend === 'true',
      });
      callback?.({
        success: true,
        message: 'Ride start OTP sent to passenger phone, notification, and email successfully.',
        data: result,
      });
    } catch (err: any) {
      callback?.({
        success: false,
        message: err?.message || 'Failed to send ride start OTP',
      });
    }
  };

  const handleVerifyStartOtp = async (data: any, callback: any) => {
    try {
      const result = await verifyRideStartOtp({
        rideId: data?.rideId,
        passengerId: data?.passengerId,
        otp: data?.otp,
        requesterId: tSocket.auth?._id?.toString(),
        requesterRole: tSocket.auth?.role,
      });
      callback?.({
        success: true,
        message: 'Ride start OTP verified successfully. Ride is approved to start.',
        data: result,
      });
    } catch (err: any) {
      callback?.({
        success: false,
        message: err?.message || 'Failed to verify ride start OTP',
      });
    }
  };

  tSocket.on('driver:send-start-otp', handleSendStartOtp);
  tSocket.on('passenger:send-start-otp', handleSendStartOtp);
  tSocket.on('driver:verify-start-otp', handleVerifyStartOtp);
  tSocket.on('passenger:verify-start-otp', handleVerifyStartOtp);
  tSocket.on('driver:start-trip', (data, callback) =>
    driverStartTripHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:ride-passenger', (data, callback) =>
    getRidePassengersHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:pickup-ride', (data, callback) =>
    pickUpRideHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:drop-off-passenger', (data, callback) =>
    driverDropOffPassengerHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:complete-trip', (data, callback) =>
    driverCompleteTripHandler.call(tSocket, data, rematchOnSuccess(callback))
  );
  tSocket.on('driver:rate-passenger', (data, callback) =>
    ratePassengerHandler.call(tSocket, data, callback)
  );

  // ---------- PASSENGER/RIDER EVENTS ----------
  // Ride Search & Request
  tSocket.on('ride:get-nearby-drivers', (data, callback) =>
    getNearbyDriversHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:fare-breakdown', (data, callback) =>
    fareBreakdownHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:request', (data, callback) =>
    rideRequestHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:cancel-before-accept', (data, callback) =>
    rideCancelBeforeAcceptHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:cancel-after-accept', (data, callback) =>
    rideCancelAfterAcceptHandler.call(tSocket, data, callback)
  );
  // B-04: the real fee/refund before the rider confirms a cancellation.
  tSocket.on('ride:cancel-quote', (data, callback) =>
    cancelQuoteHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:submit-rating', (data, callback) =>
    submitRatingHandler.call(tSocket, data, callback)
  );

  /**
   * ==============================================
   * --------------SPLIT RIDE EVENTS --------------
   * ==============================================
   */

  tSocket.on('ride:find-nearby-split-ride', (data, callback) =>
    findNearbySplitRideHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:join-split-ride', (data, callback) =>
    joinSplitRideRequestHandler.call(tSocket, data, callback)
  );

  // ==================== DISCONNECT ====================
  tSocket.on('disconnect', () => disconnectHandler(tSocket));
};

export default registerSocketEvents;
