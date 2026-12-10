import { formatRideLocalDate, getRideLocalTimeParts } from './rideSchedule.utils';

/**
 * Last-call Solo cutoff: an unmatched split rider is converted no later than
 * this long before pickup, even if the full `releaseHours` search has not run.
 * Must be > 0 — `checkNoDriverFound` cancels any driverless ride at pickup,
 * so a conversion at/after pickup would be cancelled in the same minute.
 */
export const SOLO_LAST_CALL_HOURS = 0.25;

const HOUR_MS = 3600000;

/** With less search time than this the rider is told the ride goes out as Solo. */
const MIN_ANNOUNCED_SEARCH_MS = 2 * 60000;

export const SPLIT_SEARCH_NO_TIME_MESSAGE =
  'No matching split ride found, and pickup is too soon to keep looking for a ride partner. Complete payment and your ride continues as a Solo ride.';

/**
 * When the search for a ride partner ends for a request made at `createdAt`:
 * the first moment `isSoloFallbackDue` (splitRidePendingMatch.job) is true.
 *   - booked well ahead: `releaseHours` before pickup;
 *   - booked later: after `releaseHours` of searching, but no later than
 *     SOLO_LAST_CALL_HOURS before pickup.
 * A result at or before `createdAt` means there is no time left to search.
 */
export const getSplitSearchEnd = (
  createdAt: Date,
  departureAt: Date,
  releaseHours: number,
): Date => {
  const windowOpens = departureAt.getTime() - releaseHours * HOUR_MS;
  const fullSearch = createdAt.getTime() + releaseHours * HOUR_MS;
  const lastCall = departureAt.getTime() - SOLO_LAST_CALL_HOURS * HOUR_MS;
  return new Date(Math.max(windowOpens, Math.min(fullSearch, lastCall)));
};

/** "3:30 PM" in the ride time zone; "3:30 PM, 12/12" (day/month) when it is not today there. */
export const formatSplitSearchEnd = (end: Date, now: Date = new Date()): string => {
  const { hour, minute } = getRideLocalTimeParts(end);
  const time = `${hour % 12 === 0 ? 12 : hour % 12}:${String(minute).padStart(2, '0')} ${
    hour < 12 ? 'AM' : 'PM'
  }`;
  const endDay = formatRideLocalDate(end);
  if (endDay === formatRideLocalDate(now)) return time;
  const [, month, day] = endDay.split('-');
  return `${time}, ${day}/${month}`;
};

/**
 * What the rider is told when no split ride matched at request time. The text
 * used to say "until 1 hour before pickup" for every booking, also for one made
 * minutes before pickup, where the search ends (and the ride turns Solo) almost
 * at once.
 */
export const buildSplitSearchMessage = (
  departureAt: Date,
  releaseHours: number,
  now: Date = new Date(),
): string => {
  const end = getSplitSearchEnd(now, departureAt, releaseHours);
  if (end.getTime() - now.getTime() < MIN_ANNOUNCED_SEARCH_MS) {
    return SPLIT_SEARCH_NO_TIME_MESSAGE;
  }
  return `No matching split ride found yet. Complete payment and we will keep looking for a ride partner until ${formatSplitSearchEnd(end, now)}. If no partner is found by then, your ride continues as a Solo ride.`;
};
