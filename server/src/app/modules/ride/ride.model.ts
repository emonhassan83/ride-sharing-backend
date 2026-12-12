import mongoose, { Query, Schema } from 'mongoose';
import { getDepartureDateTime } from '../../utils/rideSchedule.utils';
import { TRide, TRideModel } from './ride.interface';
import { CANCELLED_BY, RIDE_STATUS, RIDE_TYPE } from './ride.constant';
import { generateCryptoString } from '../../utils/generateCryptoString';

const rideSchema = new Schema<TRide>(
  {
    id: {
      type: String,
      unique: true,
      default: () => generateCryptoString(10),
    },
    driverId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: false,
    },
    vehicleId: {
      type: Schema.Types.ObjectId,
      ref: 'Vehicle',
      required: false,
    },
    rideCreatedBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    notifiedDriverIds: {
      type: [Schema.Types.ObjectId],
      ref: 'User',
    },
    // Drivers who rejected the ride. They stay on notifiedDriverIds and are
    // never offered the ride again. Not returned unless selected.
    rejectedDriverIds: {
      type: [Schema.Types.ObjectId],
      ref: 'User',
      default: undefined,
      select: false,
    },

    type: {
      type: String,
      enum: Object.values(RIDE_TYPE),
      required: true,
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

    // Route geometry (GeoJSON LineString)
    routeGeometry: {
      type: {
        type: String,
        enum: ['LineString'],
        default: 'LineString',
      },
      coordinates: {
        type: [[Number]], // array of [[lng, lat], [lng, lat], ...]
        required: false,
      },
    },

    totalSeats: { type: Number, required: true, min: 0 },
    vehicleType: {
      type: String,
      enum: ['4-seater', '6-seater'],
      default: null,
    },
    bookedSeats: { type: Number, default: 0 },
    malePassengers: { type: Number, default: 0, required: true },
    femalePassengers: { type: Number, default: 0, required: true },

    // ── Split fare surcharge (new) ────────────────────────────────────────────
    currentSurchargePercent: { type: Number, default: 0 }, // tracks current tier
    driverEarningCredited: { type: Boolean, default: false },
    driverEarningCreditedAt: { type: Date },
    driverEarningAmount: { type: Number, default: 0 },
    platformCommissionAmount: { type: Number, default: 0 },
    totalCollectedAmount: { type: Number, default: 0 },
    // B-06: the full payout breakdown stored at completion, so every endpoint
    // reads the same numbers instead of recomputing them.
    driverGrossAmount: { type: Number, default: 0 },
    driverPlatformFeeAmount: { type: Number, default: 0 },
    driverVatAmount: { type: Number, default: 0 },
    splitFareLocked: { type: Boolean, default: false },
    splitFareLockedAt: { type: Date },
    splitFareLockReason: {
      type: String,
      enum: ['departure_time', 'trip_start', 'late_cancellation'],
    },
    // Fees kept from riders who left a matched split ride late. Owed to the
    // driver in full; paid out with the trip earning (or returned to the
    // riders if the driver cancels).
    cancellationFeeAmount: { type: Number, default: 0 },
    cancellationFeeSettled: { type: Boolean, default: false },
    cancellationFeeSettledTo: { type: String, enum: ['driver', 'riders'] },

    status: {
      type: String,
      enum: Object.values(RIDE_STATUS),
      default: RIDE_STATUS.pending,
    },
    cancellationReason: { type: String },
    cancelledAt: { type: Date },
    arrivedAt: { type: Date },
    completedAt: { type: Date },
    cancelledBy: {
      type: String,
      enum: Object.values(CANCELLED_BY),
    },
    reNotifiedAt: { type: Date },
    overdueNotifiedAt: { type: Date, default: null },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date },
  },
  {
    timestamps: true,
    versionKey: false,
    // A document read with '+rejectedDriverIds' must not leak the list when it
    // is serialized into a REST response or a socket payload.
    toJSON: {
      transform: (_doc: unknown, ret: Record<string, unknown>) => {
        delete ret.rejectedDriverIds;
        return ret;
      },
    },
  }
);

// The pickup instant is fixed when the ride is created, so every later check
// (auto-cancel, reminders) compares against the same absolute time regardless
// of the time zone the checking process is configured with.
rideSchema.pre('validate', function () {
  const doc = this as any;
  if (!doc.departureAt && doc.departureDate && doc.departureTime) {
    try {
      doc.departureAt = getDepartureDateTime(doc.departureDate, doc.departureTime);
    } catch {
      /* invalid schedule is reported by the request validation */
    }
  }
});

// Indexes
rideSchema.index({ driverId: 1, status: 1 });
rideSchema.index({ departureDate: 1, departureTime: 1, status: 1 });
rideSchema.index({ status: 1, createdAt: 1 });
rideSchema.index({ status: 1, arrivedAt: 1 });
rideSchema.index({ type: 1, splitFareLocked: 1, departureDate: 1, departureTime: 1 });
rideSchema.index({ isDeleted: 1 });

rideSchema.pre(/^find/, function (this: Query<any, any>) {
  this.where({ isDeleted: { $ne: true } });
});

export const Ride = mongoose.model<TRide, TRideModel>('Ride', rideSchema);

