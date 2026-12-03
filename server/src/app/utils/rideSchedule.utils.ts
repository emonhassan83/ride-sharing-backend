import { StatusCodes } from 'http-status-codes';
import ApiError from '../errors/ApiError';
import {
  config,
  DEFAULT_TIME_ZONE,
  resolveTimeZone,
} from '../config/env.config';
import { Setting } from '../modules/settings/settings.model';

// Intl.DateTimeFormat construction is expensive and these helpers run per ride row
// on list endpoints; the CPU profile put getDepartureDateTime at the top of the
// application hot spots. Formatters are immutable, so cache one per locale+options.
const dateTimeFormatCache = new Map<string, Intl.DateTimeFormat>();
const cachedDateTimeFormat = (
  locale: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat => {
  const key = locale + JSON.stringify(options);
  let f = dateTimeFormatCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    dateTimeFormatCache.set(key, f);
  }
  return f;
};

export type RideScheduleType = 'private' | 'split';

export const DEFAULT_SPLIT_MIN_BOOKING_HOURS = 0.01;
export const DEFAULT_PRIVATE_MIN_BOOKING_HOURS = 0.01;
export const DEFAULT_SPLIT_MIN_DISTANCE_KM = 0;
export const DEFAULT_SPLIT_REFUND_RESTRICTION_HOURS = 24;
export const DEFAULT_PRIVATE_REFUND_RESTRICTION_HOURS = 1;
export const DEFAULT_MATCHING_LAST_NOTIFY_HOURS = 1;
/** Production market: Cyprus (`Europe/Nicosia`) or Bangladesh (`Asia/Dhaka`). Override with TIME_ZONE / RIDE_TIME_ZONE. */
export const DEFAULT_RIDE_TIME_ZONE = DEFAULT_TIME_ZONE;

export const getRideTimeZone = (): string => {
  const tz = resolveTimeZone(
    process.env.RIDE_TIME_ZONE ||
      process.env.TIME_ZONE ||
      config.timeZone ||
      DEFAULT_RIDE_TIME_ZONE,
  );
  if (process.env.TZ !== tz) {
    process.env.TZ = tz;
  }
  return tz;
};

/** YYYY-MM-DD in the ride timezone (Cyprus by default). */
export const formatRideLocalDate = (date: Date = new Date()): string => {
  const parts = Object.fromEntries(
    cachedDateTimeFormat('en-CA', {
      timeZone: getRideTimeZone(),
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(date)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;

  return `${parts.year}-${parts.month}-${parts.day}`;
};

/** HH:mm[:ss] wall-clock parts in the ride timezone. */
export const getRideLocalTimeParts = (
  date: Date,
): { hour: number; minute: number; second: number } => {
  const parts = Object.fromEntries(
    cachedDateTimeFormat('en-US', {
      timeZone: getRideTimeZone(),
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;

  return {
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second || 0),
  };
};

/**
 * Interpret departureDate (YYYY-MM-DD) + departureTime (HH:mm) as a wall clock
 * in the ride timezone and return the UTC Date.
 */
export const getDepartureDateTime = (
  departureDate: string,
  departureTime: string
): Date => {
  const [year, month, day] = departureDate.split('-').map(Number);
  const timeParts = departureTime.split(':');
  const [rawHour, minute] = timeParts.map(Number);

  // Reject impossible calendar dates (2026-02-30, month 13) instead of letting Date.UTC roll them over.
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  const isRealCalendarDate =
    calendarCheck.getUTCFullYear() === year &&
    calendarCheck.getUTCMonth() === month - 1 &&
    calendarCheck.getUTCDate() === day;

  if (
    !year ||
    !month ||
    !day ||
    !isRealCalendarDate ||
    timeParts.length < 2 ||
    timeParts[0].trim() === '' ||
    timeParts[1].trim() === '' ||
    !Number.isFinite(rawHour) ||
    !Number.isFinite(minute)
  ) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Invalid departureDate or departureTime'
    );
  }

  let y = year;
  let m = month;
  let d = day;
  let hour = rawHour;

  if (rawHour === 24 && minute === 0) {
    const next = new Date(Date.UTC(year, month - 1, day));
    next.setUTCDate(next.getUTCDate() + 1);
    y = next.getUTCFullYear();
    m = next.getUTCMonth() + 1;
    d = next.getUTCDate();
    hour = 0;
  } else if (rawHour < 0 || rawHour > 23 || minute < 0 || minute > 59) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      'Invalid departureDate or departureTime'
    );
  }

  const timeZone = getRideTimeZone();
  // Iteratively align UTC instant so that zoned wall-clock matches Y-M-D H:m.
  const targetAsUtcMs = Date.UTC(y, m - 1, d, hour, minute, 0);
  let guess = new Date(targetAsUtcMs);
  const formatter = cachedDateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });

  for (let i = 0; i < 4; i++) {
    const parts = Object.fromEntries(
      formatter
        .formatToParts(guess)
        .filter((p) => p.type !== 'literal')
        .map((p) => [p.type, p.value]),
    ) as Record<string, string>;
    const asUtcMs = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second || 0),
    );
    const diff = targetAsUtcMs - asUtcMs;
    if (diff === 0) break;
    guess = new Date(guess.getTime() + diff);
  }

  return guess;
};

