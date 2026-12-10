# Fare calculation — Private & Split (passenger pricing)

Short reference for how passenger `estimatedFare` / `totalFare` is built. Defaults below match app settings unless overridden in DB.

## Shared rates (defaults)


| Item                          | Value                                               |
| ----------------------------- | --------------------------------------------------- |
| Day window                    | 06:00–20:29                                         |
| Night window                  | 20:30–05:59                                         |
| Day start / km / wait/h       | €3.80 / €0.95 / €17                                 |
| Night start / km / wait/h     | €4.80 / €1.10 / €19                                 |
| Platform commission (PMCrfPR) | 10% (baked into price; not shown separately)        |
| Rounding                      | Round **up** to next €5                             |
| Minimum fare                  | €20                                                 |
| VAT                           | 9% **included** (display extract only)              |
| Luggage / holiday             | Ignored (`0`)                                       |
| 5–6 pax (6-seater category)   | +40% on the full regulated base                     |
| Waiting                       | Only if `waitingMinutes > 0` (estimate usually `0`) |


**Regulated base (komistra):**  
`(initialCharge + (distanceKm × perKm) [+ waiting]) × 1.40 if seats > 4`

---



## 1. Private ride (one passenger)

Always treated as a single payer. No split matched surcharge.

### Steps

1. Pick day/night rates from departure time.
2. `regulatedBase = start + km charge`.
3. `afterPmc = regulatedBase × 1.10`.
4. `totalFare = max(ceil_to_€5(afterPmc), €20)`.
5. Display VAT = `totalFare × 9 / 109`.



### Example — day, 50 km, 1 seat


| Step          | Calc               | Result  |
| ------------- | ------------------ | ------- |
| Base          | `3.80 + 50 × 0.95` | €51.30  |
| +10% PMC      | `51.30 × 1.10`     | €56.43  |
| €5 ceil       |                    | **€60** |
| VAT (display) | `60 × 9 / 109`     | ≈ €4.95 |


**Passenger pays: €60**

---



## 2. Split ride — same pickup & destination

Each rider has an **initial upfront** (same formula as private, with `activeRiderCount = 1` for that component):

`initialUpfront = max(ceil_to_€5(regulatedBase × 1.10), €20)`

Matched surcharge (PMCrfSR):


| Active riders | Surcharge                          |
| ------------- | ---------------------------------- |
| 1 (alone)     | 0%                                 |
| 2             | +30%                               |
| 3             | +50%                               |
| 4+            | Not allowed (max 3 matched riders) |


When **2+** riders share a ride, all fares are recalculated:

1. `poolInitial` = sum of each rider’s `initialUpfront`
2. `averageInitial = poolInitial ÷ riders`
3. `sharedBasis = averageInitial × (1 + surcharge%)`
4. `perRider = sharedBasis ÷ riders`
5. `totalFare = max(ceil_to_€5(perRider), €20)`

Same route → every rider ends with the **same** per-person fare after recalc.

### Example — day, 50 km, three riders join one by one

Each rider’s solo initial upfront = **€60** (same as private example above).

#### 1st passenger (alone)


| Step              | Result  |
| ----------------- | ------- |
| Unmatched (0% SR) | **€60** |




#### 2nd passenger joins (+30%)


| Step      | Calc        | Result  |
| --------- | ----------- | ------- |
| Pool      | `60 + 60`   | €120    |
| Average   | `120 ÷ 2`   | €60     |
| +30%      | `60 × 1.30` | €78     |
| Per rider | `78 ÷ 2`    | €39     |
| €5 ceil   |             | **€40** |


- 1st: €60 → **€40** (recalculated)  
- 2nd: **€40**



#### 3rd passenger joins (+50%)


| Step      | Calc           | Result  |
| --------- | -------------- | ------- |
| Pool      | `60 + 60 + 60` | €180    |
| Average   | `180 ÷ 3`      | €60     |
| +50%      | `60 × 1.50`    | €90     |
| Per rider | `90 ÷ 3`       | €30     |
| €5 ceil   |                | **€30** |


- All three: **€30** each



### Split summary (50 km day)


| Moment          | 1st | 2nd | 3rd |
| --------------- | --- | --- | --- |
| After 1st joins | €60 | —   | —   |
| After 2nd joins | €40 | €40 | —   |
| After 3rd joins | €30 | €30 | €30 |


---


---

## 3. A rider leaves a matched split ride

Client rule (Dec 2026): a cancellation fee exists **only once the driver has started the trip**. Before that the rider leaves free of charge and the riders who stay are told about the price increase.

