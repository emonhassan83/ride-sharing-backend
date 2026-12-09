import mongoose, { Query, Schema } from 'mongoose';
import { getDepartureDateTime } from '../../utils/rideSchedule.utils';
import { TPassenger, TPassengerModel } from './passenger.interface';
import {
  FARE_TYPE,
  PASSENGER_STATUS,
  CANCELLED_BY,
  PAYMENT_STATUS,
} from './passenger.constant';

const passengerSchema = new Schema<TPassenger>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
    },
    rideId: {
      type: Schema.Types.ObjectId,
      ref: 'Ride',
      default: null,
    },

    pickup: {
      address: { type: String, required: true },
      coordinates: {
        type: [Number],
        required: true,
        index: '2dsphere',
      },
    },
    destination: {
      address: { type: String, required: true },
      coordinates: {
        type: [Number],
        required: true,
      },
    },

    departureDate: { type: String, required: true },
    departureTime: { type: String, required: true },
    departureAt: { type: Date },
    requestedSeats: { type: Number, required: true, min: 1 },
    malePassengers: { type: Number, default: 0, required: true },
    femalePassengers: { type: Number, default: 0, required: true },

    fareType: {
      type: String,
      enum: Object.values(FARE_TYPE),
      required: true,
    },

    // ── Fare fields ──────────────────────────────────────────────────────────
    initialCharge: { type: Number, default: 0 },
    perKmCharge: { type: Number, default: 0 },
    totalKmCharge: { type: Number, default: 0 },
    luggageCharge: { type: Number, default: 0 },
    holidayTripCharge: { type: Number, default: 0 },
    vat: { type: Number, default: 0 },
    estimatedFare: { type: Number, default: 0 },
    waitingCharge: { type: Number, default: 0 },
    fivePassengerCharge: { type: Number, default: 0 },
    sixPassengerCharge: { type: Number, default: 0 },
    totalFare: { type: Number, default: 0 },

    // ── Split fare tracking (new) ─────────────────────────────────────────────
    surchargePercent: { type: Number, default: 0 }, // 0, 20, or 40
    surchargeAmount: { type: Number, default: 0 },
    paidAmount: { type: Number, default: 0 }, // actually charged
    refundAmount: { type: Number, default: 0 }, // total refunded so far
    cancellationFeeAmount: { type: Number, default: 0 }, // kept when the rider cancelled late

    // ── Payment status (new) ──────────────────────────────────────────────────
    paymentStatus: {
      type: String,
     enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.pending,
    },
    refundedToWallet: { type: Boolean, default: false },
    isNoShow: { type: Boolean, default: false },

    estimatedDistanceKm: { type: Number, default: 0 },
    estimatedDurationMinutes: { type: Number, default: 0 },
    /** Always 0 — luggage is driver FYI only, no charge. */
    luggageCounts: { type: Number, default: 0 },
    largeSuitcase: { type: Number, default: 0, min: 0 },
    smallSuitcase: { type: Number, default: 0, min: 0 },
    luggageNote: { type: String, default: '' },
    note: { type: String },

    status: {
      type: String,
      enum: Object.values(PASSENGER_STATUS),
      default: PASSENGER_STATUS.pending,
    },

    cancellationReason: { type: String },
    rejectionReason: { type: String },
    cancelledBy: {
      type: String,
      enum: Object.values(CANCELLED_BY),
    },

    originalRideIntent: {
      type: String,
      enum: ['split', 'private'],
    },
    matchedVia: {
      type: String,
      enum: ['auto_existing', 'auto_peer', 'manual_join', 'solo_fallback'],
    },
    matchedAt: { type: Date },
    fallbackReason: { type: String },

    // ── Trip tracking ─────────────────────────────────────────────────────────
    arriveAt:           { type: Date },
    arrivedNotified:    { type: Boolean, default: false },
    isStartOtpVerified: { type: Boolean, default: false },
    pickedUpAt:         { type: Date },
    waitingStartedAt:  { type: Date,    default: null },
    waitingChargePaid: { type: Boolean, default: false },
    droppedOffAt:      { type: Date },

    // Wait-time audit (warning-only phase; no fee is charged yet)
    pickupDelaySeconds:    { type: Number,  default: null },
    waitThresholdExceeded: { type: Boolean, default: false },
    waitFeeCharged:        { type: Boolean, default: false },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

// The pickup instant is fixed when the ride is created, so every later check
// (auto-cancel, reminders) compares against the same absolute time regardless
// of the time zone the checking process is configured with.
passengerSchema.pre('validate', function () {
  const doc = this as any;
  if (!doc.departureAt && doc.departureDate && doc.departureTime) {
    try {
      doc.departureAt = getDepartureDateTime(doc.departureDate, doc.departureTime);
    } catch {
      /* invalid schedule is reported by the request validation */
    }
  }
});

// Indexes for performance
passengerSchema.index({ userId: 1, status: 1 });
passengerSchema.index({ rideId: 1, status: 1 });
passengerSchema.index({ isDeleted: 1 });

passengerSchema.pre(/^find/, function (this: Query<any, any>) {
  this.where({ isDeleted: { $ne: true } });
});

export const Passenger = mongoose.model<TPassenger, TPassengerModel>(
  'Passenger',
  passengerSchema
);

