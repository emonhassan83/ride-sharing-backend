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
