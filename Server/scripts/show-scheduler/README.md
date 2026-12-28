# BookMyShow Show Scheduler

This utility maintains a rolling set of future shows through the existing
BookMyShow REST APIs.

## Why Python?

The workflow needs stateful logic: fetch the current movie catalogue, fetch
active theatres, inspect existing future shows, avoid duplicate slots, include
new movies automatically, respect release dates, and run periodically. Python
is easier to maintain for this than a large Postman pre-request/test script.

## Files

- `show_scheduler.py` - scheduler
- `show_scheduler_config.json` - endpoints and scheduling rules
- `show_scheduler.env.example` - credential variable names
- `requirements.txt` - Python dependency

## Important assumptions

The supplied Mongo exports show the current Show fields as:

- `name`
- `date`
- `time`
- `movie`
- `ticketPrice`
- `totalSeats`
- `bookedSeats`
- `theatre`
- `screen`

The scheduler is Screen-aware. New scheduled Shows must include `screen` so
they do not become `Legacy / Unassigned`. For Screen-associated Shows, the
backend derives `totalSeats` from `Screen.capacity`, so the scheduler does not
send `totalSeats`.

The existing data also uses common slots around morning, afternoon, first show,
and second show; those are configurable.

### API endpoint paths

The provided config assumes:

```text
POST /bms/v1/auth/login
GET  /bms/v1/movies
GET  /bms/v1/theatres
GET  /bms/v1/theatres/:theatreId/screens?activeOnly=true
GET  /bms/v1/screens/:screenId/seats
GET  /bms/v1/shows/theatre/:theatreId
POST /bms/v1/shows
```

If your actual route is, for example, `/shows/add` or `/shows/add-show`, change
only `endpoints.create_show` in `show_scheduler_config.json`.

## Installation

```bash
cd scripts/show-scheduler
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

## Credentials

Do not hard-code credentials in the script or commit them.

```bash
export BMS_SCHEDULER_EMAIL="partner@example.com"
export BMS_SCHEDULER_PASSWORD="your-password"
```

For local development, you may source them from an ignored shell file.

## First run — dry run

Dry-run is the default and makes no changes:

```bash
python show_scheduler.py \
  --config show_scheduler_config.json \
  --dry-run
```

To print only the first 30 planned rows:

```bash
python show_scheduler.py \
  --config show_scheduler_config.json \
  --dry-run \
  --limit 30
```

## Create shows

After checking the dry-run output:

```bash
python show_scheduler.py \
  --config show_scheduler_config.json \
  --apply
