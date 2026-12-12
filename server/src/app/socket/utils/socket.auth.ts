import jwt from 'jsonwebtoken';
import httpStatus from 'http-status';
import { Socket } from 'socket.io';
import { config } from '../../config/env.config';
import ApiError from '../../errors/ApiError';
import { User } from '../../modules/user/user.model';
import { Vehicle } from '../../modules/vehicle/vehicle.model';
import { USER_ROLE, USER_STATUS } from '../../modules/user/user.constant';
import { normalizeLanguage } from '../../i18n/i18n';
import { isTokenRevoked, SESSION_ENDED_MESSAGE } from '../../modules/auth/auth.utils';
import { logSocketAuthRejected } from './socketDiagnostics';

// NOTE: Socket.IO middleware `use` does NOT support async directly.
// But we can use a wrapper that calls next() after async operations.
export const socketAuth = async (socket: Socket, next: (err?: Error) => void) => {
  try {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.token;
    if (!token) {
      logSocketAuthRejected('NO_TOKEN');
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'you are not authorized!'));
    }
    
    // 1. Verify JWT
    let decoded: any;
    try {
      decoded = jwt.verify(token, config.jwt.accessSecret as string);
    } catch (err) {
      logSocketAuthRejected('INVALID_TOKEN');
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Invalid token!'));
    }
    

    if (!decoded || !decoded.userId) {
      logSocketAuthRejected('INVALID_PAYLOAD');
      return next(new ApiError(httpStatus.UNAUTHORIZED, 'Invalid token payload'));
    }

    // 2. Fetch user from DB (without password). For a driver token, the default
    // vehicle is read in parallel: one round trip instead of two (plan P0.2). It is
    // only used once the DB confirms the role below.
    const vehicleQuery = (userId: any) =>
      Vehicle.findOne({ userId, isDefault: true }).select('name number year seats color').lean();
    const [user, prefetchedVehicle] = await Promise.all([
      User.findById(decoded.userId)
        .select('_id email role name phone profileImage location avgRating language tokensValidAfter status isDeleted')
        .lean(),
      decoded.role === USER_ROLE.provider ? vehicleQuery(decoded.userId) : Promise.resolve(null),
    ]);

    if (!user) {
      logSocketAuthRejected('USER_NOT_FOUND', String(decoded.userId));
      return next(new ApiError(httpStatus.NOT_FOUND, 'User not found'));
    }

    if (user.isDeleted) {
      logSocketAuthRejected('DELETED', String(user._id));
      return next(new ApiError(httpStatus.FORBIDDEN, 'Your account has been deleted'));
    }

    if (user.status === USER_STATUS.blocked) {
      logSocketAuthRejected('BLOCKED', String(user._id));
      return next(
        new ApiError(httpStatus.FORBIDDEN, 'Your account has been blocked. Please contact support.')
      );
    }

    // Issue 15: a token from before the last logout cannot reconnect.
    if (isTokenRevoked(decoded, user.tokensValidAfter)) {
      logSocketAuthRejected('TOKEN_REVOKED', String(user._id));
      return next(new ApiError(httpStatus.UNAUTHORIZED, SESSION_ENDED_MESSAGE));
    }

    const handshakeLang =
      socket.handshake.auth?.language ||
      socket.handshake.headers?.['language'] ||
      socket.handshake.headers?.['x-language'] ||
      socket.handshake.headers?.['accept-language'];
    const resolvedLanguage = handshakeLang
      ? normalizeLanguage(handshakeLang as string)
      : normalizeLanguage(user.language);

    if (handshakeLang && user.language !== resolvedLanguage) {
      User.findByIdAndUpdate(user._id, { language: resolvedLanguage }).catch(
        () => {},
      );
    }

    // 3. If driver, fetch default vehicle
    let vehicleInfo = null;
    if (user.role === USER_ROLE.provider) {
      const vehicle =
        decoded.role === USER_ROLE.provider ? prefetchedVehicle : await vehicleQuery(user._id);
      if (vehicle) {
        vehicleInfo = {
          model: vehicle.name,
          number: vehicle.number,
          year: vehicle.year,
          seats: vehicle.seats
        };
      }
    }

    // 4. Format lastLocation from GeoJSON
    let lastLocation = null;
    if (user.location?.coordinates && user.location.coordinates.length === 2) {
      lastLocation = {
        lng: user.location.coordinates[0],
        lat: user.location.coordinates[1],
        updatedAt: Date.now(),
      };
    }

    // 5. Attach complete user data to socket.auth
    (socket as any).auth = {
      _id: user._id.toString(),
      email: user.email,
      role: user.role,
      name: user.name,
      phone: user.phone,
      photo: user.profileImage,
      vehicle: vehicleInfo,
      lastLocation: lastLocation,
      avgRating: user.avgRating,
      language: resolvedLanguage,
    };

    next();
  } catch (err) {
    console.error('Socket auth error:', err);
    logSocketAuthRejected('AUTH_ERROR');
    next(new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Authentication failed'));
  }
};