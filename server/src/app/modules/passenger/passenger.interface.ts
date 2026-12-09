import { Model, Types } from 'mongoose';
import {
  TPassengerStatus,
  TCancelledBy,
  TFareType,
  TPaymentStatus,
} from './passenger.constant';

export interface TPassenger {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  rideId?: Types.ObjectId | null;

  pickup: {
    address: string;
    coordinates: [number, number];
  };
  destination: {
    address: string;
    coordinates: [number, number];
  };

  departureTime: string;
  departureDate: string;
  /** Absolute pickup instant, fixed at booking time. */
  departureAt?: Date;
  requestedSeats: number;
  malePassengers: number;
  femalePassengers: number;

  fareType: TFareType;

  // ── Fare fields ──────────────────────────────────────────────────────────
  initialCharge: number;
  perKmCharge: number;
  totalKmCharge: number;
  luggageCharge: number;
  holidayTripCharge: number;
  vat: number;
  estimatedFare: number;
  waitingCharge: number;
  fivePassengerCharge: number;
  sixPassengerCharge: number;
  totalFare: number;

  // ── Split fare tracking (new) ─────────────────────────────────────────────
  surchargePercent: number; // 0, 20, or 40
  surchargeAmount: number;
  paidAmount: number; // actually charged
  refundAmount: number; // total refunded so far
  cancellationFeeAmount?: number; // kept when the rider cancelled late

  // ── Payment status (new) ──────────────────────────────────────────────────
  paymentStatus: TPaymentStatus
  refundedToWallet: boolean,
  isNoShow: boolean,

  estimatedDistanceKm: number;
  estimatedDurationMinutes: number;
  /** Legacy count — always 0 (luggage is FYI, not billed). */
  luggageCounts: number;
  largeSuitcase: number;
  smallSuitcase: number;
  luggageNote?: string;
  note?: string;

  status: TPassengerStatus;
  cancellationReason?: string;
  rejectionReason?: string;
  cancelledBy?: TCancelledBy;

  /** Split matching audit trail (payment / invoice / fallback). */
  originalRideIntent?: 'split' | 'private';
  matchedVia?: 'auto_existing' | 'auto_peer' | 'manual_join' | 'solo_fallback';
  matchedAt?: Date;
  fallbackReason?: string;

  arriveAt: Date;
  arrivedNotified: boolean;
  isStartOtpVerified?: boolean;
  pickedUpAt: Date;
  waitingStartedAt: Date; // in minute
  waitingChargePaid: boolean;
  droppedOffAt: Date;

  pickupDelaySeconds?: number | null;
  waitThresholdExceeded?: boolean;
  waitFeeCharged?: boolean;
  isDeleted: boolean;
  deletedAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

export type TPassengerModel = Model<TPassenger>;