```

## Scheduling rules

`Slots evaluated` includes skips. `Would create` counts eligible creation
candidates. Occupied rows omit seat counts when inventory details are absent.
`--limit` limits preview rows only.

Apply prints one progress line per creation candidate, including failed
requests and slots that expire before submission. Each line shows the
expected inventory size, outcome, request duration, running counts, and
apply elapsed time. ETA starts after three completed requests, including
failures, and estimates remaining time from their mean duration. Skipped
candidates have no request duration and may make the ETA conservative.

Set `SHOW_CREATION_TIMING=true` in the backend environment to emit one
`show_creation_timing` JSON record per Show creation request. It includes
the request ID and created Show ID when available, handler wall time, and
stage timings. Repeated callback stage times are summed across attempts.
`withTransaction` measures the entire driver transaction call, while
`transactionCallbacks` measures callback work only. The difference includes
driver overhead and potentially retries, so it cannot isolate commit time.
Commit-only retries are not counted as extra callbacks. Timing is off by
default and adds clock reads and one log record when enabled.

The scheduler interprets Show dates and times in `schedule.timezone`, which
defaults to `Asia/Kolkata`. The seven-calendar-day window starts on the
theatre's current date with the default zero-day offset, regardless of the
machine's timezone. Python must have access to the IANA timezone database.

Slots starting at or before the current time are skipped as `PAST_SHOWTIME`.
Later slots on the same day remain eligible, and skipped slots do not extend
the window. Apply checks the clock again before every create request. The final
apply count includes both planning skips and slots that expired during apply.

By default:

- maintain the next 7 calendar days;
- only schedule active theatres;
- never schedule a movie before its `releaseDate`;
- prefer recent releases using weighted selection;
- use one movie per theatre per day;
- create four daily show slots;
- treat Screen-aware occupied slots as `screen + date + time`;
- conservatively treat legacy Shows without a Screen as occupying
  `theatre + date + time`;
- require explicit Screen-level fallback and seat-type pricing for physical Shows;
- include only physical seat types present on the assigned Screen.

A new movie added through the application automatically becomes eligible on
the next scheduler run because movies are fetched from the API every time.

## Screen rules

Before planning Shows for a Theatre, the scheduler fetches active Screens using
`GET /bms/v1/theatres/:theatreId/screens?activeOnly=true`.

- zero active Screens: skip and report `SKIPPED - NO ACTIVE SCREEN`;
- one active Screen: use that Screen automatically and submit its Screen id;
- multiple active Screens: require explicit configuration and skip if missing;
- API failure while fetching Screens: skip that Theatre for the run.

The scheduler never defaults to Screen 1, never chooses the first returned
Screen, and never infers Screen from capacity.

For every Screen reachable from the configured show slots, the scheduler
fetches `GET /bms/v1/screens/:screenId/seats` once per execution. A Screen is
eligible only when its active Seat count equals `Screen.capacity`. Seat API
failures and incomplete layouts skip that Screen without stopping other
Theatres. The in-memory inventory cache is discarded when the process exits.

## Multiplex screen assignments

Multiplex Theatres require explicit Screen assignment by Theatre id and slot
time:

```json
"screen_assignments": {
  "680d0b24dc0716a3459f2ca2": {
    "10:30": "681111111111111111111111",
    "14:30": "682222222222222222222222",
    "18:30": "683333333333333333333333",
    "21:30": "681111111111111111111111"
  }
}
```

Theatre name may be used as a fallback key, but Theatre id is preferred because
it is stable. Configured Screen ids are accepted only when they exist in the
fetched active Screen list and belong to the Theatre. Invalid assignments are
reported as `SKIPPED - INVALID SCREEN ASSIGNMENT`.

## Screen pricing

Every schedulable physical Screen requires an explicit entry keyed by Screen
id:

```json
"screen_pricing": {
  "6a9893913917c3c0d62f96c5": {
    "ticketPrice": 175,
    "ticketPricing": {
      "STANDARD": 175,
      "RECLINER": 300
    }
  }
}
```

`ticketPrice` remains the required compatibility fallback. `ticketPricing`
must contain a positive price for every active physical category on the
Screen. `STANDARD`, `PREMIUM`, and `RECLINER` are supported. A missing or
non-positive category skips the Screen as `SCREEN_PRICING_INCOMPLETE`; an
unsupported active category is also rejected. Configured categories absent
from the physical layout are omitted from the Show payload.

The checked-in ₹175 Standard and ₹300 Recliner values are explicit demo
scheduler configuration, not prices inferred from historical Shows or a
production pricing policy.

Dry-run rows display capacity, active Seat count, seat-type distribution,
fallback price, and outgoing category pricing before any Show is created.

## Legacy theatre price overrides

You can override price by theatre id or exact theatre name:

```json
"theatre_defaults": {
  "680d0b24dc0716a3459f2ca2": {
    "ticketPrice": 250
  },
  "Jagadamba 70MM Premium Laser 4K Images: Vizag": {
    "ticketPrice": 175
  }
}
```

Legacy `totalSeats` defaults remain in config for older data compatibility, but
new Screen-associated scheduler payloads do not send `totalSeats`. Theatre and
global defaults remain available for legacy configuration compatibility; they
do not substitute for missing `screen_pricing` on physical Shows.

## Cleanup behavior

The scheduler intentionally does **not delete past shows**.

Historical Bookings may reference Show documents, so deleting them can break
booking history and ticket/report lookups.

Instead, every run reports how many shows are older than
`stale_report_retention_days`.

Recommended backend behavior is to hide old shows from customer catalogue
queries and retain them for history. If you later introduce `isArchived`, the
scheduler can be extended to archive instead of delete.

## Daily cron example

Run every day at 01:00:

```cron
0 1 * * * cd /absolute/path/to/scripts/show-scheduler && \
  /absolute/path/to/.venv/bin/python show_scheduler.py \
  --config show_scheduler_config.json --apply \
  >> show_scheduler.log 2>&1
```

Do not commit `show_scheduler.log`.

## Deploying physical Show slot uniqueness

The Show schema declares the partial unique index with `autoIndex: false` on
that model. Deploy the API and scheduler conflict handling before the explicit
index build. The safeguard becomes active only once the database has the index.
Use `YYYY-MM-DD` or a UTC-midnight representation of the same calendar day
and `HH:mm` for Show writes. The scheduler counts HTTP 409 with
`SHOW_SLOT_OCCUPIED` as occupied. Other conflicts remain failures.

1. On staging, check that every stored date is a BSON Date at UTC midnight,
   every time matches `^([01][0-9]|2[0-3]):[0-5][0-9]$`, and all non-null
   Screen values are ObjectIds referencing Screens owned by the Show's Theatre.
   Group physical Shows by Screen, date, and time and investigate groups with
   count greater than one. Repeat grouping by canonical values if any fields
   are noncanonical. Resolve data issues separately with booking history intact.
2. Install the index below on staging. With an isolated transaction-capable
   database, test simultaneous creates for the same slot with different Movies,
   edits into occupied slots, distinct Screens and start times, and multiple
   legacy Shows with absent or null Screens. Check that only one contender
   commits and that rejected creates leave no ShowSeat inventory.
3. Pause all production Show writers, including admin/partner writes, scheduler
   jobs, and backfills. Repeat the prechecks on production while paused.
   After approval, run the explicit build in the intended database.

```js
db.shows.createIndex({ screen: 1, date: 1, time: 1 }, {
  name: "uniq_physical_show_slot",
  unique: true,
  partialFilterExpression: { screen: { $type: "objectId" } }
})
db.shows.getIndexes()
```

4. Verify the name, key order, unique flag, and partial filter before resuming
   writers. Monitor slot conflicts, transaction errors, and scheduler counts.
   Verify conflict handling on staging or a designated controlled test slot.
5. For rollback, pause Show writers again and explicitly run
   `db.shows.dropIndex("uniq_physical_show_slot")` after approval. Keep
   writers serialized once database enforcement is removed. Retain the date
   and time validation and conflict handling across application rollbacks.

The index excludes legacy Shows and checks exact start times. The scheduler
continues to treat legacy Theatre slots conservatively.

## Suggested project location

```text
BookMyShow/
└── scripts/
    └── show-scheduler/
        ├── README.md
        ├── requirements.txt
        ├── show_scheduler.py
        ├── show_scheduler_config.json
        └── show_scheduler.env.example
```
