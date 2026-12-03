import { z } from 'zod';
import { ALLOWED_KEYS, GENERAL_KEYS } from './settings.constant';

export type TGeneralKey = (typeof GENERAL_KEYS)[number];

// Create or Update Single Setting
export const createOrUpdateSettingZodSchema = z.object({
  params: z.object({
    key: z.enum(ALLOWED_KEYS as unknown as [string, ...string[]], {
      message: 'Invalid setting key provided',
    }),
  }),
  body: z.object({
    value: z.any(),
    name: z.string().trim().optional(),
  }),
});

// Update Multiple General Settings
export const updateGeneralsZodSchema = z.object({
  body: z
    .object({
      // Access & validation ride
      bookingMaxDaysAhead: z.number().optional(),
      splitRideMinBookingHours: z.number().min(0).optional(),
      splitRideMinDistanceKm: z.number().optional(),
      splitRidePickupMatchRadiusKm: z.number().optional(),
      splitRideDestinationMatchRadiusKm: z.number().optional(),
      splitRideMatchingTimeWindowMinutes: z.number().optional(),
      splitRideRefundRestrictionHours: z.number().optional(),
      privateRideMinBookingHours: z.number().min(0).optional(),
      privateRideRefundRestrictionHours: z.number().optional(),
      matchingNoDriverNotifyHours: z.number().optional(),
      matchingLastNotifyHours: z.number().optional(),
      cancellationFreeWindowHours: z.number().optional(),
      cancellationPercentage50Hours: z.number().optional(),
      cancellationFeePercent: z.number().min(0).max(100).optional(),
      lateCancellationFeePercent: z.number().min(0).max(100).optional(),
      waitingReminderIntervals: z.number().optional(),
      waitingTimeMinutes: z.number().optional(),

      // ride charge keys
      dayFareInitialCharge: z.number().optional(),
      dayFarePerKMRate: z.number().optional(),
      dayFareWaitingCharge: z.number().optional(),
      nightFareInitialCharge: z.number().optional(),
      nightFarePerKMRate: z.number().optional(),
      nightFareWaitingCharge: z.number().optional(),
      holidayIncreasePercentage: z.number().optional(),
      perLuggageCharge: z.number().optional(),
      fivePassengerExtraChargePercentage: z.number().optional(),
      sixPassengerExtraChargePercentage: z.number().optional(),
      baseFare: z.number().optional(),
      splitRideMinimumFare: z.number().min(0).optional(),
      splitRideMatchedSurchargePercent: z.number().optional(),
      splitRideMatchedSurchargePercent3: z.number().optional(),
      splitRideMaxMatchedRiders: z.number().optional(),
      platformVat: z.number().optional(),
      platformCommissionPercent: z.number().optional(),
      driverPlatformFeePercent: z.number().optional(),
      driverVatPercent: z.number().optional(),
      fareRoundingBracket: z.number().optional(),
      // platform info
      supportContract: z.string().optional(),
      supportEmail: z.string().email({ message: 'Invalid email' }).optional(),

      // Trams and condition
      userTramsAndCondition: z.string().optional(),
      providerTramsAndCondition: z.string().optional(),
    })
    .refine((data) => Object.keys(data).length > 0, {
      message: 'At least one general setting value must be provided',
    }),
});

export const updatePlatformSellerZodSchema = z.object({
  body: z
    .object({
      companyName: z.string().trim().min(1).optional(),
      addressLine1: z.string().trim().min(1).optional(),
      addressLine2: z.string().trim().optional(),
      regCode: z.string().trim().min(1).optional(),
      vatNumber: z.string().trim().min(1).optional(),
      accountHolderName: z.string().trim().min(1).optional(),
      bankName: z.string().trim().min(1).optional(),
      iban: z.string().trim().min(1).optional(),
      swiftBic: z.string().trim().min(1).optional(),
    })
    .refine((data) => Object.keys(data).length > 0, {
      message: 'At least one seller field must be provided',
    }),
});

export const SettingValidation = {
  createOrUpdateSettingZodSchema,
  updateGeneralsZodSchema,
  updatePlatformSellerZodSchema,
};





