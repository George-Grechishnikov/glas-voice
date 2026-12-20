"""Offline HFP timing checks. Never open a bus, submit a number or start a bridge."""
import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location("crm_t2", Path(__file__).with_name("crm-t2.py"))
controller = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {"dbus": Mock()}):
    spec.loader.exec_module(controller)


class AnswerWindowTest(unittest.TestCase):
    def setUp(self):
        events = patch.object(controller, "emit")
        self.emit = events.start()
        self.addCleanup(events.stop)
        self.window = controller.AnswerWindow(0)
        self.phone = object.__new__(controller.Phone)
        self.phone.current = Mock()
        self.phone.interface = Mock()
        self.target = object()

    def test_ring_budget_begins_at_first_alert(self):
        self.assertFalse(self.window.expired("dialing", 0.1))
        self.assertFalse(self.window.expired("alerting", 18))
        self.assertFalse(self.window.expired("alerting", 28.054))
        self.assertFalse(self.window.expired("dialing", 62.99))
        self.assertFalse(self.window.expired("alerting", 63))
        self.assertTrue(self.window.expired("alerting", 63.5))
        self.assertEqual([x.args[0] for x in self.emit.call_args_list], ["alerting", "alert_recheck"])

    def test_first_alert_at_setup_deadline_is_not_a_hangup(self):
        self.assertFalse(self.window.expired("dialing", 28))
        self.assertTrue(self.window.expired("dialing", 28.5))
        self.phone.current.return_value = (self.target, "alerting")
        self.assertEqual(self.phone.hangup(None, self.target, waiting=self.window), "alerting")
        self.assertFalse(self.window.expired("alerting", 28.5))
        self.assertFalse(self.window.expired("alerting", 73.49))
        self.phone.interface.assert_not_called()

    def test_answer_on_last_read_wins_over_timeout(self):
        self.window.expired("alerting", 2)
        self.window.expired("alerting", 47)
        self.assertTrue(self.window.expired("alerting", 47.5))
        self.phone.current.return_value = (self.target, "active")
        self.assertEqual(self.phone.hangup(None, self.target, waiting=self.window), "active")
        self.phone.interface.assert_not_called()

    def test_hangup_only_the_same_pending_call(self):
        self.window.expired("alerting", 1)
        self.phone.current.return_value = (object(), "alerting")
        with self.assertRaisesRegex(RuntimeError, "other_call"):
            self.phone.hangup(None, self.target, waiting=self.window)
        self.phone.current.return_value = None
        self.assertIsNone(self.phone.hangup(None, self.target, waiting=self.window))
        self.phone.interface.assert_not_called()
        self.phone.current.return_value = (self.target, "alerting")
        self.assertEqual(self.phone.hangup(None, self.target, waiting=self.window), "hung_up")
        self.phone.interface.assert_called_once_with(self.target, controller.CALL)
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)

    def test_active_call_still_has_a_hard_limit_and_cancellation(self):
        self.assertEqual(controller.ACTIVE_SECONDS, 178)
        self.phone.current.return_value = (self.target, "active")
        self.assertEqual(self.phone.hangup(None, self.target), "hung_up")
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)

    def replay(self, times, states, *, sco=None, bridge_ready=False):
        # Exercise only the event loop. Replace both validated strings with
        # opaque handles, and every I/O boundary with a strict local stand-in.
        self.phone.gate = object()
        self.phone.check = Mock()
        self.phone.current.side_effect = [(self.target, state) for state in states]
        self.phone.gateway = Mock(return_value=(self.phone.gate, {controller.TRANSPORT: {"State": "pending"}}))
        if sco is not None:
            self.phone.gateway.side_effect = [
                (self.phone.gate, {controller.TRANSPORT: {"State": state}}) for state in sco
            ]
        self.phone.wait_idle = Mock()
        with patch.object(controller, "re") as validation, \
                patch.object(controller, "select") as pipe, \
                patch.object(controller, "time") as clock, \
                patch.object(controller, "ports_ready", return_value=bridge_ready), \
                patch.object(controller, "subprocess") as processes:
            validation.fullmatch.return_value = True
            pipe.select.return_value = ([], [], [])
            clock.monotonic.side_effect = times
            processes.Popen.return_value.poll.return_value = None
            processes.Popen.return_value.stderr.read.return_value = b""
            controller.run(self.phone, object(), Mock())
            if bridge_ready:
                processes.Popen.assert_called_once()
            else:
                processes.Popen.assert_not_called()
        self.phone.interface.return_value.Dial.assert_called_once()
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)
        self.phone.wait_idle.assert_called_once()
        return [x.args[0] for x in self.emit.call_args_list]

    def test_controller_preserves_boundary_answer_until_active_limit(self):
        events = self.replay(
            [0, .1, 4, 28.054, 49, 49.5, 49.51, 227.52],
            ["dialing", "alerting", "alerting", "alerting", "alerting", "active", "active", "active"],
        )
        self.assertEqual(events, ["dial_started", "dialing", "alerting", "alert_recheck", "answered", "time_limit"])

    def test_controller_expires_only_once_if_still_alerting(self):
        events = self.replay([0, 4, 49, 49.5], ["alerting"] * 4)
        self.assertEqual(events, ["dial_started", "dialing", "alerting", "alert_recheck", "unanswered"])

    def test_sco_recovers_on_the_same_call_and_bridge(self):
        events = self.replay(
            [0, .1, 2, 2.08, 2.16, 8, 8.08, 178.2], ["active"] * 8,
            sco=["active", "idle", "pending", "active", "pending", "active"],
            bridge_ready=True,
        )
        self.assertEqual(events, ["dial_started", "dialing", "answered", "sco", "time_limit"])
        self.phone.interface.return_value.Activate.assert_not_called()

    def test_switching_between_idle_and_pending_does_not_extend_recovery(self):
        with self.assertRaisesRegex(RuntimeError, "sco_unavailable"):
            self.replay([0, .1, 2, 2.3, 2.5], ["active"] * 5,
                        sco=["active", "pending", "idle", "pending"])
        self.assertEqual(self.phone.gateway.call_count, 4)
        self.phone.interface.return_value.Activate.assert_not_called()
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)

    def test_sco_startup_keeps_the_original_five_second_limit(self):
        with self.assertRaisesRegex(RuntimeError, "sco_unavailable"):
            self.replay([0, .1, 5.2], ["active"] * 3, sco=["pending", "pending"])
        self.assertEqual(self.phone.gateway.call_count, 2)
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)

    def test_sco_recovery_does_not_ignore_unknown_transport_states(self):
        with self.assertRaisesRegex(RuntimeError, "sco_unavailable"):
            self.replay([0, .1, .2], ["active"] * 3, sco=["active", "unknown"])
        self.assertEqual(self.phone.gateway.call_count, 2)
        self.phone.interface.return_value.Hangup.assert_called_once_with(timeout=2)

    def test_sco_recovery_does_not_extend_the_call_limit(self):
        events = self.replay([0, 1, 178.9, 179], ["active"] * 4,
                             sco=["active", "pending"])
        self.assertEqual(events[-1], "time_limit")


if __name__ == "__main__":
    unittest.main()