/**
 * Pickup instant of a ride or passenger. Prefers the absolute `departureAt`
 * stored at booking time; documents created before that field existed fall
 * back to the wall-clock date and time.
 */
export const resolveDepartureAt = (doc: {
  departureAt?: Date | string | null;
  departureDate: string;
  departureTime: string;
}): Date => {
  if (doc.departureAt) {
    const stored = new Date(doc.departureAt);
    if (!Number.isNaN(stored.getTime())) return stored;
  }
  return getDepartureDateTime(doc.departureDate, doc.departureTime);
};

export const getHoursUntilDeparture = (departureDateTime: Date): number =>
  (departureDateTime.getTime() - Date.now()) / 3600000;

const normalizeRideType = (rideType: string): RideScheduleType =>
  rideType === 'split' ? 'split' : 'private';

const getNumericSetting = async (key: string, fallback: number): Promise<number> => {
  const setting = await Setting.findOne({ key }).lean();
  const value = Number(setting?.value ?? fallback);
  return value > 0 ? value : fallback;
};

/** Like getNumericSetting, but 0 is a real value (for example "no minimum lead time"). */
const getNonNegativeSetting = async (key: string, fallback: number): Promise<number> => {
  const setting = await Setting.findOne({ key }).lean();
  const raw = (setting as any)?.value;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export const getMinBookingLeadHours = async (
  rideType: string
): Promise<number> => {
  const normalized = normalizeRideType(rideType);
  if (normalized === 'split') {
    // The admin's value is used as stored, including 24 and 0.
    return getNonNegativeSetting(
      'splitRideMinBookingHours',
      DEFAULT_SPLIT_MIN_BOOKING_HOURS,
    );
  }

  return getNonNegativeSetting(
    'privateRideMinBookingHours',
    DEFAULT_PRIVATE_MIN_BOOKING_HOURS,
  );
};

export const getSplitMinDistanceKm = async (): Promise<number> => {
  const setting = await Setting.findOne({ key: 'splitRideMinDistanceKm' }).lean();
  let value = Number(setting?.value);
  if (!Number.isFinite(value) || value < 0) {
    value = DEFAULT_SPLIT_MIN_DISTANCE_KM;
  }
  // Migrate legacy default (20km) → no minimum route length (0km).
  if (value === 20) {
    await Setting.findOneAndUpdate(
      { key: 'splitRideMinDistanceKm' },
      { $set: { value: DEFAULT_SPLIT_MIN_DISTANCE_KM } },
      { upsert: true },
    );
    return DEFAULT_SPLIT_MIN_DISTANCE_KM;
  }
  return value;
};

export const getMatchingLastNotifyHours = async (): Promise<number> =>
  getNumericSetting('matchingLastNotifyHours', DEFAULT_MATCHING_LAST_NOTIFY_HOURS);

export const assertSplitMinimumDistance = async (
  distanceKm: number
): Promise<number> => {
  const minDistanceKm = await getSplitMinDistanceKm();
  const distance = Number(distanceKm) || 0;

  if (distance < minDistanceKm) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Split ride requires a minimum route distance of ${minDistanceKm} km.`
    );
  }

  return minDistanceKm;
};

export const getRefundRestrictionHours = async (
  rideType: string
): Promise<number> => {
  const normalized = normalizeRideType(rideType);
  return normalized === 'split'
    ? getNumericSetting('splitRideRefundRestrictionHours', DEFAULT_SPLIT_REFUND_RESTRICTION_HOURS)
    : getNumericSetting('privateRideRefundRestrictionHours', DEFAULT_PRIVATE_REFUND_RESTRICTION_HOURS);
};

// ── Cancellation fee policy (B-04 product decision) ──
// The defaults reproduce the original policy: a full refund outside the refund
// restriction window, nothing inside it. Product can change both from the admin
// generals settings without a deploy (for example 20 / 100).
export const DEFAULT_CANCELLATION_FEE_PERCENT = 0;
export const DEFAULT_LATE_CANCELLATION_FEE_PERCENT = 100;

/** Percent setting where 0 is a valid value; clamped to 0..100. */
const getPercentSetting = async (key: string, fallback: number): Promise<number> => {
  const setting = await Setting.findOne({ key }).lean();
  const raw = (setting as any)?.value;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(100, Math.max(0, value));
};

export const getCancellationFeePercents = async (): Promise<{
  /** Fee when cancelling outside the refund restriction window. */
  early: number;
  /** Fee when cancelling inside the refund restriction window. */
  late: number;
}> => {
  const [early, late] = await Promise.all([
    getPercentSetting('cancellationFeePercent', DEFAULT_CANCELLATION_FEE_PERCENT),
    getPercentSetting('lateCancellationFeePercent', DEFAULT_LATE_CANCELLATION_FEE_PERCENT),
  ]);
  return { early, late };
};

/** "3 hours", "1 hour", "6 minutes" — a 0.1 hour setting must not read "0.1 hours". */
export const formatLeadTime = (hours: number): string => {
  if (hours >= 1 && Number.isInteger(hours)) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const minutes = Math.max(1, Math.round(hours * 60));
  if (minutes % 60 === 0) return `${minutes / 60} hour${minutes === 60 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
};

export const assertMinimumBookingLeadTime = async (
  departureDate: string,
  departureTime: string,
  rideType: string
): Promise<{ departureDateTime: Date; hoursUntilDeparture: number; minLeadHours: number }> => {
  const departureDateTime = getDepartureDateTime(departureDate, departureTime);
  const hoursUntilDeparture = getHoursUntilDeparture(departureDateTime);
  const minLeadHours = await getMinBookingLeadHours(rideType);

  if (hoursUntilDeparture <= 0) {
    throw new ApiError(StatusCodes.BAD_REQUEST, 'Pickup time must be in the future.');
  }

  if (hoursUntilDeparture < minLeadHours) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `${normalizeRideType(rideType) === 'split' ? 'Split' : 'Private'} ride must be scheduled at least ${formatLeadTime(minLeadHours)} before pickup time.`
    );
  }

  return { departureDateTime, hoursUntilDeparture, minLeadHours };
};
// ── Trip start window (B-21) ──
// The app only let drivers start a trip 30 minutes before pickup; the server
// did not check at all. Configurable via the `tripStartEarlyWindowMinutes` setting.
export const DEFAULT_TRIP_START_EARLY_WINDOW_MINUTES = 30;

export const getTripStartEarlyWindowMinutes = async (): Promise<number> =>
  getNumericSetting('tripStartEarlyWindowMinutes', DEFAULT_TRIP_START_EARLY_WINDOW_MINUTES);

/** Returns null if the trip may start now, otherwise the earliest allowed start. */
export const getEarliestTripStart = async (
  departureDate: string,
  departureTime: string,
  now: Date = new Date(),
): Promise<Date | null> => {
  if (!departureDate || !departureTime) return null;
  let departAt: Date;
  try {
    departAt = getDepartureDateTime(departureDate, departureTime);
  } catch {
    // A malformed schedule must not lock the driver out of starting the trip.
    return null;
  }
  const windowMinutes = await getTripStartEarlyWindowMinutes();
  const earliest = new Date(departAt.getTime() - windowMinutes * 60 * 1000);
  return now.getTime() < earliest.getTime() ? earliest : null;
};
