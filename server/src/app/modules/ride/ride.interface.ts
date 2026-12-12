import { Model, Types } from 'mongoose';
import { TRideStatus, TCancelledBy, TRideType } from './ride.constant';

export interface GeoLocation {
  lat: number;
  lng: number;
}

export interface NearbyDriver {
  driverId: string;
  distance: number;
  details: Record<string, string>;
}

export interface TRide {
  _id: Types.ObjectId;
  id: string;
  driverId: Types.ObjectId;
  vehicleId?: Types.ObjectId;
  rideCreatedBy: Types.ObjectId;
  notifiedDriverIds: Types.ObjectId[];
  rejectedDriverIds?: Types.ObjectId[];
  type: TRideType;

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

  totalSeats: number;
  /** Private ride: 4-seater | 6-seater chosen by the rider. */
  vehicleType?: '4-seater' | '6-seater';
  bookedSeats: number;
  malePassengers: number;
  femalePassengers: number;
  
  routeGeometry?: {
    type: 'LineString';
    coordinates: number[][];
  };

  currentSurchargePercent: number
  driverEarningCredited: boolean
  driverEarningCreditedAt?: Date
  driverEarningAmount: number
  platformCommissionAmount: number
  totalCollectedAmount: number
  driverGrossAmount?: number
  driverPlatformFeeAmount?: number
  driverVatAmount?: number
  splitFareLocked: boolean
  splitFareLockedAt?: Date
  splitFareLockReason?: 'departure_time' | 'trip_start' | 'late_cancellation'
  cancellationFeeAmount?: number
  cancellationFeeSettled?: boolean
  cancellationFeeSettledTo?: 'driver' | 'riders'

  status: TRideStatus;
  cancellationReason: string;
  cancelledAt: Date;
  arrivedAt: Date;
  completedAt?: Date;
  cancelledBy: TCancelledBy;
  reNotifiedAt?: Date;
  overdueNotifiedAt?: Date | null;
  isDeleted: boolean;
  deletedAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

export type TRideModel = Model<TRide>;

