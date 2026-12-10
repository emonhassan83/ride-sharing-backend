Date/Session: 2026-12-10, late afternoon (split ride tested with three phones; drop-off distance check removed at the owner's request; rider list fix; pulled `main` and pushed)

Setup: as in the entry below, plus a second rider phone (realme, local account "QA Rider Two" +357 97150871). Proof: `~/Samim/extra projects/splitride-live-test-2026-12-10/` (`proof/T01_` to `T42_`, `clips/T1_*`, `T2_*`, `T3_*`, one recording per phone).

Completed Tasks:
- Owner, 10 Dec: "the driver can drop off anywhere". The drop-off zone check of the afternoon (issue 15: `utils/dropOffZone.utils.ts`, the check in `driverDropOffPassenger.handler.ts`, `DROP_OFF_RADIUS_METERS`, the two messages and the `dropoff_too_far` pattern) was removed before it was ever committed; `driver:drop-off-passenger` is as before. The live ETA throttle (issue 13) stays.
- `ride.service.ts` `getRiderRides`: in a shared ride the driver completes one rider while the ride goes on for the others. That rider's trip stayed under Ongoing with "Track Ride" (also after a refresh) and never reached History, because the lists filter on the ride status. A rider whose own passenger is `completed` is now left out of the started/accepted lists and listed under `completed` with `rideStatus: 'completed'` while the ride itself is still running. Checked on the phone.
- Split ride on three phones against the local server: (T1) "Start Split Ride" + "Find Split Ride" matched at once (€25 → €20 each, "You saved €5.00!", card hold €25), driver card "QA Rider +1 · 2 Seats · €40", one accepted screen per rider, trip start captured €20 of each €25 hold (Stripe), two start codes, chat driver ↔ rider two not seen by rider one, no Cancel after the first drop-off, per-rider completion, ride €40 collected / driver €21.18 / withdraw record, ratings 5 and 4 → driver card 4.5 / 2 live; (T2) driver cancelled with one rider on board and one waiting ("Flat tyre"): both refunded €20 to the wallet, two `Refund` records, no driver payout, three notification lists; (T3) rider two cancelled after the trip started: quote and fee €10 (total discount), €10 back to the wallet, rider one told "fare stays the same", drop-off accepted 9 km from the drop-off point, driver €20.59 (10.59 + the €10 fee).
- `npx tsc --noEmit` and `npm run test:types` clean; `npm test` 1299/1299 (the 13 drop-off zone tests went with the check).

Seen, not changed:
- Rider two gets no event when rider one is picked up (the registered pickup handler sends none; the unregistered `pickUpRide.handler.ts` had one).
- The waiting notice on arrival says "An additional €20 may apply" with the local day waiting charge at 17 (not checked further).

Next steps: deploy the backend (owner; run `scripts/security/malware-scan.sh` on the server checkout first). The app and website changes of 10 Dec are still uncommitted; the app's drop-off request still sends the driver position (ignored by the server now).

---

Date/Session: 2026-12-10, evening (client list "Required Updates & Issues": driver may cancel an ongoing ride, cancel notifications, ride status sync; local test with two phones; NOT committed, NOT deployed)

Setup: this server on port 8090 with `splitride_e2e_local` and the Stripe test key, Redis 6380, rider and driver phone over USB with debug builds 23 and 24 of the app (local addresses). Screenshots and recordings: `~/Samim/extra projects/splitride-live-test-2026-12-10/` (`proof/S01_` to `S31_`, `clips/S_*.mp4`). Full write-up: app repo `docs/QA_ISSUES_V4.md`, section "Client list of 10 Dec (evening)".

Completed Tasks:
- Client rule "allow drivers to cancel an ongoing ride when necessary": `driver:cancel-ride` was refused once a rider was on board (`CANNOT_CANCEL_AFTER_PICKUP`). Now the driver can cancel until the first drop-off, also with riders on board: every rider is refunded in full, the driver earns nothing. After a drop-off the answer is `code: 'CANNOT_CANCEL_AFTER_DROP_OFF'` ("You cannot cancel a ride after a passenger has been dropped off. Complete the ride instead."). `passenger.constant.ts`: `BOARDED_PASSENGER_STATUSES`, `DRIVER_CANCEL_BLOCKING_PASSENGER_STATUSES` = `dropped_off`, `completed`. `ride.service.ts` (driver ride list): `canDriverCancel` is false only after a drop-off; `pickedUpCount` unchanged.
- `driverCancelRide.handler.ts`: riders whose join request was still `pending` on the cancelled ride are cancelled and released too (`cancelPendingJoinRequests`); the driver gets their own "Ride Cancelled" entry and push (`notifyDriverOwnCancellation`, dedupe key `driver-cancelled:<rideId>`, data type `RIDE_CANCELLED_BY_DRIVER`).
- `rideCancelAfterAccept.handler.ts`: the rider who cancels gets a stored "Ride Cancelled" notification and push (dedupe key `rider-cancelled:<passengerId>`, type `RIDE_CANCELLED_BY_RIDER`); the text names the refund ("€X has been refunded to your wallet.") or the fee that was kept ("A cancellation fee of €X was charged."). The driver's notice for a private ride is the fixed text "Rider cancelled the ride."; the rider's own words travel as `reason` in the payload.
- `noShowPassengers.job.ts`: a shared ride was cancelled when one rider did not show up although another rider was still on it. It is cancelled only when no rider is left (`cancellationReason: 'all_passengers_no_show'`, `cancelledBy: 'system'`).
- `getRidePassengers.handler.ts`: a ride that is no longer active answers `code: 'RIDE_NOT_ACTIVE'` with `data.rideStatus`, so the app can leave the ride screen of a cancelled ride.
- i18n: the two new messages (drop-off refusal, the driver's own cancel notice) in the five locale files.
- Tests: `driverCancelRide.handler.test.ts` (block "driver cancels an ongoing ride": private with the rider on board, shared with one on board and one waiting, pending join request released, refusal after `dropped_off` / `completed`), `noShowPassengers.job.test.ts`, `rideCancelAfterAccept.handler.test.ts` (rider's own notification, fee text), `appTeamFollowUp.int.test.ts` (`canDriverCancel`). `npx tsc --noEmit` and `npm run test:types` clean; `npm test` 1312/1312.
- Verified on the phones against this server: driver cancelled a private ride with the rider on board (ride SR-2544882835): ride and passenger `cancelled`, booking and payment `refunded` (€25), `Refund` document, rider wallet credited, `driverEarningCredited: false`, both notification lists; rider cancelled after acceptance twice (SR-0196587713, SR-5191016683): driver's list emptied within seconds, rider's entry reads "A cancellation fee of €25.00 was charged.", driver's entry "Ride Cancelled by Rider"; two rides completed (SR-2224188104, SR-5106879003): no cancel after the drop-off, driver credited once.

Not changed / open:
- After the first drop-off of a shared ride the driver cannot cancel; settling a partly delivered ride is not implemented (client question if they want it).
- A rider still cannot cancel after pickup, and nobody can end a ride before the destination except through the driver's cancel (full refund). Client question from the afternoon stays open.
- An accepted ride the driver never starts: `overdueRide.job` only notifies after 2 hours, the ride is not cancelled or refunded (tester doc, question 1; client decision).
- The split "no match" notice still goes through `sendNotification` directly (stored only when the push succeeds).
- A driver cancel leaves the passenger document's own `paymentStatus` at `paid` (booking and payment are `refunded`); older behaviour.
- The shared-ride paths (pending join request, refusal after a drop-off) are covered by unit tests only, not on the phones.
- Local test data: ride SR-6676238061 was set to `cancelled` by hand in `splitride_e2e_local` to test the app's resync; its payment is still `paid`.

Next steps: commit and push when the owner asks; deploy (run `scripts/security/malware-scan.sh` on the server checkout first). Until the deploy the live server refuses a driver cancel after pickup and sends none of the new notifications. The website's driver ride page follows the same rule (`canDriverCancel`, no cancel after a drop-off), deploy it together.

---

Date/Session: 2026-12-10, afternoon (tester doc "Split Test 8-12-26", issues 13 and 15; local test with two phones; NOT committed, NOT deployed)

Setup: this server on port 8090 with `splitride_e2e_local` and the Stripe test key, Redis 6380, rider and driver phone over USB with debug builds 19 to 21 of the app. Screenshots and the recording: `~/Samim/extra projects/splitride-live-test-2026-12-10/` (`proof/` `Q14_`, `Q15_`, `Q16_`, `C`; `clips/`). Results per issue, the app side and the chat fix (app only): app repo `docs/QA_ISSUES_V4.md`, sections of 10 Dec.

Completed Tasks:
- Issue 15 ("I requested a 30 km ride and the driver is able to drop me off in the pickup area"): `driver:drop-off-passenger` was accepted wherever the car was. New `utils/dropOffZone.utils.ts` (`getDropOffRadiusMeters`, `resolveDriverPosition`, `checkDropOffZone`, `formatDistance`) and `driverDropOffPassenger.handler.ts` (`outsideDropOffZone`, in both branches of the handler): a drop-off is accepted only within 500 m of the passenger's `destination` (env `DROP_OFF_RADIUS_METERS`). The driver's position is `lat` / `lng` of the request (the app and the website now send them), otherwise the last one reported (`driver:<id>:current` in Redis, kept 5 minutes). Too far: `success: false`, `code: 'NOT_AT_DROP_OFF'`, message with the distance, `data.distanceMeters` / `radiusMeters`. No position at all: `code: 'DRIVER_LOCATION_UNKNOWN'`. A passenger without a stored drop-off point is not checked. Nothing else in the handler changed (the pickup check comes first, as before).
- i18n: "Your location is not available. Turn on location and try again." under `messages` and the pattern `dropoff_too_far` ("You can drop off the passenger only at the drop-off location. You are {{distance}} away.") in the five locale files; the pattern is registered in `i18n.ts`.
- Issue 13 ("driver location late updating"), server half: every `driver:location-update` waited for a Maps call per stop before the position went on to the riders. `utils/liveEta.utils.ts` `getLiveEta` and `driverLocationUpdate.handler.ts`: the ETA of a stop is looked up at most every 15 s (`LIVE_ETA_REFRESH_MS`) and reused in between (Redis `live:eta:<rideId>:<lat>,<lng>`, kept 5 minutes, one lookup at a time per key); only the first lookup for a stop is waited for. The app half (the last position is sent again every 5 s during a ride, also when the car stands still) is in the app repo.
- Tests: `tests/unit/socket/handlers/ride/driverDropOffPassenger.zone.test.ts` (new, 13 cases), `tests/unit/utils/liveEta.utils.test.ts` (added cases), `driverDropOffPassenger.otp.test.ts` (mock for the new module). `npx tsc --noEmit` clean; `npm test` 1308/1308.
- Verified on the phones against this server: at the pickup, 9.8 km from the drop-off point, the request carried the phone's position and was refused with the message, ride and passenger unchanged (`started` / `picked_up`); with the drop-off point 300 m from the phone (moved in the local database) it was accepted and the ride was completed (collected €25, driver €15.65). With the car standing for 9 minutes the driver app sent 99 position updates (average gap 5.5 s) and the rider app received all 99; the answer to an update came after about 110 ms.

Not changed / open:
- With the drop-off check a picked-up rider can leave the ride only near the drop-off point; rider and driver cannot cancel after pickup (`CANNOT_CANCEL_AFTER_PICKUP`). There is no way to end a ride early (the rider wants to get out, breakdown, closed road). To decide with the client; one way is an early drop-off the rider confirms in the app, at the full fare.
- The position sent with the request is trusted as it comes from the driver's device, like every `driver:location-update`.
- `driverArrivedClean.handler` has no distance check for "Arrived" at the pickup.
- A private ride the driver has started can be cancelled by the rider on the server until pickup (general policy, the platform keeps the fee), but the app offers Cancel on a started ride for shared rides only. Asked to the owner, nothing changed.
- Issue 13 was not seen with a moving car, and not on live.

Next steps: commit and push when the owner asks; deploy (run `scripts/security/malware-scan.sh` on the server checkout first; `DROP_OFF_RADIUS_METERS` is optional, 500 without it); deploy the website (its driver page sends the browser position with a drop-off). After the deploy check on live: a drop-off away from the drop-off point is refused, one within 500 m is accepted; the Driver Payments list point of the entry below. Testers at a desk have to pick a drop-off point within 500 m of the driver phone.

---

Date/Session: 2026-12-10 (admin server monitor: CPU/RAM analysis for the admin portal; local only, NOT committed, NOT deployed)

Completed Tasks:
- `liveLogs.monitor.ts` (new): in-process sampler started in `server.listen()` (`startSystemMonitor`). Every 5 s it records machine CPU (os.cpus deltas, plus per core), this process's CPU (`process.cpuUsage`), container CPU (cgroup v2 `cpu.stat` / `cpu.max`), RAM from `/proc/meminfo` MemAvailable (excludes page cache) with swap, RSS/heap, event loop delay p99/max (`monitorEventLoopDelay`) and utilisation (`eventLoopUtilization`), Socket.io client count (`global.socketio.engine.clientsCount`), network KB/s (`/proc/net/dev`, non-loopback), and HTTP req/s, 5xx count, p95 latency (`recordRequestMetric`, called from `requestLogger`). Keeps 60 min (720 samples) in memory; history resets on restart.
- `liveLogs.analysis.ts` (new, pure): min/avg/p95/max (+ time of peak) per metric for 5m/15m/1h, least-squares trends with r², threshold alerts on sustained values (CPU, RAM, swap, container memory, disk, event loop delay/busy, 5xx rate, p95 latency, load per core, Mongo/Redis state), heap-leak suspicion (steady growth for 30+ min, r² >= 0.8) and a RAM time-to-full projection. `downsample` keeps the worst event-loop delay per bucket.
- `GET /api/internal/logs/system` no longer sleeps 500 ms when a sample exists; it adds `processPercent`, `perCore`, `availableMB`, `swap`, `eventLoop`, `network`, `sockets`, `requests`, `sample`, `analysis`, `monitor` (old fields unchanged). New `GET /api/internal/logs/system/history?minutes=1..60&points=10..1000` (admin only).
- Tests: `tests/unit/modules/liveLogs/liveLogs.analysis.test.ts` (13). `npx tsc --noEmit` clean; `npm test` 1303/1303; `npm run test:types` clean.

Next steps: commit and deploy together with the portal changes. On Windows the event loop p99 reads 15-35 ms because of coarse timers; on the Linux VPS it is accurate.

---

Date/Session: 2026-12-10 (live test with two phones after the server pulled `main` 5754e23; one fix, pushed to `main`, NOT deployed)

Setup: live server, Stripe test mode, debug builds of the app with the live addresses, accounts QA Rider Live, QA Rider Two and QA Driver Live, rides in Dhaka. Scripts, screenshots, recordings: `~/Samim/extra projects/splitride-live-test-2026-12-10/`. Full result list: app repo `docs/QA_ISSUES_V4.md`, section "Live test of 10 Dec".

Live result: the server runs the new code. Card hold = solo fare with the reserve line; free cancel before trip start with re-pricing ("Fare Updated"); fee after trip start = total discount to the driver, the rest to the rider's wallet; every rider cancels after the start (the driver gets the first rider's fee, the ride is cancelled); a picked-up rider cannot cancel; private ride cancelled by the driver after accepting (full refund to the wallet); private ride to completion.

Completed Tasks:
- `withdraw.service` `getMyWithdrawsFromDB` (`GET /withdraw/my-withdraws`, the app's Driver Payments list): the cancellation fees of a shared ride that every rider cancelled (`status: cancelled`, `cancellationFeeSettled`, `cancellationFeeSettledTo: 'driver'`) were credited to the wallet and counted in today's earning (`user.service`) but missing from this list: live, ride SR-8110511930, home €74.40 against list €64.40. They are now listed with `earningType: 'cancellation_fee'` (completed rides: `'trip'`), dated by `cancelledAt`, summed in `totalEarnings` / `lifetimeEarnings` and left out of `completedRideCount`.
- `user.service` `getAllUsersFromDB`: the per-driver total earning uses the same rule as the driver's own profile.
- Tests: three cases in `tests/unit/modules/withdraw/withdraw.service.test.ts`. `npx tsc --noEmit` clean; `npm test` 1290/1290.

Seen live, not changed:
- Answer times: `driver:accept-ride` 6 to 13 s, `driver:start-trip` 2 s (private), 9 s (one split rider), 13 to 14 s (two split riders), `driver:complete-trip` 3 to 9 s. `driverStartTrip.handler` locks the fare and captures each rider's payment one after another (Stripe retrieve + capture + a transaction each) before the ack; capturing the riders at the same time would shorten it. The app's Start Ride wait was 10 s and is now 45 s.
- The last rider on a started shared ride: the driver got the first rider's €10 fee, the last rider's €20 stayed with the platform (general policy, open client question).
- `ride.service` monthly invoice counts completed rides only, so the fees of a ride that every rider cancelled are not in it. Client / accounting decision.

Next steps: deploy (run `scripts/security/malware-scan.sh` on the server checkout first), then open Driver Payments of QA Driver Live: SR-8110511930 must be listed with €10, today's total on 10 Dec €74.40.

---

Date/Session: 2026-12-09, night (local end-to-end test with two phones and Stripe test mode; the fixes it produced; NOT deployed)

Setup: this server on port 8090 with `splitride_e2e_local` and the Stripe test key, worker, Redis 6380, rider and driver phone over USB, scripted socket clients for the other riders. Scripts, logs, screenshots: `~/Samim/extra projects/splitride-local-test-2026-12-09/`. Results per issue: app repo `docs/QA_ISSUES_V4.md`, section "Local test of 9 Dec (night)".

Completed Tasks:
- Payout records: `withdraw.model` had `payment: { default: null }` and two writers set `payment: null` (`driverCompleteTrip.handler` split payout, `settleCancellationFeesOnRideCancel`). The unique sparse index `payment_1` skips a record only when the field is absent, so the second record without a payment failed with "Field 'payment' must be unique". Seen on the second completed shared ride: the ride was already completed and the wallet credited, the payout record, the Redis cleanup and `ride:trip-completed` to the driver were skipped. Old bug (not from this branch); a withdrawal request (`Withdraw.create` without a payment) hits it too. The field is now left out. No index change. Whether the live database has the index was not looked at.
- `rideCancelAfterAccept.handler`: a rider with status `picked_up` cannot cancel (`CANNOT_CANCEL_AFTER_PICKUP`, "You cannot cancel a ride after you have been picked up." in five locales). The app now offers Cancel on a started shared ride until pickup, which is what makes the fee rule reachable.
- `rideCancelAfterAccept.handler`: when the rider's cancellation cancels the whole ride (private ride, or the last rider of a shared ride) the driver's `ride:cancelled-by-rider` carries `rideCancelled: true` (shared: also `passengerId`). The driver app closes the trip screen on it.
- `user.service` (driver home figures): today's and total earning also count a cancelled shared ride whose cancellation fees were settled to the driver (`cancellationFeeSettled`, `cancellationFeeSettledTo: 'driver'`, by `cancelledAt`).
- Verified against Stripe test mode and MongoDB: hold = solo fare with capture of the fare at trip start; free cancel before start with re-pricing and the raised capture; fee after start (total discount, limited to the fare paid, rest to the wallet, to the driver at completion or when the ride is cancelled); one `ride:driver-accepted` per rider; arrival sends no in-app start code; admin payments `status=all|paid|refunded` (20 / 17 / 3 rows).
- `npx tsc --noEmit` clean; `npm test` 1287/1287.

Not changed / open:
- The last rider on a started shared ride (the others already left): the general policy applies, as for a rider alone on a ride. No refund this close to pickup and the amount stays with the platform; the driver gets the earlier riders' fees only. Test numbers: A and B at €30 (alone €45); A cancels after start, €30 fee to the driver; B cancels, B is charged €30, platform keeps it. Question for the client: does B's amount go to the driver, and is it €30 or B's discount (€15)?
- Driver cancels a started shared ride that holds a fee (`settleCancellationFeesOnRideCancel(..., 'riders')`): unit tests only, not run against the database.
- A stale `driver:<id>:activeRide` key after a rider-side full cancel is harmless: `driverLocationUpdate.handler` ignores a ride that is not `started`.

Remote state, 2026-12-10: the repository history was rewritten upstream on 2026-12-10 03:00 UTC to remove the injected loader (`server/init`, `worker/init`, `node init` in the npm scripts, hidden code in `server/tests/load/scripts/rest.js`). Every commit has a new hash, the branches `fix/qa-v4`, `development`, `emon/dev` and `dev/abdullah` were deleted, `main` is the only branch. A malware scan came with it (`scripts/security/malware-scan.sh`, pre-commit hook set by the `prepare` script, GitHub workflow "Malware scan"). The work of this entry and of the entry below was moved onto the new `main` with the same content. Also removed: the loader's `createRequire` lines and the CRLF line endings that were left in `server/tests/load/scripts/rest.js`. A checkout from before the rewrite (the live server, a developer machine) cannot `git pull`: back up the `.env` files, run `git fetch origin && git reset --hard origin/main`, then check that the hash matches and that no `init` file exists before any install or build. Infected pushes so far: 2026-12-03 11:47 UTC and 2026-12-08 23:19 UTC (`gh api repos/<owner>/<repo>/activity` lists them).

Next steps: deploy this backend first, then the website (its `payment.service.ts` did not send `status`, fixed), then the app build (number 13 or higher).

---

Date/Session: 2026-12-09, evening (split ride cancellation rule after the client's answers, NOT deployed)

Client answers (SR-205): the fee applies "when the ride has started"; "if the user cancelled before the ride starts then other users of the ride should get a notification about the price increase"; fee limited to the held amount: "Yes"; "If all rider cancels then the ride is cancelled already". Full rule with examples: `docs/FARE_CALCULATION_PRIVATE_SPLIT.md` section 3.

Completed Tasks:
- Fee timing: `getSplitLateCancellation` no longer looks at the refund restriction window. The fee applies when `ride.status === started` and another rider is on the ride. New `isFreeSplitCancellation` (ride `accepted`, another rider on it): nothing is charged, wallet payments are refunded in full (`split_cancelled_before_trip_start`), card holds are released.
- `rideCancelAfterAccept.handler`: before the trip starts a shared split ride is no longer cancelled because one rider is left. The creator leaving hands the ride over (`transferRideOwnership`); the riders who stay are re-priced (`recalculateSplitFares(..., { ignoreLock: true })`, so also after the pickup-time fare lock) and get `ride:co-passenger-cancelled` (`fareChanged`, `oldFare`, `newFare`) plus a push ("Fare Updated", "Another passenger has cancelled. Your fare is now €60.00 (was €40.00)."). The ride is cancelled only when nobody is left or the hand-over fails.
- `cancellationQuote.utils`: same two rules, so the cancel dialog shows no fee before the trip starts.
- Card hold: a split rider is now authorized for the fare of riding alone (`getSplitHoldAmount`, used in `PaymentService.createPaymentIntent`); `payment.amount` / `amountToCapture` stay the fare due, `authorizedAmount` is the hold. Reason: the app and backend have no re-authorization flow, so a fare above the hold ended in `requires_reauthorization` and the driver could not start the trip. `createPaymentIntent` returns `fareAmount` and `holdAmount`; the `split:ride-request` answer carries `holdAmount` (`requestedRide.holdAmount`).
- Fee from an uncaptured hold is limited to the fare due (`min(hold, amountToCapture)`), the same result as a hold captured at trip start.
- i18n: pattern `co_passenger_cancelled_fare_now` and message "Fare Updated" in all five locales.
- Tests: `npx tsc --noEmit` clean, `npm test` 1286/1286 (handler: free before start, hand-over, re-pricing texts, fee only after start, fee limit with a larger hold; `getSplitHoldAmount`; translations).

Not changed / open:
- Minimum-fare rides (question 3 to the client, not understood, asked again): no discount, so the fee after trip start is €0 and the leaving rider gets the fare back.
- `job/noShowPassengers.job.ts` and `driverCancelRide.handler.ts` still cancel the ride when one rider is left (the no-show job does not cancel or tell the remaining rider).
- Bookings authorized before the deploy keep the smaller hold; a fare above it still becomes `requires_reauthorization`. Same for a rider matched across the day/night tariff change inside the matching time window.
- A wallet-paid rider whose fare goes up is charged the difference by `chargeUser` (wallet, default card, else `pending_recovery`), as before.
- Not run against real Stripe or on phones: the larger hold with partial capture at trip start, the fare-increase notification, the fee after trip start.

---

## 2026-12-02 — Device check follow-ups

- `releaseRematchThrottle()` (`utils/notifyDrivers.utils.ts`), called from `socket.event.ts` after a successful `driver:cancel-ride` / `driver:complete-trip`: waiting rides are re-offered on the next job run instead of after the re-notify interval. Verified on two phones.
- Seeder: admin `expireAt` is now `null` (was `undefined`, which fell back to the 30-minute default and the TTL index deleted the admin).
- Known rule, unchanged: `hasDriverRideAtDateTime` blocks offers within 60 minutes of a ride the driver already holds.
- `npx tsc --noEmit` clean; `npm test` 1249/1249 after these changes.
- Checked on phones: overdue notice (V4-15) arrives at pickup + `UPCOMING_GRACE_MINUTES` (120); a delayed duplicate `confirm-payment` returns 502 (Mongo write conflict) and the app's retry then succeeds.
- Website (issue 14): admin booking / payment / refund lists refetch every 15 s (`src/lib/admin-list.ts`).

Date/Session: 2026-12-09, later (tester doc "Split Test 8-12-26", NOT deployed)

Per-issue list for all three repos: app repo `docs/QA_ISSUES_V4.md`, section "9 Dec 2026 – tester doc Split Test 8-12-26".

Completed Tasks:
- Issue 6 (second rider accepted, first rider got the "accepted" screen too): `driverAcceptRide.handler` sends the split `ride:driver-accepted` only to `user:<accepted rider>`, no longer to the ride room; the payload carries `userId`. The private-ride emit is unchanged.
- Issue 11b (Wait Time Notice and start code popups on top of each other): `sendRideStartOtp` has a new `inApp` option. `triggerArrival` passes `inApp: false`, so on arrival the code still goes out by push / SMS / email but no `ride:start-otp` socket event is sent. Every `ride:start-otp` that is sent (driver opens the code entry: `POST /ride/send-start-otp`, `driver:send-start-otp`, pickup handler) carries `requestedByDriver: true`.
- Issue 12 ("says an hour, turned private within minutes"): the conversion rule is unchanged (`isSoloFallbackDue`). Live settings on 9 Dec: `splitRideMinBookingHours` 0.1, `matchingLastNotifyHours` 1; a split booking made less than 15 minutes before pickup is converted on the next job run, one made 20 minutes ahead after 5 minutes. The text was wrong for those bookings. New `utils/splitSearchWindow.utils.ts` (`getSplitSearchEnd`, `buildSplitSearchMessage`; `SOLO_LAST_CALL_HOURS` moved there): `splitRideRequest.handler` now says "…until 3:30 PM…" (ride time zone, day added when not today) or, with under 2 minutes of search left, that pickup is too soon and the ride continues as Solo. Pattern `split_search_until` and the "too soon" text are in all five locales.
- Issue 10 (admin transactions): `getAllPaymentsFromDB` accepts `status=all|paid|refunded`. No parameter = paid only, as before.
- `npx tsc --noEmit` and `npm run test:types` clean; `npm test` 1269/1269 (new: start code `inApp`, search end vs `isSoloFallbackDue`, the two texts in five languages).

Not changed / open:
- Issue 9: a rider joining a ride that drivers already have a card for is already re-announced (`notifyNearbyDriversForSplitRide`: `ride:new-request` + push per passenger). The app ignored it for an existing card; fixed in the app. Accept and Decline stay per ride (one card per ride). Per-rider decline is a product decision for the client.
- Issue 11a ("ride accepted notification and push not received"): not reproduced. The handler sends the push and the in-app row on the first accept (private and split), after the socket event; `notifyRiderDriversNotified` already skips riders who are no longer waiting. Needs the tester's exact case (account, phone, app open or closed, ride id) or a device run with server logs. Known limits: one FCM token per account (last login wins), ride pushes expire after 10 minutes.
- Product decision for the client: to guarantee a full hour of split search, `splitRideMinBookingHours` must be at least 1.25.
- Found, not changed: `GET /user/me` `unreadCount` is not the number of unread notifications. `incrementUnreadCount` is only called for account-status notifications (`user.utils.ts`), and `getUnreadCount` returns 0 for a missing key, so the database fallback in `user.service.ts` never runs. The app now reads `GET /notification?read=false&limit=1` (`pagination.total`) instead.
- Deploy order: backend before (or with) the new app build and the website. With the old backend the app keeps the old behaviour for issues 6 and 12, and the website's "Refunded" filter shows paid rows.

---

Date/Session: 2026-12-09 (split ride late cancellation fee, NOT deployed)

Client rule: "Cancellation fee should be the equivalent of the total amount discounted from both riders which would then be used to subsidize the loss. Rider B should not be affected. Cancellation fee goes to the driver."

Completed Tasks:
- New `utils/cancellationFee.utils.ts`. When a rider cancels an accepted/started SPLIT ride inside the refund restriction window (`splitRideRefundRestrictionHours`) and at least one other rider is still on it:
  - fee = sum over all riders on the ride of (solo fare - shared fare), limited to the leaving rider's card hold or paid amount;
  - card hold: the fee is captured with a partial Stripe capture (the rest of the hold is released); a failed capture or a hold that needs re-authorization releases the whole hold and charges nothing, so the rider can always cancel;
  - already paid (wallet / captured): the fee is kept on the payment, the rest goes to the wallet;
  - the ride is NOT cancelled when one rider remains and fares are NOT recalculated; the ride is locked (`splitFareLocked`, reason `late_cancellation`), which also stops new riders joining;
  - the fee is stored on `Ride.cancellationFeeAmount`, `Passenger.cancellationFeeAmount` and on the payment (`isCancellationFee`, `providerEarning` = fee, `platformCommission` = 0).
- Driver payout: `driverCompleteTrip` adds the fee in full to the driver's wallet credit, `Ride.driverEarningAmount` and the Withdraw row (`totalCollectedAmount` stays fares only, so invoice VAT is unchanged). If the ride is later cancelled by the riders or the no-show job, the driver is credited straight away; if the driver cancels, the fee goes back to the riders' wallets (`settleCancellationFeesOnRideCancel`).
- `GET /ride/:id/cancellation-quote` returns the same fee, plus `releaseAmount` and `feeRecipient`. The cancel ack/`ride:cancelled` carry `feeRecipient` and `totalDiscount`.
- New messages in all five locales: "Another passenger has cancelled. Your fare stays the same." and the pattern `ride_cancelled_fee_charged`.
- Unchanged on purpose (owner's decisions): outside the window cancellation is still free and still recalculates / cancels the ride as before; private rides are untouched.
- `npx tsc --noEmit` clean, `npm test` 1256/1256 (8 new tests in `rideCancelAfterAccept.handler.test.ts`).

Next Steps:
- Not run against real Stripe or on phones; not deployed. Test a late cancel with a card hold end to end (partial capture) before deploy.
- Open questions for the client: (1) rides at the EUR 20 minimum fare have no sharing discount, so the fee is 0 and the driver is not compensated; (2) a rider who already paid used to lose 100% inside the window, now only the discount total; (3) should the rule also apply outside the window, where a 2-rider ride is still cancelled for rider B?
- Admin panel does not show `cancellationFeeAmount` yet.

---

Date/Session: 2026-12-02 (QA "Bugs V4": early auto-cancel root cause, branch fix/qa-v4, uncommitted)

Completed Tasks:
- Root cause of "Ride Cancelled - No Driver Found" minutes after booking: another server instance with TIME_ZONE=Asia/Dhaka ran the cron jobs on the shared database. Every early cancellation in the data happened exactly when the Dhaka clock reached the pickup wall time. Its socket events also went to its own (empty) socket server, so drivers got the push but no card, and the card was never removed.
- Rides and passengers now store `departureAt` (absolute pickup instant, set in a pre-validate hook). `resolveDepartureAt()` in rideSchedule.utils is used by noDriverFound, splitRidePendingMatch and splitFareLock jobs; documents without the field fall back to the wall-clock strings.
- jobScheduler: `DISABLE_BACKGROUND_JOBS=true` turns the jobs off; every instance registers in the `serverinstances` collection and logs an error naming any other live instance and its time zone.
- `departureAt` added to `GET /passenger/ride-requests` rows and the `ride:new-request` payload. Every response carries `X-Ride-Time-Zone`.
- Minimum booking lead time: 0 is honoured (no minimum, pickup must still be in the future), the silent 24h -> default rewrite for split rides is removed, messages say "6 minutes" instead of "0.1 hours", validation rejects negatives.
- "Driver Accepted" push uses 12-hour time. New `overdueRide.job.ts` (every 5 min) tells riders and the driver once when an accepted ride was never started.
- rideSchedule unit tests brought in line with the current defaults (the 4 failures noted below are gone). tsc clean, 1249 unit tests pass.
- End-to-end against the local server with real Stripe test mode: private ride 17/17, split ride 10/10. With a second instance on Asia/Dhaka, a booking without `departureAt` was cancelled within 2 minutes (old behaviour) and a new booking was not.

Next Steps:
- Operations: find and stop the stray instance on the shared database (it runs old code, so this change alone does not stop it). Development machines need their own database or DISABLE_BACKGROUND_JOBS=true. After deploy the server log names the other instances once they also run this code.
- Product decision: an accepted ride the driver never starts is only notified; nothing is refunded automatically.
- Integration suite was not run (needs Docker Mongo/Redis).

---

Date/Session: 2026-12-02 (internal real-time logging: stream + stats)

Completed Tasks:
- Added admin-only `GET /api/internal/logs/stream` (SSE; browser tabs get a live viewer page) and `GET /api/internal/logs/stats` (JSON). Both use existing `auth('admin')`; `?token=` accepted only on these two routes and redacted from morgan output.
- New: `server/src/app/modules/liveLogs/*`, `server/src/app/middlewares/requestLogger.ts`, `worker/src/app/utils/liveLog.utils.ts`. Hooks in app.ts, globalErrorHandler, morgen.ts, server.ts, socket.init.ts, handleSocketError.ts, worker index + email/notification workers.
- Storage on the existing Redis client: atomic Lua write to `logs:live:*` (capped list, counters hash, pub/sub, heartbeats). No .env, dependency or deploy changes. Details: `docs/LIVE_LOGS.md`.
- Verified end-to-end on throwaway Redis/Mongo containers (auth 401/403, two viewers on one subscriber, Last-Event-ID replay, sanitization, stats, worker heartbeat up/down, viewer cleanup). tsc clean in both packages.

Next Steps:
- 2026-12-02: auth removed from both log endpoints on the user's request (temporarily public). Re-add `auth(USER_ROLE.admin)` + `?token=` fallback before treating them as private again.
- `npm test`: 4 failures in `tests/unit/utils/rideSchedule.utils.test.ts` pre-date this work. They come from commit 8760b22 (default min booking lead time 3h/1h -> 0.01h); update those tests or revert the defaults.
- Optional: add unit tests for `liveLogs.utils` sanitizer; `fakeRedis` has no `eval`, so recording is a silent no-op in tests.

---

Date/Session: 2026-11-24 (load tests executed, first optimisations, before/after comparison)

Completed Tasks:
- Built an isolated load-test harness in `server/tests/load/` (own Mongo/Redis containers on ports 27199/6499, stubbed Maps/Stripe/Twilio/FCM, k6 via Docker, Socket.io client generator, telemetry, analyzer, comparison script). Seeder refuses non-local DBs.
- Measured and fixed: missing `notifications` index (31 -> 129 req/s on the ramp, p95 47.9 s -> 41 ms), nearby-driver search done sequentially (T1 p50 4.1 s -> 0.62 s; T2 timeouts 98.7% -> 0), `onlineUser` broadcast fan-out (events -89% / -96%), cached `Intl.DateTimeFormat`, coarse (about 110 m) Maps cache for display ETAs only.
- Files: notification.model.ts, geo.utils.ts, maps.utils.ts, getNearbyDrivers.handler.ts, driverGoOnline/GoOffline handlers, new socket/utils/onlineCountBroadcast.ts, rideSchedule.utils.ts, one unit test updated. tsc and unit tests clean; integration suite passed on two reruns (one earlier run showed an unreproduced "1 error").
- Full results and limits: `docs/LOAD_TEST_RESULTS.md`.

Next Steps:
- Build the notification index on production off-peak before deploy.
- Remaining bottlenecks: single Node core ceiling about 200 req/s with no load shedding, Maps calls per nearby search (about 51-193), bcrypt login about 18/s.
- Not yet tested: money-concurrency (MC-1..11), ride request/accept flows, cron, soak, outage, multi-instance.

---

Date/Session: 2026-11-24 (performance audit + load testing strategy, analysis only)

Completed Tasks:
- Read-only performance and concurrency audit of server and worker. No production code changed. Output: `docs/LOAD_TESTING_STRATEGY.md` (risks with file refs, traffic model, prioritized tests, SLOs, money invariants).
- Measured: the `User.email` regex (`user.model.ts:21`) takes about 8 s on a crafted 33-character address (ReDoS via `POST /auth/register`).
- Found: the location-ping arrival check (`driverLocationUpdate.handler.ts` steps 7-9) is unreachable, because the ride is kept only when `started` but the check needs `accepted`.

Next Steps:
- Load tests need an isolated stack (dev and prod share MongoDB). Run P0-a (money concurrency, MC-1..11) first.
- Fix candidates are listed in §6 of the strategy doc. Highest priority: compare-and-set cancels/refunds, the email regex, upload auth/limits, rate limiting, the Maps ETA cache key, and the dispatch `users:online` scan.

---

Date/Session: 2026-11-24 (website/admin report: OTP bypass, chat access, busy rule at accept)

Completed Tasks:
- OTP bypass: `driver:start-trip` is "driver on the way" (B-20), so it stays without OTP. The hole was `driver:drop-off-passenger` accepting `in_progress`: start-trip → drop-off → complete charged a trip with no OTP. Drop-off now needs `picked_up` (set only by `driver:pickup-ride`, which enforces the OTP). A not-yet-picked-up rider gets `code: PICKUP_REQUIRED, requiresOtp: true`. The split `remainingPassengers` now also counts confirmed/driver_arrived riders. Test: `driverDropOffPassenger.otp.test.ts`.
- Messages module: `GET /message/my-messages/:chatId` had no auth. It is now participants plus admin. GET/PUT/DELETE `/message/:id`: participant read, sender-only edit (text only) and delete. `DELETE /message/chat/:chatId` and `PATCH /seen/:chatId`: participants only. `POST /send-messages` takes the sender from the token (it was `req.body.sender`), and sending to yourself → 400. `seen` emitted both chat lists with `io.emit` (to every socket); it now goes only to the two user rooms. Test: `tests/unit/modules/messages/message.access.test.ts`.
- `driver:accept-ride`: the ±60 min busy rule (`hasDriverRideAtDateTime`, new optional `excludeRideId`) on first accept → `code: DRIVER_BUSY`. Not unit-tested in the accept handler.
- `rideCancelAfterAccept`: creator cancels + transfer fails → `cancelRemainingPassengers` (riders left on a cancelled ride were not refunded).
- 4 new messages in all 5 locales.
- `GET /user/:userId`: other users (not admin, not self) now get a public profile only: name, photo, role, type, gender, language, rating, isOnline, createdAt; for drivers also vehicles (no carPapers), completedRides, isKycVerified. `phone`/`countryCode` only when the two share a ride (`sharesRide`). It used to return the full user + provider docs (email, wallet, Stripe ids, FCM token, IBAN, ID/licence images, earnings). Test: `user.publicProfile.test.ts`. The DRIVER_BUSY accept path is now tested too. 1205 unit tests pass.
- Scripts (dry run by default, `--apply` to write): `server/scripts/releaseOrphanHolds.ts` and `server/scripts/backfillSplitProviderEarning.ts`. Dry runs against the dev DB (read-only, Stripe test key):
  - SR-6707273707: its hold was already released by the no-driver job (Stripe `canceled`); only Passenger.paymentStatus still says authorized.
  - 6 bookings cancelled by the old auto-cancel bug. 4 are `canceled` in Stripe (DB stale). **2 were CAPTURED (Stripe `succeeded`) while DB says authorized: SR-6833591637 €20 and SR-6802214855 €20.** The script never touches captured ones; they need a refund decision.
  - Backfill: 25 completed split rides whose payments still show €0.

Next Steps:
- Run both scripts with `--apply` (user approval needed; dev and prod share the DB).
- Decide on refunds for SR-6833591637 / SR-6802214855, and why the DB never recorded the capture.
- Chat message list order (page 1 = oldest): waiting for the app developer.
- Before vs after accept split rules differ (after accept, 1 remaining rider → ride cancelled): product call.
- Infra: dev and prod share one MongoDB; servers run with NODE_ENV=development (stack traces); prod is old. Backfill providerEarning for split payments completed before B-06.

---

Date/Session: 2026-11-24 (admin dashboard list: sort, role filter, admin rides, KYC reject, meta)

Completed Tasks:
- `QueryBuilder.sort()`: appends an `_id` tie-breaker (same direction as the first field), so paging stops repeating or skipping rows that share a createdAt. Dashboard recent transactions too.
- `GET /user?role=`: `filter()` drops `role`, so the filter was ignored on `main` (dev's older QueryBuilder still applied it). Now handled in `getAllUsersFromDB`: `user`/`provider` (aliases `rider`/`driver`), `all`, anything else → 400. Provider rows also get `lifetimeEarnings` (= `totalEarning`, rounded).
- KYC (`PATCH /provider/:id`): reject/pending now set `User.isKycVerified=false` (and active → pending; blocked stays). Before, a rejected driver stayed verified and kept receiving ride requests, and `status: pending` was saved as rejected. Test: `tests/unit/modules/provider/provider.updateStatus.test.ts`.
- Admin `GET /ride`: `status=cancelled` fell through to the default filter (which excludes cancelled), so the list was empty. Now: cancelled, rejected, pending, accepted, started, completed, ongoing, all, overdue; unknown → 400. `scheduled`/`upcoming` hides accepted rides past pickup + 120 min (`isPastUpcomingWindow`), and `overdue` lists them. Product decision pending: nothing auto-closes them. Rows add `rideShortId`, `bookingShortIds`, and `bookingShortId` (private rides).
- `GET /user/:userId`: vehicles include `carPapers`, but only for the admin or the driver.
- `GET /meta`: `cancelledBookings`, `completedBookings`, `cancellationRate` (real bookings only: paymentStatus not pending/failed), `totalRefunded`, `totalRefundCount`. `salesReport.refunded` came from `Payment.refundAmount`, a field Payment does not have (always 0). It now sums confirmed `Refund` docs for the selected year.

Next Steps:
- SECURITY (not changed): `GET /user/:userId` is open to any logged-in user and returns a driver's `providerData` (IBAN, ID and license image URLs) and earnings. Check what the rider app needs, then restrict.
- Decide whether stale accepted rides should be auto-closed by a job (and the refund rule for that).
- `/upload/signed` does not exist. Check whether upload URLs expire (storage config).

---

Date/Session: 2026-11-24 (app team 24 Nov list: other-booking auto-cancel, list sort, rate passenger, slow acks)

Completed Tasks:
- `driver:accept-ride`: removed `cancelOtherPendingRequests`. Accepting one booking cancelled the rider's other pending bookings (`accepted_another_ride`) and changed only the Passenger status: the hold stayed authorized, the Ride stayed pending, and the rider got no message. In History, the ride did not match `status=cancelled`, so the row showed `rideId`/`rideType` null. This was SR-6707273707 (bookingId 6b054855c795e0b4dcac249a). Its hold still needs a manual release.
- `QueryBuilder`: `1`/`-1` counted as field-sort shorthand, so `?page=1` sorted by a nonexistent `page` field (lists came back unordered). Only on `main`. Shorthand is now words only (`asc`/`desc`), and pagination/special params are never sort fields. `?rating=1` is no longer dropped as a filter. Test: `tests/unit/builder/QueryBuilder.sort.test.ts`.
- `resolveRideStatusesFromQuery` (rider-rides/driver-rides): unknown status → 400 `Invalid ride status filter`. New aliases: `requested`, `confirmed`, `driver_arrived`, `picked_up`.
- Slow acks: `notifyUserPushInBackground` (fire-and-forget). It's used in `driverCancelRide`, `rideCancelAfterAccept`, and `rideCancelBeforeAccept`, where an awaited push with FCM retries (3 × 700 ms) delayed the ack. In `driverCompleteTrip`, the location-history save now runs after the ack (pushes there were already non-blocking).
- `driver:pickup-ride`: every failure ack has a `code` (MISSING_FIELDS, RIDE_NOT_FOUND, NOT_ASSIGNED_DRIVER, INVALID_RIDE_STATUS, TRIP_START_TOO_EARLY, NO_ACTIVE_PASSENGER, INVALID_OTP, OTP_REQUIRED).
- New `driver:rate-passenger` {rideId, passengerId?, rating 1-5, comment?}: the ride's driver only, the passenger must be dropped_off/completed, one rating per ride. It updates the rider's `avgRating`/`totalRating`. `ratePassenger.handler.ts`.
- 6 new messages in all 5 locales. Fixed 2 stale withdraw tests (they still expected the pre-B-06 totalEarnings). All 1190 unit tests pass.

Next Steps:
- Release the authorized hold for booking 6b054855c795e0b4dcac249a (Stripe), and check for other passengers with `cancellationReason: accepted_another_ride` and an authorized payment.
- No unit tests yet for `driver:rate-passenger`.
- Open product calls: list unpaid bookings? Refund after accept to card or wallet?
- Redeploy dev/prod from `main`.

---

Date/Session: 2026-11-23 (app team final list: busy rule, re-match, auto-cancel, timeouts, hold, KYC/earnings push, notification data)

Completed Tasks:
- Verified against the dev DB (local `.env` → Atlas `splitride`, Stripe test key), read-only: Melisa's hold `pi_3UetuwAiyUfiOQaF0yAvmO6p` was cancelled at 10:00:31Z. Today's busy case: SR-5767649458 (split 18:00) was booked while SR-1162540362 (private 17:30) was still accepted (60-min window in `hasDriverRideAtDateTime`). The 17:30 ride completed at 11:01Z, but the 18:00 ride had already used its single early re-notify, so nothing would run until 1h before pickup.
- `noDriverFound.job`: between the first re-notify and the final window it now sweeps every `waitingReminderIntervals` (5 on dev) for drivers never notified. The rider is told only when `notified > 0`.
- `GET /notification` returned `data: {}`: `toObject()` keeps the Mongoose Map as a JS Map. Now `toObject({ flattenMaps: true })`. The stored data was always correct.
- KYC push: was `ACCOUNT_STATUS` (modelType User), only with an FCM token, sent inside the transaction (an FCM error rolled back the approval). Now `notifyUserPush` after the commit, `type: KYC_STATUS`, `screen: home`, `kycStatus`. Withdraw push (the only `screen: earnings`) gets the same treatment, plus `withdrawId`/`withdrawStatus`/`amount`.
- Dev server facts: it runs ts-node-dev (dev mode, stack traces in responses). The B-14 build arrived about 09:00Z, but not `da5c980` (at 10:00Z it still cancelled SR-0552185702 "Only one passenger remaining").
- Docs: `docs/APP_INTEGRATION_ROUND4.md` "Final list (fourth message)" plus section 4. Tests: `tests/integration/appTeamRound5.int.test.ts` (6 of 8 fail on the old code). Updated the unit tests for the job and withdraw.

Next Steps:
- `noDriverFound.job` falls back to `matchingLastNotifyHours ?? 24` when the setting is missing, while the settings default is 1. Dev has it set; align it when the job tests are reworked.
- Timeouts: need server logs (endpoint + timestamp). Move dev off ts-node-dev and use `docker-compose.prod.yml` for prod.
- Redeploy dev/prod from `main`.

---

Date/Session: 2026-11-23 (app team: split cancel cascade, one card per ride, totalSeats 0)

Completed Tasks:
- `rideCancelBeforeAccept`: a split ride was cancelled whenever one rider or fewer remained, so a 2-rider ride lost the other rider's booking too (SR-0552185702). Now it's cancelled only when nobody is left. The creator leaving transfers ownership even to a single rider. The remaining riders are recalculated (`passenger_cancelled`). `remainingSeats` is `null` while `totalSeats` is 0 (it was negative). Removed `cancelAndNotifyRemaining`.
- `recalculateSplitFares` → `ride:request-updated`: `reason` maps cancelled/rejected to `passenger_left`. `totalSeats` falls back per driver to `driver:<id>:details.seats` (default 4) while the ride's is 0.
- Product decision (user): one card per ride, one Accept takes the whole ride. `driver:accept-ride` without `passengerId` on a split ride accepts every pending rider within the cap. Blocked riders go to `skippedPassengers`. The per-rider body moved into `acceptSplitPassenger`, and the in-memory `ride.driverId` is synced so "already taken" is sent once. `driver:reject-ride` without `passengerId` on a split ride = decline for this driver only (like private). `GET /passenger/ride-requests` is grouped per ride (old fields from the first rider plus `riders`/`bookedSeats`/`totalSeats`/`totalFare`/`passengers`).
- 4 new messages in all 5 locales. Docs: `docs/APP_INTEGRATION_ROUND4.md` section 3 and "Split rides (third message)". Tests: `tests/integration/splitOneCard.int.test.ts`, plus updated unit tests (cancel-before-accept, splitFare, reject).

Next Steps:
- `rideCancelAfterAccept` has the same "one rider or fewer remaining → cancel everyone" rule after a driver accepted. Not changed, but probably the same bug: needs a product call.
- Split `driver:reject-ride` WITH `passengerId` still marks that rider `rejected` on the ride for all drivers (and cancels the ride without releasing holds when none are pending). The app should stop using it from the card.
- Redeploy dev/prod from `main`.

---

Date/Session: 2026-11-23 (app team follow-up: cancel ack, boarding state, refresh, chat push)

Completed Tasks:
- Cancel: both cancel handlers already ack, but the ack comes last (after all pushes). The cancelling rider's `ride:cancelled` now carries `feeAmount`/`feePercent`/`refundAmount`/`refundDestination`; after-accept previously sent the canceller no `ride:cancelled` at all.
- `GET /ride/driver-rides`: added `pickedUpCount`, `canDriverCancel`, `passengerDetails`. Shared constant `DRIVER_CANCEL_BLOCKING_PASSENGER_STATUSES` (also used by `driverCancelRide`).
- `POST /auth/refresh-auth` was broken: verified with the access secret, cookie only, user by email, 500 on bad token. Now body `{ refreshToken }` (cookie fallback), refresh secret, user by id, 401. Removed a bogus cookie in `loginWithPhone`.
- Chat push: `screen: 'chat'` set explicitly.
- Docs: `docs/APP_INTEGRATION_ROUND4.md` section 2, 5 and the section 8 follow-up. Test: `tests/integration/appTeamFollowUp.int.test.ts`.

Next Steps:
- Redeploy dev and prod from `main` (unchanged from the entry below).

---

Date/Session: 2026-11-23 (app team: "nothing is deployed" + questions)

Completed Tasks:
- App team found none of round 4 on dev (`72.244.153.29:8080`) or prod. Cause: the code is only on `main`; `origin/development` is 76 commits behind and has none of QA rounds 1 to 4. Servers need a redeploy from `main`.
- Answered the app team's questions in `docs/APP_INTEGRATION_ROUND4.md` section 8 (REST OTP `resend`, who sees the OTP, chat by id, logout/FCM, wait fee keys, B-19 30-minute rule) and replaced "Everything below is live" with a deploy check.
- Security fix: `/chats/:id` (GET/PUT/DELETE) and `/chats/booking/:bookingId` had no participant check (any user could read the other side's email/phone, edit, or delete a chat; PUT could rewrite `participants`). Now scoped to participants (404 otherwise), PUT only sets `name`/`status`, POST `/chats` requires the caller to be a participant. Test: `tests/integration/chatSecurity.int.test.ts` (4/6 fail on the old code).

Next Steps:
- Merge `main` into `development` and redeploy both servers. `development` has one commit not on `main` (`5ada35d`, `minimumFareApplied`/`minimumFareAdjustment` compared against `actualFare` in `fareMath.utils.ts`); keep it on purpose or drop it on purpose.

---

Date/Session: 2026-11-23 (app doc checklist)

Completed Tasks:
- Added section 7, a test checklist for the app team, to `docs/APP_INTEGRATION_ROUND4.md`.

---

Date/Session: 2026-11-23 (app integration doc check)

Completed Tasks:
- Checked `docs/APP_INTEGRATION_ROUND4.md` against the code. Fixed: socket error shape (`details`/`data`, `status` not always present, missing codes), FCM token length, B-15 wording (earnings rows do not carry short ids), split-search contact masking, B-19 text, 400 for malformed ids.

---

Date/Session: 2026-11-23 (coverage check of round 4)

Completed Tasks:
- Mapped every B-01..B-24 to tests; added missing ones: B-02 (NODE_ENV gate, 7 cases), B-19 (scheduled accept text; helper now exported), B-07 (ride:request-updated reaches only notified drivers), B-17/B-21 (settings exposed in GET generals).
- Still no automated test: B-03 (TLS/infra), B-05 (policy, wallet refund by design), B-22 beyond existing socket error tests.
- tsc clean; unit 1176, integration 96 passing.

---

Date/Session: 2026-11-23 (verification follow-ups)

Completed Tasks:
- Rider split search now masks the unassigned driver's phone and hides the email (`findNearBySplitRide.handler.ts`).
- `globalErrorHandler` maps Mongoose ObjectId CastError to 400 "Invalid ID format" (new string in all 5 locales); was 500 on every route.
- tsc clean; unit 1166, integration 94 passing.

---

Date/Session: 2026-11-23 (independent verification of QA round 4 fixes)

Completed Tasks:
- Re-ran everything independently, added `tests/integration/round4Verification.int.test.ts` (7 adversarial probes: wallet boundaries/ownership/invalid input, quote auth + malformed id, settings validation, split-search PII).
- Found and fixed 2 defects the earlier round missed: (1) `ride:find-nearby-split-ride` returned other riders' full phone numbers (B-18 class) because `passengers[].userId` was populated with `phone`; phone removed. (2) `GET /ride/:id/cancellation-quote` with a malformed id returned 500 (CastError); now 404.
- tsc clean; unit 1166 passing; integration 92 passing.

Pending/Next Steps:
- Confirm with the app team whether `driverEmail`/`driverPhone` in the same search result are needed before a rider joins (still returned; contact of an unassigned driver).
- Malformed ObjectIds still give 500 on most other routes (no global CastError mapping); consider mapping CastError to 400/404 in globalErrorHandler.
- B-01 root cause not reproduced: the original `payWithWallet` already debited the wallet; the fix is hardening (atomic conditional debit), not a proven root-cause fix.

---

Date/Session: 2026-11-23 (QA round 4: last two open items)

Completed Tasks:
- Driver wallet going negative: cancel/refund paths debited `payment.providerEarning`, but since 4a0e2ba the driver is only credited at trip completion. New `utils/driverEarning.utils.ts` `revertDriverEarningIfCredited` debits only when `ride.driverEarningCredited` is true; used in driverCancelRide, rideCancelAfterAccept (x2), rideCancelBeforeAccept, noDriverFound job. CLAUDE.md rule updated.
- Refund status push: empty title made `Notification.create` fail ("Message is required") inside the refund transaction, so admin approval returned 500 and the wallet credit rolled back for any rider with an FCM token (reproduced in an integration test before the fix). `refund.utils.ts` now has real titles/bodies per status (6 strings in all 5 locales), correct `modelType` key + `REFUND_ISSUED` routing data; the push is sent after commit and cannot fail the refund. Dead `refundAddNotifyToVendor` removed.
- Refund status endpoint (`PATCH /refunds/status/:id`): ApiErrors keep their status (404/400), "already processed" is a fixed translated 409 (was a 403 with an interpolated, untranslatable message, then wrapped into 500), a concurrent double approval's write conflict maps to 409, unknown errors return a generic 500 without internal text. 2 strings in all 5 locales.
- Unit 1166, integration 85 passing; tsc clean.

---

Date/Session: 2026-11-23 (QA round 4 follow-up: open items: product settings, release hardening, app guide)

Completed Tasks:
- Product decisions turned into admin settings (defaults = previous behaviour): `cancellationFeePercent` (0), `lateCancellationFeePercent` (100), `splitRideMinimumFare` (0 = baseFare).
- Release: OTP mock mode fail-closed, production compose with Caddy HTTPS/WSS, `TRUST_PROXY`.
- Docs for the other teams: `docs/APP_INTEGRATION_ROUND4.md` (app), `docs/PRODUCT_SETTINGS_ROUND4.md` (product, incl. suggested T&C refund wording), `docs/DEPLOYMENT.md` §5 (ops).
- Unit 1159 passing (5 new); integration 81 passing (1 new: admin fee → quote). `tsc` + `test:types` clean. Compose file and Caddyfile validated with `docker compose config` / `caddy validate`.

Key Changes:
- `rideSchedule.utils.getCancellationFeePercents` (0 allowed, clamped 0..100) used by `calculateCancellationRefund`; refund = paid − fee. Quote adds `lateFeeFrom`, `earlyFeePercent`, `lateFeePercent`; `freeCancellationUntil` is null when an early fee is set.
- `fareMath.resolveSplitMinimumFare` + `splitMinimumFare` input, applied to MATCHED split riders only; passed from `fareCalculator`, `splitFare.calcSplitPassengerFare`, `fareBreakdownResponse`.
- `config.exposeDevSecrets` (true only for NODE_ENV development/test) replaces `!== 'production'` in auth/otp services and `rideStartOtp.utils`; startup warning in `server.ts`.
- New: `docker-compose.prod.yml`, `deploy/Caddyfile`.

Next Steps:
- Product: pick fee % / split minimum and set them in admin; legal review of the T&C wording.
- App team: implement `docs/APP_INTEGRATION_ROUND4.md`. Ops: DNS + `docker-compose.prod.yml`, switch app URLs to https.
- Still open from round 4: driver wallet debit on cancel before completion credit (needs decision); empty push titles in `refund.utils.ts`. `cancellationFreeWindowHours` / `cancellationPercentage50Hours` settings are unused.

---

Date/Session: 2026-11-23 (QA round 4: SplitRide_Backend_Issues_2026-11-23, B-01..B-24)

Completed Tasks:
- Verified all 24 items. Fixed: B-01, 04 (quote + fee in acks; policy unchanged), 06, 07, 08, 09, 10, 11, 12, 13, 14, 15, 18, 19, 20, 21, 22, 23, 24. No code (by design / infra / app-side): B-02, 03, 05, 16, 17 (values now exposed in /setting/generals).
- Unit 1154 passing (28 new or updated); integration 80 passing (11 new in `round4Issues.int.test.ts`, lifecycle test updated). `tsc` + `test:types` clean.

Key Changes:
- Money: `payWithWallet` conditional atomic debit, returns `bookingShortId` + `walletBalance`; private accept sets exact `bookedSeats` (wallet bookings showed 0). `recalculateSplitFares` keeps surcharge/commission in sync when the fare is unchanged (€20 minimum hid the matched state); split completion writes the ride payout pro rata to payments; Ride stores `driverGrossAmount/driverPlatformFeeAmount/driverVatAmount`; invoice totals are an explicit breakdown (old `vatAmount` was a residual).
- Cancel: `utils/cancellationQuote.utils.ts` (`GET /ride/:id/cancellation-quote`, socket `ride:cancel-quote`), fee fields in cancel acks; cancel-before-accept notifies the rider; `notifyRiderDriversNotified` skips riders no longer waiting; no-driver job reports refund/release, sorts by departure, expires pending riders on accepted rides; driver cancel refused once anyone boarded (`CANNOT_CANCEL_AFTER_PICKUP`).
- Realtime: split notify dedupes per passenger (Redis `ride:notified:<ride>:passenger:<p>`) and re-sends to previously notified drivers; `ride:request-updated` to drivers after recalculation; push dedupe per passenger.
- OTP: issued on arrival, reused until expiry (extended, never replaced), `resend` flag, deliveries in parallel/background, 5-attempt lock, no split fallback key. `PATCH /auth/fcm-token`.
- Notifications: `type` + `data` persisted; `buildNotificationRoutingData` adds type/screen everywhere. `ride:driver-en-route` + `DRIVER_EN_ROUTE`; scheduled-ride accept text. Socket errors carry `code`, no internal text.
- Privacy: `utils/contactPrivacy.utils.ts` on `/passenger/ride/:id`, `/passenger/:id`, `/ride/:id` (access check + masking until accepted). Start window `tripStartEarlyWindowMinutes` (default 30). `POST /setting/generals` now admin-only (was unauthenticated).

Pending/Next Steps:
- Product: cancellation-fee policy (app says 20% within 24h; backend refunds 100% outside 1h private / 24h split and 0% inside); split minimum fare per rider; refunds-to-wallet wording in terms.
- Pre-existing, not fixed: cancel paths debit `providerEarning` from the driver wallet although it is only credited at completion (driver wallet can go negative). `refund.utils.ts` sends empty titles.
- Release: `NODE_ENV=production` (OTP leaves responses), TLS/wss. App: call `PATCH /auth/fcm-token`, `ride:cancel-quote`, handle `ride:request-updated`, `ride:driver-en-route`, error `code`.

---

Date/Session: 2026-11-23 (client QA doc #3: backend issues 14, 23, 24, 27, 28, 29, 30, 5)

Completed Tasks:
- Triaged all 32 entries (7 already fixed in rounds 1-2, ~14 app-only). Fixed the backend ones. Report: `docs/CLIENT_BUG_FIXING_REPORT_3.md`.
- Unit 1126 passing (48 new); integration 56 passing (19 new in `round3Issues.int.test.ts`; old code fails 15, the other 4 are controls). `tsc` + `test:types` clean.

Key Changes:
- Issue 14: `utils/acceptGuard.utils.ts`. `driverAcceptRide` (both branches) refuses cancelled/rejected/completed passengers or bookings and refunded/released payments. `confirmPayment` / `createPaymentIntent` / `payWithWallet` refuse closed bookings; refunded/released payments are never reused; the closed-booking error skips the confirm auto-refund (would refund the card on top of the wallet). `driverCompleteTrip` does not overwrite refunded bookings. Admin recent transactions sorted by `updatedAt`.
- Wallet pay + cancel before accept: `rideCancelBeforeAccept` now refunds the wallet (atomic payment claim, Refund doc), closes the booking, and claims the passenger atomically (double tap).
- Issue 30: `deleteUserProfile` uses `hasBlockingActiveRide` / `isRideStillActive` (stale accepted/pending rides past `isPastUpcomingWindow` no longer block).
- Issue 23: `POST /provider` resubmits for rejected/pending KYC (status back to pending); verified still 409.
- Issues 24/27/28/29: `utils/profileValidation.utils.ts` used by user + vehicle Zod schemas; drivers 18+ in `updateUserProfile`; vehicles max 30 years (`MAX_VEHICLE_AGE_YEARS`, product to confirm).
- 9 strings added to all 5 locales. Integration Mongo is now a single-node replica set (transactions); see `vitest.integration.config.mts`.

Pending/Next Steps:
- Client: confirm max vehicle age (30 used) and driver minimum age (18).
- Mobile: wait-notice amount from `waitTimeNotice.feeAmount` (EUR 20), not a hardcoded EUR 10; show server validation messages.
- Follow-up done (report #3 section 8): payment endpoint auth. `confirm-payment` needs auth + owner, intent `metadata.paymentId` must match, auto-refund only for verified captured money not yet committed (`refundOnFailure`/`committed`), ApiError codes kept; `refund-payment` admin-only + validation + only paid payments; `GET /payments/:id` and `/booking/:id` restricted to rider/driver/admin. `paymentSecurity.int.test.ts` (11; old code fails 10). Integration now 67. Mobile must send the token on `confirm-payment`.

---

Date/Session: 2026-11-23 (client QA doc #2: issues 4, 8, 9, 13)

Completed Tasks:
- Fixed late / missing / duplicate notifications and the two issue-13 bugs. Report: `docs/CLIENT_BUG_FIXING_REPORT_2.md`.
- Unit 1078 passing (45 new); integration 37 passing (16 new; old code fails 11 of them). `tsc` + `test:types` clean.

Key Changes:
- `sentPushNotification`: `buildPushDeliveryOptions` (ride-state TTL 10 min / default 24 h, collapse key = type:passenger|ride|chat, apns priority/expiry/collapse-id, optional `FCM_ANDROID_CHANNEL_ID`).
- `notifyUserPush`: up to 3 FCM attempts; dead tokens cleared.
- `driverAcceptRide`: capture failure with no money moved (`PaymentService.getBookingCaptureState`) releases the claim + "Payment Needs Attention" push; "already taken" only after capture; socket event before push.
- `notifyNearbyDrivers*`: `runWithConcurrency` (5). `notifyRiderDriversNotified`: re-match push only when count grows (`drivers-notified:pushed-count:<rideId>`).
- Start/drop-off/complete: atomic status transitions + dedupe keys; start push "Driver On The Way"; drop-off & complete share `trip-finished:<pid>`; start OTP re-used while >60 s valid, push/SMS/email once per 60 s.
- `driverLocationUpdate`: per-rider `ride:live-update` with `phase`/`eta`/`passengerId` (`utils/liveEta.utils.ts`), ride room `.except(riderRooms)`; `ride:driver-arrived` has `phase/eta/passengerStatus`, correct `autoDetected`.
- `ride.service`: `isPastUpcomingWindow` (date+time + 120 min grace) applied to accepted rides whenever accepted (not history) is requested.

Pending/Next Steps:
- Product: auto-cancel + refund accepted rides never started? Enable 100 m auto-arrival? (both left off).
- Mobile: use `phase` in live updates; avoid local+push duplicates; foreground display; create Android channel and share its id.

---

Date/Session: 2026-11-23 (client QA issues 15, 42, 52, 58, 61, 63, 67, 68)

Completed Tasks:
- Fixed the server-side causes of QA issues 15, 42, 52, 58, 61, 63, 67/60; 68 is app-side (text not sent by the server). Full report: `docs/CLIENT_BUG_FIXING_REPORT_1.md`.
- Unit: 1033 passing (106 new). Integration (real Mongo + Redis in Docker, `npm run test:integration`): 21 passing; the old code fails 14 of them. `tsc` and `test:types` clean.
- Follow-ups also done: logout revokes tokens (`user.tokensValidAfter`, `iatMs` in `createToken`, checked in `auth` middleware, `socketAuth`, refresh); `driver:location-update` no longer re-adds offline drivers (`isDriverMarkedOnline`); `messages` module uses `getIO()` instead of importing `server.ts` (that import booted the whole server in tests); fixed 2 pre-existing test type errors.

Key Changes:
- `socket.init.ts`: `registerSocketEvents` runs before any await (early `driver:go-online` was dropped); drivers get `driver:status` + `ride:pending-requests` on connect and go-online (`socket/utils/driverSync.ts`).
- `utils/driverAvailability.utils.ts`: one "available now" rule (fresh ping OR connected socket + `users:online`) used by dispatch (`notifyDrivers.utils`) and the rider map (`fetchDriversWithinRadius`, new optional `io` param).
- `driverAcceptRide`: offline drivers are refused ("You are offline. Go online to accept rides.") instead of silently switched online.
- `chatPush.queue`: presence TTL 24h -> 120s, value = socket id (dead socket ignored), `refreshUserActiveInChat` on send/typing/seen; atomic buffer read; separate job id when a batch job is active.
- `logoutUser`: disconnects all user sockets (`io.in(uid).disconnectSockets(true)`) and clears chat presence.
- `splitRidePendingMatch.job`: lone-split Solo fallback timed from the rider's createdAt (exported `isSoloFallbackDue`, `hoursSinceSearchStarted`); clearer split-search message.
- `config/zod.config.ts` (imported first in `app.ts`): global readable Zod messages + 13 `validation_*` i18n patterns in all 5 locales.

Pending/Next Steps:
- Mobile app: change "Driver has picked you up. Safe journey." text (issue 68); handle `driver:status`, `ride:pending-requests`, offline-accept error, 401 "Your session has ended"; `leave-chat` on background / `join-chat` heartbeat; `deleteToken()` on logout.
- Verify on a deployed build with real devices, Firebase and Stripe; check deployed `splitRideMinBookingHours`.
- "Connected" check reads the local Socket.io adapter; needs a shared adapter if the server is ever scaled out.
- Three docs (`docs/P0_*`, `P1_*`, `P2_*`) show as deleted in the working tree; not done in this session.

---

Date/Session: 2026-11-22 (bug-fix pass)

Completed Tasks:
- Fixed all 32 bugs that were recorded as `it.fails` unit tests (25 server, 7 worker). Each test is now a normal regression test in a `FIXED BUGS (regression tests)` group. Full list with fixes: `docs/TEST_RESULTS.md`.

Key Changes:
- Refund paths (`driverCancelRide`, `rideCancelAfterAccept`, `noDriverFound.job`): the rider's wallet is credited BEFORE the booking/passenger is finalised, so a failed credit stays retryable and is never paid twice.
- `rideCancelAfterAccept`: no refund of the estimated fare when nothing was captured; the remaining rider(s) of a split ride cancelled for too few riders are now cancelled, refunded in full and notified (`cancelRemainingPassengers`).
- `rideCancelBeforeAccept`: releases the card hold; rejected passengers no longer count as remaining.
- `driverRejectRide`: only the `provider` role may reject.
- `noShowPassengers.job` / `noDriverFound.job`: per-item try/catch; hold released before marking no-show; a failed Stripe cancel no longer marks the hold released.
- `splitFare.utils`: `recalculateSplitFares` now returns `boolean` (false = lock not acquired) and `lockSplitRideFare` does not lock in that case; recalculation keeps the platform commission; a Redis failure after a card charge no longer rolls the charge back.
- Worker: SMTP and push failures now fail the job (BullMQ retries); notifications POST to `/notification`; FCM data values are stringified; `.env.example` lists `TIME_ZONE` and `SERVER_URL`.

Pending/Next Steps:
- `POST /api/v1/notification` has no auth middleware (the worker relies on it).
- `payment.service` `cancelAuthorizedBookingPayment` still marks a hold released when the Stripe cancel fails; untested, so left unchanged.
- Fixes are verified with mocked models/Stripe/Redis only; not yet run against real services.

---

Date/Session: 2026-11-22

Completed Tasks:
- Fixed lone/unmatched split rides never converting to Solo when booked less than ~1h10m before pickup (Solo window was only `[created+1h, departure]`, 10 minutes or empty).

Key Changes:
- `server/src/app/job/splitRidePendingMatch.job.ts`: new `isSoloFallbackDue()` used by both `releaseLoneSplitRidesToSolo` and the backlog loop. Due when pickup is within `matchingLastNotifyHours` and (full search done OR pickup <= 15 min away). Backlog passengers still unmatched at pickup are now cancelled at pickup (was 15 min after), so they can't keep matching after departure.

Pending/Next Steps:
- Rides store wall-clock `departureTime` without a timezone; the server interprets it in `RIDE_TIME_ZONE`/`TIME_ZONE` from `.env`. Testers in another zone than the server's `.env` see rides "past due" that the server still considers hours away.
- Timezone is now `.env`-only: removed hardcoded `TZ/TIME_ZONE/RIDE_TIME_ZONE=Europe/Nicosia` and `/etc/localtime` symlinks from docker-compose and all four Dockerfiles (the image's `RIDE_TIME_ZONE` used to beat `.env` `TIME_ZONE`). `user.model` timeZone default now uses `config.timeZone`; worker logger uses resolved `env.timeZone`. Only remaining literal is the single `DEFAULT_TIME_ZONE` fallback (server `env.config.ts`, worker `env.ts`) when `.env` has none. Tests stay pinned to Nicosia in `vitest.config.mts` on purpose.

---

Date/Session: 2026-07-01

Completed Tasks:
- Fixed Docker compose build issues by resolving npm dependency conflicts (TypeScript 6 -> 5.8.3, ESLint 10 -> 9.25.0, dotenv 17 -> 16.5.0, uuid 14 -> 11.1.0, etc.) in both server and worker `package.json` files and deleting stale package-lock.json files.
- Resolved node-cron missed execution warnings at server startup by rescheduling `startBackgroundJobs()` to only execute inside the `server.listen()` callback once connection tasks (Mongoose, Redis) have completed.
- Implemented and synchronized the passenger payment refund logic for ride cancellations. Specifically, when a ride is cancelled by a driver (`driverCancelRideHandler`) or by the system (`noDriverFound.job`), passengers who have already checked out and paid are fully refunded to their wallets, their booking payment status is updated to `refunded`, their associated Stripe/wallet `Payment` records are marked as `refunded`, and driver's wallets are debited by any `providerEarning` they had received.
- Integrated `Refund` document creation into `rideCancelAfterAccept.handler.ts` (when passenger/rider cancels ride after acceptance) and `noDriverFound.job.ts` (when system cancels ride because no driver is found).

Key Changes:
- Modified [server/package.json](file:///d:/bd-calling/task/ride-sharing-backend/server/package.json) and [worker/package.json](file:///d:/bd-calling/task/ride-sharing-backend/worker/package.json) to correct package versions.
- Modified [server/src/server.ts](file:///d:/bd-calling/task/ride-sharing-backend/server/src/server.ts) to move `startBackgroundJobs()` inside `server.listen()` callback.
- Modified [driverCancelRide.handler.ts](file:///d:/bd-calling/task/ride-sharing-backend/server/src/app/socket/handlers/ride/driverCancelRide.handler.ts) to handle user refunding, driver wallet debiting, payment record updates, and Refund doc creation on driver cancellation.
- Modified [rideCancelAfterAccept.handler.ts](file:///d:/bd-calling/task/ride-sharing-backend/server/src/app/socket/handlers/ride/rideCancelAfterAccept.handler.ts) to handle driver wallet debiting, payment record updates, and Refund doc creation on passenger cancellation after acceptance.
- Modified [noDriverFound.job.ts](file:///d:/bd-calling/task/ride-sharing-backend/server/src/app/job/noDriverFound.job.ts) to query bookings under system-cancelled rides, refund paid bookings to user wallets, set payment status to refunded, and revert driver earnings.

Pending/Next Steps:
- None.

---

Date/Session: 2026-06-29

Completed Tasks:
- Updated outdated server and worker dependencies to their latest versions (including `bullmq`, `convert-csv-to-json`, `eslint`, `i18next`, `mongoose` in server; and `prisma`, `firebase-admin`, `bullmq`, `eslint`, `typescript`, `uuid`, etc. in worker).
- Added typescript compiler override options (`ignoreDeprecations: "6.0"`) and resolved firebase-admin v14 messaging import breaking changes in worker to ensure clean compiles post-upgrade.
- Checked and verified that typescript compilation is clean on both server and worker.

Key Changes:
- Modified [package.json](file:///c:/bdcalling/explore/ride-sharing-backend/server/package.json) dependencies.
- Modified [package.json](file:///c:/bdcalling/explore/ride-sharing-backend/worker/package.json) dependencies.
- Modified [tsconfig.json](file:///c:/bdcalling/explore/ride-sharing-backend/worker/tsconfig.json) options.
- Modified [push-notification.service.ts](file:///c:/bdcalling/explore/ride-sharing-backend/worker/src/app/utils/push-notification.service.ts) to use modular imports.
- Modified [notification.workers.ts](file:///c:/bdcalling/explore/ride-sharing-backend/worker/src/app/workers/notification.workers.ts) to remove unused variables.

Pending/Next Steps:
- None.

---

Date/Session: 2026-06-29

Completed Tasks:
- Updated `PROJECT_OVERVIEW.md` to provide a complete overview of the project, adding detailed information about project goals, monorepo components (REST routes, Socket.io communication in server, BullMQ offloading in worker), recent enhancements (FCM tokens, driver ride queries), and links to new documentation files.

Key Changes:
- Modified [PROJECT_OVERVIEW.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/PROJECT_OVERVIEW.md) content.

Pending/Next Steps:
- None.

---

Date/Session: 2026-06-29

Completed Tasks:
- Generated comprehensive system architecture, API guidelines, coding rules, deployment infrastructure, and AI system prompt documentation.

Key Changes:
- Created files inside the `docs/` directory: [ARCHITECTURE.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/ARCHITECTURE.md), [API_GUIDELINES.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/API_GUIDELINES.md), [AUTHENTICATION.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/AUTHENTICATION.md), [CODING_RULES.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/CODING_RULES.md), [DATABASE_SEEDING.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/DATABASE_SEEDING.md), [DEPLOYMENT.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/DEPLOYMENT.md), [FOLDER_STRUCTURE.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/FOLDER_STRUCTURE.md), [TESTING_WORKFLOW.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/TESTING_WORKFLOW.md), and [AI_SYSTEM_PROMPT.md](file:///c:/bdcalling/explore/ride-sharing-backend/docs/AI_SYSTEM_PROMPT.md).

Pending/Next Steps:
- None.

---

Date/Session: 2026-06-29

Completed Tasks:
- Filtered driver rides returned by `getDriverRides` based on active passenger count and passenger payment status.
- Added FCM token support during user registration (sign-up) and login validations.

Key Changes:
- Modified `getDriverRides` in [ride.service.ts](file:///c:/bdcalling/explore/ride-sharing-backend/server/src/app/modules/ride/ride.service.ts) to filter rides using active passenger count and paid statuses.
- Added `fcmToken: z.string().optional()` to `createUserValidationSchema` in [user.validation.ts](file:///c:/bdcalling/explore/ride-sharing-backend/server/src/app/modules/user/user.validation.ts).
- Added `fcmToken: z.string().optional()` to `loginValidationSchema` and `loginWithPhoneValidationSchema` in [auth.validations.ts](file:///c:/bdcalling/explore/ride-sharing-backend/server/src/app/modules/auth/auth.validations.ts).
- Updated `createUser` in [auth.service.ts](file:///c:/bdcalling/explore/ride-sharing-backend/server/src/app/modules/auth/auth.service.ts) to destructure and save `fcmToken`.

Pending/Next Steps:
- None.

## 5 Dec 2026 — main merged, time zone audit

- `origin/main` was force-pushed on 3 Dec: the merge commit was rewritten (08ae48e, same author/date as the original 48aaf26) with the `init` loader and `node init &&` script hooks re-injected, then cleaned by e154b2f. Merged locally with the `ours` strategy because the only real difference left on main is a 4-line `createRequire` leftover in `server/tests/load/scripts/rest.js` plus CRLF line endings in both `package.json` files. Not pushed.
- Time zone audit: no hard-coded Asia/Dhaka in server, worker, Docker or deploy files. The default is `Europe/Nicosia` (`server/src/app/config/env.config.ts`, `worker/src/env.ts`); "dhaka" only exists as an accepted alias for `TIME_ZONE` and in `fareCalculator.ts` (holiday country lookup). History: the Dockerfiles and compose files hard-coded `TZ=Asia/Dhaka` / `TIME_ZONE=Asia/Dhaka` from a1d5ce4 (13 Aug 2026) until c7e7a4b (3 Nov 2026), so a container built from an image of that period still runs on Dhaka time whatever the current code says.
- Local `worker/.env` has `TIME_ZONE=UTC`; set it to `Europe/Nicosia` before running the worker.
- 5 Dec 2026, second job runner located: `http://72.244.153.29:8080` (the app's old server address) is a running backend on the live database (settings response identical to live including `_id`s), started from source in a container (`/app/src`), without the `X-Ride-Time-Zone` header, so on code from before d1cdb5a. Live is 135.181.221.233 (`/app/dist`). Stop it, give it its own database, or deploy current code there with `DISABLE_BACKGROUND_JOBS=true`. Details in the app repo `docs/QA_ISSUES_V4.md`.
- 5 Dec 2026, later: the owner switched off the backend on `72.244.153.29:8080`. Verified on live: a ride booked 13 minutes ahead was no longer cancelled early and was cancelled exactly at pickup time with `ride:no-driver-found` from the live server. Never start that server again on the live database; use a separate database or `DISABLE_BACKGROUND_JOBS=true`.
