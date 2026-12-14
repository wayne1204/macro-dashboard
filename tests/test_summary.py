"""Card summary tests. The fixture holds 2026 YTD rows (reference: 2026-11-25); the summary logic is
the same for any window, and the live cards use the last 1 year."""
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import fetch  # noqa: E402

FIXTURE = ROOT / "tests" / "fixtures" / "ytd-2026-11-25.json"

# key: (last, min, minDate, max, maxDate, pos, zone)
EXPECTED = {
    "VIX": (31.36, 14.21, "2026-09-22", 35.89, "2026-11-20", 79, "mid"),
    "DXY": (103.98, 96.22, "2026-01-27", 104.32, "2026-11-23", 96, "high"),
    "OIL": (82.57, 55.99, "2026-01-07", 112.95, "2026-04-06", 47, "mid"),
    "GOLD": (3508.7, 3508.7, "2026-11-25", 5318.4, "2026-01-29", 0, "low"),
    "TNX": (4.84, 3.96, "2026-02-27", 5.31, "2026-10-05", 65, "mid"),
}


class SummarySnapshot(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ytd = json.loads(FIXTURE.read_text(encoding="utf-8"))
        cls.reg = fetch.load_registry()
        cls.summary = fetch.build_summary(cls.ytd, cls.reg["dashboard"])
        cls.by_key = {c["key"]: c for c in cls.summary["indicators"]}

    def test_snapshot_with_tolerance(self):
        """Fixture's last row was intraday: allow small last/pos differences."""
        for k, (last, mn, mnd, mx, mxd, pos, zone) in EXPECTED.items():
            c = self.by_key[k]
            with self.subTest(k=k):
                self.assertLess(abs(c["last"] / last - 1), 0.015)
                self.assertLess(abs(c["max"] / mx - 1), 0.001)
                self.assertEqual(c["maxDate"], mxd)
                if k != "GOLD":  # gold's YTD low *is* the (intraday) last row
                    self.assertLess(abs(c["min"] / mn - 1), 0.001)
                    self.assertEqual(c["minDate"], mnd)
                self.assertLessEqual(abs(c["pos"] - pos), 3)
                if abs(pos - 80) > 3 and abs(pos - 20) > 3:
                    self.assertEqual(c["zone"], zone)

    def test_exact_with_reference_last_prices(self):
        """With the reference last prices substituted, pos/zone match exactly."""
        for k, (last, mn, mnd, mx, mxd, pos, zone) in EXPECTED.items():
            rows = [r for r in self.ytd[k]["rows"] if r[0] < "2026-11-25"] + [["2026-11-25", last]]
            s = fetch.summarize_rows(rows)
            with self.subTest(k=k):
                self.assertAlmostEqual(s["min"], mn, places=2)
                self.assertEqual(s["minDate"], mnd)
                self.assertAlmostEqual(s["max"], mx, places=2)
                self.assertEqual(s["pos"], pos)
                self.assertEqual(s["zone"], zone)

    def test_headline(self):
        items = [{"short_zh": n, "zone": z} for n, z in
                 [("VIX", "high"), ("美元", "high"), ("油價", "mid"), ("黃金", "low"), ("10 年期殖利率", "mid")]]
        self.assertEqual(fetch.headline(items),
                         "目前 VIX、美元 接近一年高點；黃金 接近一年低點；油價、10 年期殖利率 在一年區間中段。")
        self.assertEqual(fetch.headline([{"short_zh": "VIX", "zone": "mid"}]), "目前 VIX 在一年區間中段。")

    def test_rules(self):
        s = fetch.summarize_rows([["2026-01-02", 10], ["2026-01-05", 10]])
        self.assertEqual(s["pos"], 50)  # max == min
        self.assertEqual(fetch.zone_of(80), "high")
        self.assertEqual(fetch.zone_of(20), "low")
        self.assertEqual(fetch.zone_of(79), "mid")
        s = fetch.summarize_rows([["2026-01-02", 100], ["2026-01-05", 90], ["2026-01-06", 110], ["2026-01-07", 104.55]])
        self.assertEqual(s["chg"], 4.6)  # 4.55 rounds half up
        self.assertEqual(s["pos"], 73)
        self.assertEqual(s["firstDate"], "2026-01-02")

    def test_interpretation_and_card_fields(self):
        c = self.by_key["GOLD"]
        self.assertEqual(c["zone"], "low")
        self.assertEqual(c["interpretation_zh"], "金價接近一年低點，避險需求退潮或資金被迫賣出")
        self.assertEqual(c["zone_zh"], "接近一年低點")
        self.assertEqual(self.summary["window"], "1y")
        self.assertTrue(self.summary["updated_tw"].startswith("2026/11/2"))

    def test_parsers(self):
        payload = {"chart": {"result": [{"meta": {"gmtoffset": -18000, "regularMarketTime": 1},
                   "timestamp": [1767364200, 1767450600, 1767537000],
                   "indicators": {"quote": [{"close": [1.0, None, 3.0]}]}}], "error": None}}
        rows, meta = fetch.parse_yahoo(payload)
        self.assertEqual(rows, [["2026-01-02", 1.0], ["2026-01-04", 3.0]])
        self.assertEqual(fetch.parse_fred_csv("DATE,DGS10\n2026-01-02,4.10\n2026-01-05,.\n2026-01-06,\n"),
                         [["2026-01-02", 4.10]])
        self.assertEqual(fetch.merge_rows([["a", 1], ["b", 2]], [["b", 3], ["c", 4]]), [["a", 1], ["b", 3], ["c", 4]])


if __name__ == "__main__":
    unittest.main()
