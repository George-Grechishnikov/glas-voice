"""Check real local profiles in memory. Never change a file or load the model."""
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("worker", Path(__file__).with_name("omnivoice.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


@unittest.skipUnless(all(p.is_file() for p in (worker.PRIVATE / "profile.json",
                                              worker.PRIVATE / "eva" / "profile.json")),
                     "Both private local profiles are needed")
class LocalProfiles(unittest.TestCase):
    def test_selects_only_own_reference(self):
        female = worker.load_profile("eva")
        male = worker.load_profile("omni")
        self.assertEqual(female[2], worker.PRIVATE / "eva" / "reference.wav")
        self.assertNotEqual(female[2], male[2])
        self.assertNotEqual(female[1]["sha256"], male[1]["sha256"])
        with patch.object(Path, "read_text", return_value=json.dumps(male[1])):
            with self.assertRaises(SystemExit):
                worker.load_profile("eva")

    def test_local_trial_only(self):
        original = worker.load_profile("eva")[1]
        for change in (dict(local_audition_only=False), dict(transcript=" "), dict(botName="Глас")):
            with patch.object(Path, "read_text", return_value=json.dumps({**original, **change})):
                with self.assertRaises(SystemExit):
                    worker.load_profile("eva")

    def test_no_fallback_if_reference_changes_or_is_missing(self):
        source = worker.load_profile("eva")[2]
        private_file = worker.private_file
        with patch.object(worker, "private_file", side_effect=lambda p: p != source and private_file(p)):
            with self.assertRaises(SystemExit):
                worker.load_profile("eva")
        with patch.object(Path, "read_bytes", return_value=source.read_bytes()[:-1]):
            with self.assertRaises(SystemExit):
                worker.load_profile("eva")
        is_file = Path.is_file
        with patch.object(Path, "is_file", lambda p: p != source and is_file(p)):
            with self.assertRaises(SystemExit):
                worker.load_profile("eva")
        self.assertEqual(worker.load_profile("omni")[0], worker.PRIVATE)


if __name__ == "__main__":
    unittest.main()
