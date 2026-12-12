/**
 * Every room a user's sockets join on connect that is named after the user:
 * the plain id (legacy) and `user:<id>`. Emit to both in ONE call
 * (`io.to(userRooms(id))`): socket.io sends to the union of the rooms, so a
 * socket in both still gets the event exactly once.
 */
export const userRooms = (userId: unknown): string[] => {
  const id = String(userId);
  return [id, `user:${id}`];
};

/**
 * Puts every live socket of a rider into `ride:<rideId>`, as a rider who requested
 * the ride is. A rider attached to a ride later (split match, Solo fallback) was
 * otherwise outside the ride room until a reconnect or the driver's accept.
 */
export const joinUserToRideRoom = (
  io: { in: (room: string) => { socketsJoin: (room: string) => void } },
  userId: unknown,
  rideId: unknown,
): void => {
  try {
    io.in(`user:${String(userId)}`).socketsJoin(`ride:${String(rideId)}`);
  } catch (err: any) {
    console.error(`joinUserToRideRoom failed for ride ${String(rideId)}:`, err?.message);
  }
};
