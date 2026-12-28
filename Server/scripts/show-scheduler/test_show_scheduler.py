import importlib.util
import io
from contextlib import redirect_stdout
import sys
import types
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch


MODULE_PATH = Path(__file__).with_name("show_scheduler.py")
sys.modules.setdefault("requests", types.SimpleNamespace(Session=lambda: None))
spec = importlib.util.spec_from_file_location("show_scheduler", MODULE_PATH)
show_scheduler = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = show_scheduler
spec.loader.exec_module(show_scheduler)


THEATRE_ID = "theatre-1"
THEATRE_TWO_ID = "theatre-2"
SCREEN_ID = "screen-1"
SCREEN_TWO_ID = "screen-2"
MOVIE_ID = "movie-1"


def theatre(overrides=None):
    return {
        "_id": THEATRE_ID,
        "name": "Sangam Theatre",
        "isActive": True,
        **(overrides or {}),
    }


def movie(overrides=None):
    return {
        "_id": MOVIE_ID,
        "movieName": "Dune",
        "releaseDate": "2025-01-01",
        **(overrides or {}),
    }


def screen(overrides=None):
    return {
        "_id": SCREEN_ID,
        "theatre": THEATRE_ID,
        "name": "Screen 1",
        "capacity": 150,
        "isActive": True,
        **(overrides or {}),
    }


def seats(count=150, seat_types=None, active=True):
    seat_types = seat_types or ["STANDARD"]
    return [
        {
            "_id": f"seat-{index}",
            "seatNumber": f"A{index + 1}",
            "seatType": seat_types[index % len(seat_types)],
            "isActive": active,
        }
        for index in range(count)
    ]


def config(overrides=None):
    schedule = {
        "days_ahead": 1,
        "start_offset_days": 0,
        "max_same_movie_per_theatre_per_day": 4,
        "avoid_same_movie_consecutive_days": False,
        "default_ticket_price": 175,
        "default_total_seats": 200,
        "show_slots": [
            {"name": "Morning Show", "time": "10:30"},
        ],
        "screen_assignments": {},
        "screen_pricing": {
            SCREEN_ID: {
                "ticketPrice": 175,
                "ticketPricing": {"STANDARD": 175},
            },
            SCREEN_TWO_ID: {
                "ticketPrice": 175,
                "ticketPricing": {"STANDARD": 175},
            },
        },
        **((overrides or {}).get("schedule", {})),
    }

    return {
        "base_url": "http://localhost:3000/bms/v1",
        "request_timeout_seconds": 5,
        "authentication": {"enabled": False},
        "endpoints": {
            "login": "/auth/login",
            "movies": "/movies",
            "theatres": "/theatres",
            "shows_by_theatre": "/shows/theatre/{theatre_id}",
            "screens_by_theatre": "/theatres/{theatreId}/screens",
            "seats_by_screen": "/screens/{screenId}/seats",
            "create_show": "/shows",
        },
        "schedule": schedule,
    }


def create_items(plan):
    return [item for item in plan if item.get("action") == "create"]


def skip_items(plan):
    return [item for item in plan if item.get("action") == "skip"]


def build_plan(movies, theatres, shows, cfg, **kwargs):
    screens_by_theatre = kwargs.get("screens_by_theatre", {})
    if "screen_contexts" not in kwargs:
        contexts = {}
        for theatre_screens in screens_by_theatre.values():
            for item in theatre_screens:
                item_id = show_scheduler.mongo_id(item["_id"])
                contexts[item_id] = show_scheduler.build_screen_context(
                    item,
                    {"seats": seats(int(item.get("capacity", 0)))},
                    cfg,
                )
        kwargs["screen_contexts"] = contexts
    return show_scheduler.build_plan(movies, theatres, shows, cfg, **kwargs)


class FakeResponse:
    def __init__(self, body, ok=True, status_code=200):
        self._body = body
        self.ok = ok
        self.status_code = status_code
        self.text = str(body)
        self.request = type("Request", (), {"method": "GET", "url": "http://test"})()

    def json(self):
        return self._body


