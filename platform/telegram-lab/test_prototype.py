from contextlib import redirect_stdout, redirect_stderr
from io import StringIO
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase, TestCase
from unittest.mock import AsyncMock, patch

from prototype import Stop, main, plan, read_object, send_once

HERE = Path(__file__).parent
DEMO = read_object(HERE / "event.self.example.json")
EVENT = {**DEMO, "contact_id": "test-person"}
APPROVED = {"contact_id": "test-person", "sender_user_id": 10,
            "telegram_user_id": 20, "telegram_username": "@test_person",
            "expires_at": "2030-01-01T00:00:00Z", "test_opt_in": True,
            "consent_ref": "confirmed test invitation"}
NOW = datetime(2026, 12, 20, tzinfo=timezone.utc)

class PlanTests(TestCase):
    def test_previews_sender(self):
        self.assertIn("Глас · тест", plan(DEMO)[2])

    def test_no_other_outcomes(self):
        for status in ("answered", "busy", "failed", "rejected", "ringing", None):
            with self.subTest(status=status), self.assertRaises(Stop):
                plan({**DEMO, "status": status})

    def test_stops_and_missing_flags(self):
        for key in ("do_not_contact", "wrong_number", "responded", "callback_scheduled"):
            with self.subTest(key=key), self.assertRaises(Stop):
                plan({**DEMO, key: True})
            with self.subTest(missing=key), self.assertRaises(Stop):
                plan({k: v for k, v in DEMO.items() if k != key})

    def test_max_preview_only(self):
        out, err = StringIO(), StringIO()
        with patch("sys.argv", ["prototype.py", "preview", str(HERE / "event.self.example.json"),
                               "--channel", "max"]), patch("prototype.online") as run, redirect_stdout(out), redirect_stderr(err):
            self.assertEqual(main(), 0)
            run.assert_not_called()
        self.assertIn("Глас · тест", out.getvalue())
        self.assertIn("Ничего не отправлено", err.getvalue())

    def test_cli_confirmation_required_before_connect(self):
        with patch("sys.argv", ["prototype.py", "send-saved", str(HERE / "event.self.example.json"),
                               "--confirm", "different"]), patch("prototype.online") as run:
            self.assertEqual(main(), 2)
            run.assert_not_called()

class SendTests(IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.gw = SimpleNamespace(
            get_me=AsyncMock(return_value=SimpleNamespace(id=10, bot=False)),
            get_entity=AsyncMock(return_value=SimpleNamespace(id=20, bot=False, deleted=False)),
            send_message=AsyncMock(return_value=SimpleNamespace(id=123)))
        self.addCleanup(self.db.close)

    async def test_saved_once(self):
        self.assertEqual(await send_once(self.gw, self.db, DEMO, saved=True), 123)
        with self.assertRaises(Stop):
            await send_once(self.gw, self.db, DEMO, saved=True)
        self.gw.send_message.assert_awaited_once()
        self.assertEqual(self.gw.send_message.call_args.args[0], "me")
        self.gw.get_entity.assert_not_awaited()

    async def test_consented_user(self):
        self.assertEqual(await send_once(self.gw, self.db, EVENT, APPROVED, now=NOW), 123)
        self.gw.get_entity.assert_awaited_once_with("@test_person")
        self.gw.send_message.assert_awaited_once()

    async def test_rejects_mismatches(self):
        for entry in (None, {**APPROVED, "test_opt_in": False}, {**APPROVED, "sender_user_id": 5},
                      {**APPROVED, "contact_id": "another"}, {**APPROVED, "expires_at": "2025-01-01Z"}):
            with self.subTest(entry=entry), self.assertRaises(Stop):
                await send_once(self.gw, self.db, EVENT, entry, now=NOW)
        self.gw.get_entity.assert_not_awaited()
        self.gw.send_message.assert_not_awaited()

    async def test_resolved_username_has_wrong_id(self):
        self.gw.get_entity.return_value = SimpleNamespace(id=30, bot=False, deleted=False)
        with self.assertRaises(Stop):
            await send_once(self.gw, self.db, EVENT, APPROVED, now=NOW)
        self.gw.send_message.assert_not_awaited()

    async def test_blocks_bot_sender_and_recipient(self):
        self.gw.get_entity.return_value = SimpleNamespace(id=20, bot=True)
        with self.assertRaises(Stop):
            await send_once(self.gw, self.db, EVENT, APPROVED, now=NOW)
        self.gw.get_me.return_value = SimpleNamespace(id=10, bot=True)
        with self.assertRaises(Stop):
            await send_once(self.gw, self.db, DEMO, saved=True)
        self.gw.send_message.assert_not_awaited()

    async def test_no_automatic_retry_after_timeout(self):
        self.gw.send_message.side_effect = TimeoutError
        for _ in range(2):
            with self.assertRaises(Stop):
                await send_once(self.gw, self.db, DEMO, saved=True)
        self.gw.send_message.assert_awaited_once()
        self.assertEqual(self.db.execute("SELECT state FROM sends").fetchone()[0], "uncertain")
