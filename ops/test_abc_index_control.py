import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import abc_index_control as control


class AdaptiveTest(unittest.TestCase):
    def test_pressure(self):
        healthy = dict(idle=60, web=2, ram=430, memory=0, io=0, wait=1, ms=12)
        self.assertEqual(control.desired(**healthy), 90)
        for expected, cases in [
            (60, dict(idle=25, web=10, ram=250, memory=1.5, io=3, wait=7, ms=100)),
            (30, dict(idle=5, web=30, ram=150, memory=3, io=7, wait=16, ms=220)),
            (0, dict(ram=80, memory=6, io=14, ms=800)),
        ]:
            for key, value in cases.items():
                with self.subTest(metric=key, expected=expected):
                    self.assertEqual(control.desired(**{**healthy, key: value}), expected)

    def test_gradual_recovery_and_immediate_decrease(self):
        p = control.Policy()
        targets = [90, 90, 90, 30, 90, 60, 30, 90, 90, 90, 90, 90, 90]
        self.assertEqual([p.step(x, i * 5) for i, x in enumerate(targets)],
                         [60, 60, 90, 30, 30, 30, 30, 30, 30, 60, 60, 60, 90])

    def test_bounded_pause(self):
        p = control.Policy()
        self.assertEqual([p.step(x, i * 5) for i, x in enumerate([0, 0, 0, 0, 0, 90, 90, 90])],
                         [0, 0, 0, 5, 5, 5, 5, 30])

    def test_kernel_fields(self):
        with tempfile.TemporaryDirectory() as temp:
            d = Path(temp)
            (d / "cpu.max").write_text("max 50000")
            (d / "cgroup.freeze").write_text("0")
            for limit in (30, 60, 90, 0, 5, 60):
                control.apply(limit, d)
                self.assertEqual((d / "cpu.max").read_text().split(), [str(max(limit, 5)*500), "50000"])
                self.assertEqual((d / "cgroup.freeze").read_text().strip(), str(int(not limit)))

    def test_unreachable_health(self):
        with patch.object(control.http.client.HTTPConnection, "request", side_effect=TimeoutError):
            self.assertEqual(control.health_ms(), 1000)