Code: `server/src/app/utils/cancellationFee.utils.ts`, `server/src/app/socket/handlers/ride/rideCancelAfterAccept.handler.ts`, `server/src/app/utils/cancellationQuote.utils.ts` (what the cancel dialog shows).

### 3.1 Before the driver starts the trip (ride `accepted`)

- **The rider who leaves pays nothing**, whatever the payment method and however close the pickup time is. A card hold is released, a wallet payment is refunded in full (`split_cancelled_before_trip_start`).
- **The ride goes on** for the riders who stay, also when only one is left. If the ride creator leaves, the ride is handed to the next rider.
- **The riders who stay are re-priced** for the new rider count, also when the fare was already frozen at the pickup time, and each gets a push and an in-app message with the new and the old fare (`Fare Updated`).
- The ride is cancelled only when nobody is left, or when it cannot be handed to another rider.

| Riders before | Riders after | Fare of each rider who stays (day, 50 km) |
| ------------- | ------------ | ----------------------------------------- |
| 3 at €30      | 2            | €40                                       |
| 2 at €40      | 1            | €60                                       |

### 3.2 After the driver has started the trip (ride `started`)

- **Fee** = total sharing discount on the ride = sum of `(solo fare − shared fare)` over every rider on it, including the one leaving. It is limited to the leaving rider's own fare: card holds are captured at trip start, so that is the amount already collected. (If a hold was not captured, the fee is taken from the hold, still limited to the fare due.)
- **The riders who stay** keep their fare. The ride is locked (no recalculation, no new riders) and is not cancelled even if one rider remains.
- **The driver** receives the whole fee, without platform commission, together with the trip earning. If every rider cancels, the ride is cancelled and the fees collected so far are paid to the driver at that moment (`settleCancellationFeesOnRideCancel`); the driver app closes the trip screen (`rideCancelled: true` in `ride:cancelled-by-rider`).
- **Until pickup only.** A rider can cancel a started ride until the driver has picked them up (the app shows Cancel Ride on the Ongoing card of a shared ride until then). After pickup the server answers `CANNOT_CANCEL_AFTER_PICKUP`.

| Riders | Shared fare | Discount each | Total discount | Paid by the leaver | Fee |
| ------ | ----------- | ------------- | -------------- | ------------------ | --- |
| 2      | €40         | €20           | €40            | €40                | **€40** |
| 3      | €30         | €30           | €90            | €30                | **€30** (limited) |

Two riders, A leaves after the trip started: A pays €40, B still pays €40, the driver's ride is worth €80 as planned.

Rides at the €20 minimum fare have no discount, so the fee is €0 and the leaving rider gets the fare back.

### 3.3 Card hold of a split rider

A fare that goes back up must be covered without asking the rider to authorize again (the app has no re-authorization step). So every split rider's card is authorized for **the fare of riding alone** (`getSplitHoldAmount` in `splitFare.utils.ts`, used by `PaymentService.createPaymentIntent`), never less than the fare due. Only the fare due is captured at trip start (`amountToCapture`); Stripe releases the rest.

| Rider (day, 50 km)            | Fare due | Card hold |
| ----------------------------- | -------- | --------- |
| Alone on the ride             | €60      | €60       |
| Joins as 2nd rider            | €40      | €60       |
| Joins as 3rd rider            | €30      | €60       |
| Any rider at the minimum fare | €20      | €20       |

- The `split:ride-request` answer carries `holdAmount`; the app shows a line on the card payment screen when it is more than the fare.
- Wallet payments have no hold: the difference is taken by `chargeUser` (wallet, then the default card) when the fare goes up.
- Known limits: a booking authorized before this change keeps its smaller hold, and a rider matched across the day/night tariff change (time window) is held at their own requested time. If such a fare rises above the hold the payment becomes `requires_reauthorization` and the driver cannot start the trip.

### 3.4 Not covered by these rules

- A rider who is alone on a split ride, and private rides: the general policy (`calculateCancellationRefund`, refund restriction window).
- This includes **the last rider left on a started ride** after the others cancelled: no refund this close to pickup, and the amount stays with the platform, not the driver. Example: A and B pay €30 each (alone €45). A cancels after the start: €30 fee to the driver. B cancels too: B is charged €30, the platform keeps it, the driver has €30 in total. Open question for the client (Dec 2026): should B's amount go to the driver, and is it the full fare or B's discount (€15)?
- The driver removing a passenger (`driverCancelRide.handler.ts`) still cancels the ride when one rider is left. No-show removal (`job/noShowPassengers.job.ts`) cancels the ride only when no rider is left (since 10 Dec 2026).
