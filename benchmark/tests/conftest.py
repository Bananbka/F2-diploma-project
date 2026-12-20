"""Make `bench`, the report modules and run.py importable from the tests."""

import sys
from pathlib import Path

BENCH = Path(__file__).resolve().parents[1]
for p in (BENCH, BENCH / "report"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))