class FakeSession:
    def __init__(self):
        self.last_get = None

    def get(self, url, params=None, timeout=None):
        self.last_get = {"url": url, "params": params, "timeout": timeout}
        if url.endswith(f"/screens/{SCREEN_ID}/seats"):
            return FakeResponse({"data": seats(150), "summary": {"capacity": 150}})
        return FakeResponse({"data": [screen()]})


class FakeApiClient:
    created_payloads = []
    seat_fetches = []

    def __init__(self, cfg):
        self.cfg = cfg

    def login(self):
        return None

    def get_movies(self):
        return [movie()]

    def get_theatres(self):
        return [theatre(), theatre({"_id": THEATRE_TWO_ID, "name": "No Screen Theatre"})]

    def get_all_shows(self, theatres):
        return []

    def get_screens_by_theatre(self, theatre_id):
        if theatre_id == THEATRE_ID:
            return [screen()]
        return []

    def get_seats_by_screen(self, screen_id):
        self.seat_fetches.append(screen_id)
        return {"seats": seats(150), "summary": {"capacity": 150}}

    def create_show(self, payload):
        self.created_payloads.append(payload)
        return {"success": True}


class SchedulerScreenTests(unittest.TestCase):
    def test_only_show_slot_conflict_is_counted_as_occupied(self):
        parse_response = show_scheduler.ApiClient._json
        for code, expected_result in (("SHOW_SLOT_OCCUPIED", 0), ("DUPLICATE_RESOURCE", 1)):
            with self.subTest(code=code):
                class ConflictClient(FakeApiClient):
                    def create_show(self, payload):
                        response = FakeResponse({"code": code, "message": "Conflict"}, False, 409)
                        response.url = "http://test/shows"
                        return parse_response(
                            self, response, recognize_slot_conflict=True,
                        )

                output = io.StringIO()
                with patch.object(show_scheduler, "ApiClient", ConflictClient), redirect_stdout(output):
                    self.assertEqual(show_scheduler.run(config(), apply=True, show_limit=None), expected_result)
                self.assertIn("[1/1 100%]", output.getvalue())
                self.assertIn(f"Failed:  {expected_result}", output.getvalue())
                self.assertIn(f"Skipped - occupied: {1 - expected_result}", output.getvalue())
                self.assertEqual("SKIPPED (OCCUPIED)" in output.getvalue(), expected_result == 0)

    def setUp(self):
        self.now = datetime(2026, 12, 28, 0, tzinfo=timezone.utc)
        clock = patch.object(show_scheduler, "current_time", return_value=self.now)
        self.clock = clock.start()
        self.addCleanup(clock.stop)

    def test_late_evening_skips_twenty_slots_and_preserves_six_future_days(self):
        cfg = config({"schedule": {
            "days_ahead": 7,
            "show_slots": [
                {"name": time, "time": time}
                for time in ("10:30", "14:30", "18:30", "21:30")
            ],
        }})
        theatres = [theatre({"_id": f"theatre-{i}"}) for i in range(5)]
        screens = {
            item["_id"]: [screen({"theatre": item["_id"]})] for item in theatres
        }
        for i, entries in enumerate(screens.values()):
            entries[0]["_id"] = f"screen-{i}"
        cfg["schedule"]["screen_pricing"] = {
            entries[0]["_id"]: {"ticketPrice": 175, "ticketPricing": {"STANDARD": 175}}
            for entries in screens.values()
        }
        plan = build_plan(
            [movie()], theatres, [], cfg, screens_by_theatre=screens,
            now=datetime(2026, 12, 28, 18, 26, tzinfo=timezone.utc),
        )
        self.assertEqual(show_scheduler.summarize_plan(plan)["skipped_past_showtime"], 20)
        self.assertEqual(len(create_items(plan)), 120)
        self.assertEqual({item["payload"]["date"] for item in create_items(plan)},
                         {"2026-12-29", "2026-12-30", "2026-12-31",
                          "2027-01-01", "2027-01-02", "2027-01-03"})

    def test_elapsed_and_exact_slots_are_skipped_but_later_slots_remain(self):
        cfg = config({"schedule": {"show_slots": [
            {"name": time, "time": time} for time in ("10:30", "14:30", "18:30")
        ]}})
        plan = build_plan(
            [movie()], [theatre()], [], cfg, screens_by_theatre={THEATRE_ID: [screen()]},
            now=datetime(2026, 12, 28, 9, tzinfo=timezone.utc),
        )
        self.assertEqual([(item["time"], item["reason"]) for item in skip_items(plan)],
                         [("10:30", "PAST_SHOWTIME"), ("14:30", "PAST_SHOWTIME")])
        self.assertEqual([item["payload"]["time"] for item in create_items(plan)], ["18:30"])

    def test_calendar_window_starts_on_theatre_date_when_utc_is_previous_day(self):
        plan = build_plan(
            [movie()], [theatre()], [], config(),
            screens_by_theatre={THEATRE_ID: [screen()]},
            now=datetime(2026, 12, 27, 20, tzinfo=timezone.utc),
        )
        self.assertEqual(create_items(plan)[0]["payload"]["date"], "2026-12-28")

    def test_apply_rechecks_expired_slot_and_reports_combined_skip_count(self):
        cfg = config({"schedule": {"show_slots": [
            {"name": time, "time": time} for time in ("09:30", "10:30", "14:30")
        ]}})
        self.clock.side_effect = [
            datetime(2026, 12, 28, 4, 59, tzinfo=timezone.utc),
            datetime(2026, 12, 28, 5, tzinfo=timezone.utc),
            datetime(2026, 12, 28, 5, 1, tzinfo=timezone.utc),
        ]
        FakeApiClient.created_payloads = []
        output = io.StringIO()
        with patch.object(show_scheduler, "ApiClient", FakeApiClient), redirect_stdout(output):
            result = show_scheduler.run(cfg, apply=True, show_limit=None)

        self.assertEqual(result, 0)
        self.assertEqual([item["time"] for item in FakeApiClient.created_payloads], ["14:30"])
        self.assertIn("Skipped - PAST_SHOWTIME: 1", output.getvalue())
        self.assertIn("Skipped - PAST_SHOWTIME: 2", output.getvalue())
        self.assertIn("[1/2 50%]", output.getvalue())
        self.assertIn("SKIPPED (PAST_SHOWTIME) | Request: N/A", output.getvalue())
        self.assertIn("[2/2 100%]", output.getvalue())

    def test_progress_counts_successes_failures_and_eta_even_with_display_limit(self):
        class FailingSecondRequest(FakeApiClient):
            def create_show(self, payload):
                if payload["time"] == "14:30":
                    raise RuntimeError("simulated failure")
                return super().create_show(payload)

        cfg = config({"schedule": {"show_slots": [
            {"name": time, "time": time} for time in ("10:30", "14:30", "18:30", "21:30")
        ]}})
        FailingSecondRequest.created_payloads = []
        output = io.StringIO()
        with patch.object(show_scheduler, "ApiClient", FailingSecondRequest), \
             patch.object(show_scheduler, "monotonic", side_effect=iter(range(14))), \
             redirect_stdout(output):
            result = show_scheduler.run(cfg, apply=True, show_limit=0)

        self.assertEqual(result, 1)
        self.assertEqual(len(FailingSecondRequest.created_payloads), 3)
        for message in ("Slots evaluated: 8", "4 creation candidates", "[2/4 50%]",
                        "FAILED | Request: 1.00s", "Avg request: 1.00s | ETA: 1.00s",
                        "[4/4 100%]", "Created: 3 | Skipped: 0 | Failed: 1"):
            self.assertIn(message, output.getvalue())

    def test_occupied_only_plan_has_no_fake_seat_counts_or_progress_rows(self):
        class OccupiedClient(FakeApiClient):
            def get_all_shows(self, theatres):
                return [{"theatre": THEATRE_ID, "screen": SCREEN_ID, "date": "2026-12-28", "time": "10:30"}]

        output = io.StringIO()
        with patch.object(show_scheduler, "ApiClient", OccupiedClient), redirect_stdout(output):
            self.assertEqual(show_scheduler.run(config(), apply=True, show_limit=None), 0)
        self.assertIn("Slots evaluated: 2", output.getvalue())
        self.assertIn("0 creation candidates", output.getvalue())
        self.assertIn("SKIPPED - OCCUPIED", output.getvalue())
        self.assertNotIn("Seats: 0 / 0", output.getvalue())
        self.assertNotIn("Expected ShowSeats:", output.getvalue())

    def test_zero_active_screens_skips_show(self):
        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            config(),
            screens_by_theatre={THEATRE_ID: []},
        )

        self.assertEqual(len(create_items(plan)), 0)
        self.assertEqual(skip_items(plan)[0]["reason"], "NO_ACTIVE_SCREEN")

    def test_one_active_screen_is_selected_and_total_seats_absent(self):
        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            config(),
            screens_by_theatre={THEATRE_ID: [screen()]},
        )

        payload = create_items(plan)[0]["payload"]
        self.assertEqual(payload["screen"], SCREEN_ID)
        self.assertEqual(payload["theatre"], THEATRE_ID)
        self.assertNotIn("totalSeats", payload)
        self.assertEqual(payload["ticketPrice"], 175)
        self.assertEqual(payload["ticketPricing"], {"STANDARD": 175})
        for forbidden in ("bookedSeats", "showSeats", "status", "lockOwner", "lockToken", "lockedAt", "lockExpiresAt"):
            self.assertNotIn(forbidden, payload)

    def test_standard_and_recliner_pricing_uses_only_actual_types(self):
        cfg = config({
            "schedule": {
                "screen_pricing": {
                    SCREEN_ID: {
                        "ticketPrice": 175,
                        "ticketPricing": {
                            "STANDARD": 175,
                            "RECLINER": 300,
                            "PREMIUM": 250,
                        },
                    },
                },
            },
        })
        context = show_scheduler.build_screen_context(
            screen({"capacity": 4}),
            {"seats": seats(4, ["STANDARD", "RECLINER"])},
            cfg,
        )

        self.assertEqual(context.action, "create")
        self.assertEqual(context.seat_type_distribution, {"RECLINER": 2, "STANDARD": 2})
        self.assertEqual(context.ticket_pricing, {"RECLINER": 300, "STANDARD": 175})
        self.assertNotIn("PREMIUM", context.ticket_pricing)

    def test_future_three_type_screen_requires_and_supports_all_prices(self):
        cfg = config({
            "schedule": {
                "screen_pricing": {
                    SCREEN_ID: {
                        "ticketPrice": 175,
                        "ticketPricing": {"STANDARD": 175, "PREMIUM": 225, "RECLINER": 300},
                    },
                },
            },
        })
        context = show_scheduler.build_screen_context(
            screen({"capacity": 3}),
            {"seats": seats(3, ["STANDARD", "PREMIUM", "RECLINER"])},
            cfg,
        )

        self.assertEqual(context.action, "create")
        self.assertEqual(set(context.ticket_pricing), {"STANDARD", "PREMIUM", "RECLINER"})

    def test_missing_screen_pricing_or_active_type_price_is_rejected(self):
        missing_config = config({"schedule": {"screen_pricing": {}}})
        missing_screen = show_scheduler.build_screen_context(
            screen({"capacity": 1}), {"seats": seats(1)}, missing_config
        )
        self.assertEqual(missing_screen.reason, "SCREEN_PRICING_INCOMPLETE")

        missing_type_config = config({
            "schedule": {
                "screen_pricing": {
                    SCREEN_ID: {"ticketPrice": 175, "ticketPricing": {"STANDARD": 175}},
                },
            },
        })
        missing_type = show_scheduler.build_screen_context(
            screen({"capacity": 2}),
            {"seats": seats(2, ["STANDARD", "PREMIUM"])},
            missing_type_config,
        )
        self.assertEqual(missing_type.reason, "SCREEN_PRICING_INCOMPLETE")
        self.assertEqual(missing_type.missing_seat_types, ("PREMIUM",))

    def test_non_positive_fallback_or_category_price_is_rejected(self):
        for pricing in (
            {"ticketPrice": 0, "ticketPricing": {"STANDARD": 175}},
            {"ticketPrice": 175, "ticketPricing": {"STANDARD": -1}},
        ):
            cfg = config({"schedule": {"screen_pricing": {SCREEN_ID: pricing}}})
            context = show_scheduler.build_screen_context(
                screen({"capacity": 1}), {"seats": seats(1)}, cfg
            )
            self.assertEqual(context.reason, "SCREEN_PRICING_INCOMPLETE")

    def test_incomplete_layout_and_unsupported_active_type_are_rejected(self):
        not_ready = show_scheduler.build_screen_context(
            screen({"capacity": 2}), {"seats": seats(1)}, config()
        )
        self.assertEqual(not_ready.reason, "SCREEN_NOT_READY")
        self.assertEqual(not_ready.active_seat_count, 1)

        unsupported = show_scheduler.build_screen_context(
            screen({"capacity": 1}), {"seats": seats(1, ["VIP"])}, config()
        )
        self.assertEqual(unsupported.reason, "UNSUPPORTED_SEAT_CATEGORY")
        self.assertEqual(unsupported.unsupported_seat_types, ("VIP",))

    def test_multiplex_with_valid_assignment_selects_configured_screen(self):
        cfg = config({
            "schedule": {
                "screen_assignments": {
                    THEATRE_ID: {
                        "10:30": SCREEN_TWO_ID,
                    },
                },
            },
        })

        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            cfg,
            screens_by_theatre={
                THEATRE_ID: [
                    screen(),
                    screen({"_id": SCREEN_TWO_ID, "name": "Screen 2", "capacity": 200}),
                ],
            },
        )

        self.assertEqual(create_items(plan)[0]["payload"]["screen"], SCREEN_TWO_ID)

    def test_multiplex_without_assignment_skips(self):
        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            config(),
            screens_by_theatre={
                THEATRE_ID: [
                    screen(),
                    screen({"_id": SCREEN_TWO_ID, "name": "Screen 2", "capacity": 200}),
                ],
            },
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "NO_SCREEN_ASSIGNMENT")

    def test_invalid_or_inactive_assignment_skips(self):
        cfg = config({
            "schedule": {
                "screen_assignments": {
                    THEATRE_ID: {
                        "10:30": "missing-screen",
                    },
                },
            },
        })

        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            cfg,
            screens_by_theatre={
                THEATRE_ID: [
                    screen(),
                    screen({"_id": SCREEN_TWO_ID, "name": "Screen 2", "capacity": 200}),
                ],
            },
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "INVALID_SCREEN_ASSIGNMENT")

    def test_screen_belonging_to_another_theatre_is_rejected(self):
        cfg = config({
            "schedule": {
                "screen_assignments": {
                    THEATRE_ID: {
                        "10:30": SCREEN_TWO_ID,
                    },
                },
            },
        })

        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            cfg,
            screens_by_theatre={
                THEATRE_ID: [
                    screen(),
                    screen({
                        "_id": SCREEN_TWO_ID,
                        "theatre": THEATRE_TWO_ID,
                        "name": "Other Theatre Screen",
                        "capacity": 200,
                    }),
                ],
            },
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "INVALID_SCREEN_ASSIGNMENT")

    def test_screen_api_failure_skips_theatre(self):
        plan = build_plan(
            [movie()],
            [theatre()],
            [],
            config(),
            screens_by_theatre={},
            screen_errors={THEATRE_ID: "HTTP 500"},
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "SCREEN_API_ERROR")

    def test_dry_run_posts_no_shows(self):
        FakeApiClient.created_payloads = []
        FakeApiClient.seat_fetches = []
        with patch.object(show_scheduler, "ApiClient", FakeApiClient):
            result = show_scheduler.run(config(), apply=False, show_limit=None)

        self.assertEqual(result, 0)
        self.assertEqual(FakeApiClient.created_payloads, [])
        self.assertEqual(FakeApiClient.seat_fetches, [SCREEN_ID])

    def test_seat_inventory_is_fetched_once_per_screen_for_multiple_slots(self):
        cfg = config({
            "schedule": {
                "show_slots": [
                    {"name": "Morning Show", "time": "10:30"},
                    {"name": "Afternoon Show", "time": "14:30"},
                    {"name": "Evening Show", "time": "18:30"},
                ],
            },
        })
        FakeApiClient.created_payloads = []
        FakeApiClient.seat_fetches = []
        with patch.object(show_scheduler, "ApiClient", FakeApiClient):
            result = show_scheduler.run(cfg, apply=False, show_limit=None)

        self.assertEqual(result, 0)
        self.assertEqual(FakeApiClient.seat_fetches, [SCREEN_ID])

    def test_seat_api_failure_skips_screen_without_aborting_run(self):
        class FailingSeatApiClient(FakeApiClient):
            def get_seats_by_screen(self, screen_id):
                raise RuntimeError("HTTP 503")

        FailingSeatApiClient.created_payloads = []
        with patch.object(show_scheduler, "ApiClient", FailingSeatApiClient):
            result = show_scheduler.run(config(), apply=False, show_limit=None)

        self.assertEqual(result, 0)
        self.assertEqual(FailingSeatApiClient.created_payloads, [])

    def test_apply_posts_only_valid_planned_shows(self):
        FakeApiClient.created_payloads = []
        with patch.object(show_scheduler, "ApiClient", FakeApiClient):
            result = show_scheduler.run(config(), apply=True, show_limit=None)

        self.assertEqual(result, 0)
        self.assertEqual(len(FakeApiClient.created_payloads), 1)
        payload = FakeApiClient.created_payloads[0]
        self.assertEqual(payload["screen"], SCREEN_ID)
        self.assertEqual(payload["ticketPrice"], 175)
        self.assertEqual(payload["ticketPricing"], {"STANDARD": 175})
        self.assertNotIn("totalSeats", payload)

    def test_screen_aware_duplicate_logic_allows_same_theatre_different_screen(self):
        today = self.now.date().isoformat()
        cfg = config({
            "schedule": {
                "screen_assignments": {
                    THEATRE_ID: {
                        "10:30": SCREEN_TWO_ID,
                    },
                },
            },
        })
        existing_show = {
            "theatre": THEATRE_ID,
            "screen": SCREEN_ID,
            "date": today,
            "time": "10:30",
            "movie": MOVIE_ID,
        }

        plan = build_plan(
            [movie()],
            [theatre()],
            [existing_show],
            cfg,
            screens_by_theatre={
                THEATRE_ID: [
                    screen(),
                    screen({"_id": SCREEN_TWO_ID, "name": "Screen 2", "capacity": 200}),
                ],
            },
        )

        self.assertEqual(create_items(plan)[0]["payload"]["screen"], SCREEN_TWO_ID)

    def test_legacy_show_still_blocks_theatre_slot_conservatively(self):
        today = self.now.date().isoformat()
        existing_show = {
            "theatre": THEATRE_ID,
            "date": today,
            "time": "10:30",
            "movie": MOVIE_ID,
        }

        plan = build_plan(
            [movie()],
            [theatre()],
            [existing_show],
            config(),
            screens_by_theatre={THEATRE_ID: [screen()]},
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "OCCUPIED")

    def test_existing_screen_slot_remains_occupied(self):
        today = self.now.date().isoformat()
        existing_show = {
            "theatre": THEATRE_ID,
            "screen": SCREEN_ID,
            "date": today,
            "time": "10:30",
            "movie": MOVIE_ID,
        }
        plan = build_plan(
            [movie()],
            [theatre()],
            [existing_show],
            config(),
            screens_by_theatre={THEATRE_ID: [screen()]},
        )

        self.assertEqual(skip_items(plan)[0]["reason"], "OCCUPIED")

    def test_get_screens_by_theatre_uses_active_screen_endpoint(self):
        session = FakeSession()
        with patch.object(show_scheduler.requests, "Session", lambda: session):
            client = show_scheduler.ApiClient(config())
            screens = client.get_screens_by_theatre(THEATRE_ID)

        self.assertEqual(screens[0]["_id"], SCREEN_ID)
        self.assertTrue(session.last_get["url"].endswith(f"/theatres/{THEATRE_ID}/screens"))
        self.assertEqual(session.last_get["params"], {"activeOnly": "true"})

    def test_get_seats_by_screen_uses_authenticated_screen_seats_endpoint(self):
        session = FakeSession()
        with patch.object(show_scheduler.requests, "Session", lambda: session):
            client = show_scheduler.ApiClient(config())
            inventory = client.get_seats_by_screen(SCREEN_ID)

        self.assertEqual(len(inventory["seats"]), 150)
        self.assertEqual(inventory["summary"]["capacity"], 150)
        self.assertTrue(session.last_get["url"].endswith(f"/screens/{SCREEN_ID}/seats"))


if __name__ == "__main__":
    unittest.main()
