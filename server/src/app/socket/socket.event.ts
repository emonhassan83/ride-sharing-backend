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
import { withAckLog } from './utils/socketDiagnostics';
import { normalizeLanguage, translateText } from '../i18n/i18n';
import ApiError from '../errors/ApiError';
import { recordAppError } from '../modules/liveLogs/liveLogs.utils';
import { getCancellationQuote } from '../utils/cancellationQuote.utils';
import { buildRideState, findActiveRide } from './utils/rideState';
import { USER_ROLE } from '../modules/user/user.constant';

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

/**
 * `ride:get-state`: the same snapshot the server sends as `ride:state` after a
 * (re)connect, on demand. `data` is null when the user has no active ride.
 */
const rideGetStateHandler = eventHandler<any>(async (socket, _data, callback) => {
  const userId = socket.auth?._id?.toString() as string;
  const role = socket.auth?.role;
  const active = await findActiveRide(userId, role === USER_ROLE.provider);
  callback?.({
    success: true,
    message: active ? 'Ride state retrieved successfully' : 'No active ride',
    data: active ? await buildRideState(userId, role, active, 'request') : null,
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
    driverGoOnlineHandler.call(tSocket, data, withAckLog('driver:go-online', tSocket, callback))
  );
  tSocket.on('driver:go-offline', (data, callback) =>
    driverGoOfflineSocketHandler.call(tSocket, data, withAckLog('driver:go-offline', tSocket, callback))
  );

  // Driver Location
  tSocket.on('driver:location-update', (data, callback) =>
    driverLocationUpdateHandler.call(tSocket, data, callback)
  );

  // Driver Ride Actions
  tSocket.on('driver:accept-ride', (data, callback) =>
    driverAcceptRideHandler.call(tSocket, data, withAckLog('driver:accept-ride', tSocket, callback))
  );
  tSocket.on('driver:reject-ride', (data, callback) =>
    driverRejectRideHandler.call(tSocket, data, withAckLog('driver:reject-ride', tSocket, callback))
  );
  tSocket.on('driver:cancel-ride', (data, callback) =>
    driverCancelRideHandler.call(tSocket, data, rematchOnSuccess(withAckLog('driver:cancel-ride', tSocket, callback)))
  );
  tSocket.on('driver:arrived-pickup', (data, callback) =>
    driverArrivedHandler.call(tSocket, data, withAckLog('driver:arrived-pickup', tSocket, callback))
  );
  /**
   * Plan P2.3: these two handlers do not go through `eventHandler`, so their ack
   * messages were never translated (the strings exist in every locale file).
   * Only the ack is localized; the work runs exactly as before, so push / SMS /
   * email language for the rider is unchanged. A non-ApiError (internal) failure
   * no longer sends its raw text to the app (same rule as handleSocketError, B-22);
   * it is recorded as an app error instead.
   */
  const startOtpLanguage = () =>
    normalizeLanguage(
      (tSocket as any)?.auth?.language ||
        tSocket.handshake?.auth?.language ||
        (tSocket.handshake?.headers?.['language'] as string) ||
        (tSocket.handshake?.headers?.['accept-language'] as string),
    );
  const localizedStartOtpAck = (callback: any) => (res: { success: boolean; message: string; data?: unknown }) =>
    callback?.({ ...res, message: translateText(res.message, startOtpLanguage()) });
  const startOtpFailureMessage = (err: any, fallback: string) => {
    if (err instanceof ApiError && Number(err.code) < 500 && err.message) return err.message;
    recordAppError('socket', `${fallback} (unexpected error)`, err);
    return fallback;
  };

  const handleSendStartOtp = async (data: any, rawCallback: any) => {
    const callback = localizedStartOtpAck(rawCallback);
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
      callback({
        success: true,
        message: 'Ride start OTP sent to passenger phone, notification, and email successfully.',
        data: result,
      });
    } catch (err: any) {
      callback({
        success: false,
        message: startOtpFailureMessage(err, 'Failed to send ride start OTP'),
      });
    }
  };

  const handleVerifyStartOtp = async (data: any, rawCallback: any) => {
    const callback = localizedStartOtpAck(rawCallback);
    try {
      const result = await verifyRideStartOtp({
        rideId: data?.rideId,
        passengerId: data?.passengerId,
        otp: data?.otp,
        requesterId: tSocket.auth?._id?.toString(),
        requesterRole: tSocket.auth?.role,
      });
      callback({
        success: true,
        message: 'Ride start OTP verified successfully. Ride is approved to start.',
        data: result,
      });
    } catch (err: any) {
      callback({
        success: false,
        message: startOtpFailureMessage(err, 'Failed to verify ride start OTP'),
      });
    }
  };

  tSocket.on('driver:send-start-otp', (data: any, callback: any) =>
    handleSendStartOtp(data, withAckLog('driver:send-start-otp', tSocket, callback))
  );
  tSocket.on('passenger:send-start-otp', (data: any, callback: any) =>
    handleSendStartOtp(data, withAckLog('passenger:send-start-otp', tSocket, callback))
  );
  tSocket.on('driver:verify-start-otp', (data: any, callback: any) =>
    handleVerifyStartOtp(data, withAckLog('driver:verify-start-otp', tSocket, callback))
  );
  tSocket.on('passenger:verify-start-otp', (data: any, callback: any) =>
    handleVerifyStartOtp(data, withAckLog('passenger:verify-start-otp', tSocket, callback))
  );
  tSocket.on('driver:start-trip', (data, callback) =>
    driverStartTripHandler.call(tSocket, data, withAckLog('driver:start-trip', tSocket, callback))
  );
  tSocket.on('driver:ride-passenger', (data, callback) =>
    getRidePassengersHandler.call(tSocket, data, callback)
  );
  tSocket.on('driver:pickup-ride', (data, callback) =>
    pickUpRideHandler.call(tSocket, data, withAckLog('driver:pickup-ride', tSocket, callback))
  );
  tSocket.on('driver:drop-off-passenger', (data, callback) =>
    driverDropOffPassengerHandler.call(tSocket, data, withAckLog('driver:drop-off-passenger', tSocket, callback))
  );
  tSocket.on('driver:complete-trip', (data, callback) =>
    driverCompleteTripHandler.call(tSocket, data, rematchOnSuccess(withAckLog('driver:complete-trip', tSocket, callback)))
  );
  tSocket.on('driver:rate-passenger', (data, callback) =>
    ratePassengerHandler.call(tSocket, data, withAckLog('driver:rate-passenger', tSocket, callback))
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
    rideRequestHandler.call(tSocket, data, withAckLog('ride:request', tSocket, callback))
  );
  tSocket.on('ride:cancel-before-accept', (data, callback) =>
    rideCancelBeforeAcceptHandler.call(tSocket, data, withAckLog('ride:cancel-before-accept', tSocket, callback))
  );
  tSocket.on('ride:cancel-after-accept', (data, callback) =>
    rideCancelAfterAcceptHandler.call(tSocket, data, withAckLog('ride:cancel-after-accept', tSocket, callback))
  );
  // B-04: the real fee/refund before the rider confirms a cancellation.
  tSocket.on('ride:cancel-quote', (data, callback) =>
    cancelQuoteHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:get-state', (data, callback) =>
    rideGetStateHandler.call(tSocket, data, callback)
  );
  tSocket.on('ride:submit-rating', (data, callback) =>
    submitRatingHandler.call(tSocket, data, withAckLog('ride:submit-rating', tSocket, callback))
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
    joinSplitRideRequestHandler.call(tSocket, data, withAckLog('ride:join-split-ride', tSocket, callback))
  );

  // ==================== DISCONNECT ====================
  tSocket.on('disconnect', () => disconnectHandler(tSocket));
};

export default registerSocketEvents;
