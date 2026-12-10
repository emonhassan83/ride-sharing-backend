import { Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { socketAuth } from './utils/socket.auth';
import onlineUsers from './utils/onlineUsers';
import { TSocket } from './interface/index.interface';
import registerSocketEvents from './socket.event';
import { User } from '../modules/user/user.model';
import { Passenger } from '../modules/passenger/passenger.model';
import { Ride } from '../modules/ride/ride.model';
import { USER_ROLE } from '../modules/user/user.constant';
import { PASSENGER_STATUS } from '../modules/passenger/passenger.constant';
import { RIDE_STATUS } from '../modules/ride/ride.constant';
import { getRedisClient } from '../config/redis.config';
import { Vehicle } from '../modules/vehicle/vehicle.model';
import { syncDriverState } from './utils/driverSync';
import { recordAppError } from '../modules/liveLogs/liveLogs.utils';
import { logSocketConnected, logSocketDisconnected } from './utils/socketDiagnostics';

const ACTIVE_PASSENGER_STATUSES = [
  PASSENGER_STATUS.pending,
  PASSENGER_STATUS.confirmed,
  PASSENGER_STATUS.driver_arrived,
  PASSENGER_STATUS.in_progress,
  PASSENGER_STATUS.picked_up,
];
const ACTIVE_DRIVER_RIDE_STATUSES = [RIDE_STATUS.pending, RIDE_STATUS.accepted, RIDE_STATUS.started];

/**
 * The ride room this user should be in after (re)connecting, or null.
 * Rider: their active passenger record. Driver: their active ride.
 */
const findActiveRideRoom = async (userId: string, isDriver: boolean): Promise<string | null> => {
  if (isDriver) {
    const ride = await Ride.findOne({ driverId: userId, status: { $in: ACTIVE_DRIVER_RIDE_STATUSES } })
      .select('_id')
      .lean();
    return ride?._id ? `ride:${ride._id}` : null;
  }
  const passenger = await Passenger.findOne({ userId, status: { $in: ACTIVE_PASSENGER_STATUSES } })
    .select('rideId')
    .lean();
  return passenger?.rideId ? `ride:${passenger.rideId}` : null;
};

let ioInstance: Server | null = null;

const initializeSocketIO = (server: HttpServer) => {
  ioInstance = new Server(server, {
    cors: { origin: '*', credentials: true },
  });

  ioInstance.use(socketAuth);

  ioInstance.on('connection', async (socket: any) => {
    try {
      const userId   = socket.auth?._id?.toString();
      const userRole = socket.auth?.role;

      if (!userId) {
        socket.disconnect();
        return;
      }

      const tSocket = socket as TSocket;
      tSocket.data  = { user: socket.auth };

      // ── Base rooms — every user ───────────────────────────────────────────
      tSocket.join(userId);
      tSocket.join(`user:${userId}`);
      onlineUsers[userId] = tSocket;

      const isDriver = userRole === USER_ROLE.provider;
      if (isDriver) {
        tSocket.join(`driver:${userId}`);
        console.log(`✅ Driver joined room: driver:${userId}`);
      }

      // ── Register event listeners BEFORE any await (issues 58 / 63) ───────
      // Socket.io does not buffer events. Listeners registered after the DB /
      // Redis lookups below dropped whatever the app sent right after
      // connecting (typically `driver:go-online`), and a socket that died in
      // that window never ran the disconnect handler.
      registerSocketEvents(tSocket);

      const connectedAt = Date.now();
      logSocketConnected(tSocket as any, userRole, userId);
      tSocket.on('disconnect', (reason: string) => {
        logSocketDisconnected({
          socket: tSocket as any,
          role: userRole,
          userId,
          reason,
          connectedAt,
          otherSockets: ioInstance?.sockets.adapter.rooms.get(`user:${userId}`)?.size ?? 0,
        });
      });

      // ── Rejoin the active ride room as early as possible (plan P0.2) ──────
      // Started now, in parallel with the driver restore below, and joined the
      // moment it resolves: ride-room events sent while the restore and the
      // pending-request replay are still running reach this socket too.
      const rejoinRideRoom = findActiveRideRoom(userId, isDriver).then((room) => {
        if (room && tSocket.connected) {
          tSocket.join(room);
          console.log(`✅ ${isDriver ? 'Driver' : 'Rider'} rejoined room: ${room}`);
        }
      });
      // Observed below; this only stops an "unhandled rejection" before then.
      rejoinRideRoom.catch(() => {});

      // ── Restore online state on reconnect ─────────────────────────────────
      const redis = getRedisClient();
      if (isDriver) {
        const dbDriver = await User.findById(userId)
          .select('name profileImage phone avgRating isOnline location')
          .lean();

        if (dbDriver?.isOnline) {
          await redis.sadd('users:online', userId);
          await redis.del(`driver:${userId}:reconnecting`);

          const coords = dbDriver.location?.coordinates;
          if (
            coords &&
            Array.isArray(coords) &&
            coords.length === 2 &&
            (coords[0] !== 0 || coords[1] !== 0)
          ) {
            await redis.geoadd('drivers:location', coords[0], coords[1], userId);
          }

          const existingDetails = await redis.hgetall(`driver:${userId}:details`);
          if (!existingDetails || !existingDetails.driverId) {
            const vehicle = await Vehicle.findOne({
              userId,
              isDefault: true,
              isDeleted: false,
            }).lean();
            await redis.hset(`driver:${userId}:details`, {
              driverId: userId,
              name: dbDriver.name ?? '',
              photo: dbDriver.profileImage ?? '',
              phone: dbDriver.phone ?? '',
              rating: (dbDriver.avgRating ?? 5.0).toString(),
              vehicleId: vehicle?._id?.toString() ?? '',
              vehicleName: vehicle?.name ?? '',
              vehicleNumber: vehicle?.number ?? '',
              vehicleModel: vehicle?.name ?? '',
              seats: (vehicle?.seats ?? 4).toString(),
              totalSeats: (vehicle?.seats ?? 4).toString(),
              status: 'online',
              lastLat: (coords?.[1] ?? 0).toString(),
              lastLng: (coords?.[0] ?? 0).toString(),
              onlineAt: Date.now().toString(),
            });
          }
        }

        // Tell the app its real online state and replay unanswered requests.
        await syncDriverState(tSocket, userId, !!dbDriver?.isOnline);
      } else {
        await redis.sadd('users:online', userId);
      }

      // Same failure handling as before: an error here disconnects the socket.
      await rejoinRideRoom;
    } catch (err: any) {
      console.error('Connection error:', err.message);
      recordAppError('socket', 'Socket connection setup failed', err);
      socket.disconnect();
    }
  });

  return ioInstance;
};

export const getIO = (): Server => {
  if (!ioInstance) throw new Error('Socket.IO not initialized');
  return ioInstance;
};

export { onlineUsers };

export default initializeSocketIO;