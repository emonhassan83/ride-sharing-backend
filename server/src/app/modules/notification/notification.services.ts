import moment from 'moment';
import { Types } from 'mongoose';
import ApiError from '../../errors/ApiError';
import { modeType, TNotification } from './notification.interface';
import { Notification } from './notification.model';
import { StatusCodes } from 'http-status-codes';
import QueryBuilder from '../../builder/QueryBuilder';
import {
  decrementUnreadCount,
  setUnreadCountInRedis,
} from '../../redis/helpers/notification';
import { Passenger } from '../passenger/passenger.model';
import { Booking } from '../booking/booking.model';
import {
  resolveUserLanguage,
  sanitizeText,
  translateText,
} from '../../i18n/i18n';

const RIDE_META_MODEL_TYPES = new Set<string>([
  modeType.Ride,
  modeType.Passenger,
  modeType.Booking,
]);

// `data` is a Mongoose Map. Plain toObject() keeps it a JS Map, which
// JSON.stringify turns into `{}`, so GET /notification returned `data: {}`
// even though the row had type/screen/chatId. flattenMaps makes it an object.
const toPlain = (doc: any) =>
  doc?.toObject ? doc.toObject({ flattenMaps: true }) : { ...doc };

const resolveRideIdForNotification = async (
  modelType?: string,
  reference?: Types.ObjectId | string | null,
): Promise<string | null> => {
  if (!modelType || !reference || !RIDE_META_MODEL_TYPES.has(modelType)) {
    return null;
  }

  const refId = reference.toString();

  if (modelType === modeType.Ride) {
    return refId;
  }

  if (modelType === modeType.Passenger) {
    const passenger = await Passenger.findById(refId).select('rideId').lean();
    return passenger?.rideId ? passenger.rideId.toString() : null;
  }

  if (modelType === modeType.Booking) {
    const booking = await Booking.findById(refId).select('rideId').lean();
    return booking?.rideId ? booking.rideId.toString() : null;
  }

  return null;
};

const withRideMeta = async (notification: any) => {
  const plain = toPlain(notification);
  if (plain.message) {
    plain.message = translateText(sanitizeText(plain.message));
  }
  if (plain.description) {
    plain.description = translateText(sanitizeText(plain.description));
  }

  const rideId = await resolveRideIdForNotification(
    plain.modelType,
    plain.reference,
  );

  if (!RIDE_META_MODEL_TYPES.has(plain.modelType)) {
    return plain;
  }

  return {
    ...plain,
    meta: {
      rideId,
    },
  };
};

const createNotificationIntoDB = async (payload: TNotification) => {
  const recipientLang = await resolveUserLanguage(
    payload?.receiver ? String(payload.receiver) : undefined,
  );
  const localizedPayload = {
    ...payload,
    message: payload?.message
      ? translateText(sanitizeText(payload.message), recipientLang)
      : payload?.message,
    description: payload?.description
      ? translateText(sanitizeText(payload.description), recipientLang)
      : payload?.description,
  };

  const notification = await Notification.create(localizedPayload);
  if (!notification) {
    throw new ApiError(StatusCodes.CONFLICT, 'Notification not created!');
  }

  //@ts-ignore
  const io = global?.socketio;
  if (io && payload?.receiver) {
    const receiver = String(payload.receiver);
    const ver = 'notification::' + payload?.receiver;
    // Only the receiver's own rooms; one delivery per socket even if it is in both.
    io.to([receiver, `user:${receiver}`]).emit(ver, {
      ...localizedPayload,
      createdAt: moment().format('YYYY-MM-DD'),
    });
  }

  return notification;
};

// get my notifications
// Supports: ?sort=asc|desc | ?order=asc|desc | ?createdAt=asc|desc | ?sort=-createdAt
// Default: newest first (-createdAt)
const getAllNotificationFromDB = async (query: Record<string, unknown>) => {
  const normalizedQuery: Record<string, unknown> = { ...query };

  const sortRaw = String(normalizedQuery.sort || normalizedQuery.order || '')
    .trim()
    .toLowerCase();
  if (['asc', 'ascending', '1'].includes(sortRaw)) {
    normalizedQuery.sort = 'createdAt';
  } else if (['desc', 'descending', '-1'].includes(sortRaw)) {
    normalizedQuery.sort = '-createdAt';
  }

  const notificationQuery = new QueryBuilder(
    Notification.find(),
    normalizedQuery,
  )
    .filter()
    .sort()
    .paginate()
    .fields();

  const result = await notificationQuery.modelQuery;
  const meta = await notificationQuery.countTotal();

  const enriched = await Promise.all(
    result.map((item: any) => withRideMeta(item)),
  );

  return {
    meta,
    result: enriched,
  };
};

const getANotificationFromDB = async (id: string) => {
  const notification = await Notification.findById(id);
  if (!notification) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Notification not found!');
  }

  return withRideMeta(notification);
};

/** Mark all notifications as read for a user */
const markAsDoneFromDB = async (userId: string) => {
  const result = await Notification.updateMany(
    { receiver: userId },
    {
      $set: {
        read: true,
      },
    },
  );

  if (result.modifiedCount > 0) {
    await setUnreadCountInRedis(userId, 0);
  }

  return result;
};

/** Mark a single notification as read by id */
const markAsDoneAFromDB = async (notificationId: string, userId: string) => {
  const notification = await Notification.findOne({
    _id: notificationId,
    receiver: userId,
  });
  if (!notification) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Notification not found!');
  }

  if (notification.read) {
    return notification;
  }

  notification.read = true;
  await notification.save();

  await decrementUnreadCount(userId);

  return notification;
};

const deleteANotificationFromDB = async (id: string) => {
  const notification = await Notification.findById(id);
  if (!notification) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'Notification not found!');
  }

  const wasUnread = !notification.read; // read false

  const deleted = await Notification.findByIdAndDelete(id);

  // unread notification was deleted, so decrement the unread count in Redis
  if (wasUnread && deleted) {
    await decrementUnreadCount(notification.receiver!.toString());
  }

  return deleted;
};

const deleteAllNotificationsFromDB = async (userId: string) => {
  // calculate unread notifications before deletion to adjust the count in Redis
  const unreadBeforeDelete = await Notification.countDocuments({
    receiver: userId,
    read: false,
  });

  const result = await Notification.deleteMany(
    { receiver: userId },
  );
  if (result.deletedCount === 0) {
    throw new ApiError(StatusCodes.NOT_FOUND, 'No notifications found!');
  }

  // unread notification count adjust in Redis after deletion
  if (unreadBeforeDelete > 0) {
    await decrementUnreadCount(userId, unreadBeforeDelete);
  }

  return result;
};

export const NotificationService = {
  createNotificationIntoDB,
  getAllNotificationFromDB,
  getANotificationFromDB,
  markAsDoneFromDB,
  markAsDoneAFromDB,
  deleteANotificationFromDB,
  deleteAllNotificationsFromDB,
};
