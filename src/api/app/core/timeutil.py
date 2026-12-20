"""Timezone handling for everything the API serialises.

Motor returns naive datetimes (the driver is not `tz_aware`), but every value stored is UTC. Left
naive, Pydantic emits an ISO string with no offset, which a browser parses as *local* time — so a
message loaded from the server drifted by the user's UTC offset while one just sent (built with an
aware `datetime.now(timezone.utc)`) did not. Storage is left untouched; the wire format says UTC.
"""
from datetime import datetime, timezone
from typing import Annotated, Any

from pydantic import AfterValidator


def ensure_utc(value: datetime | None) -> datetime | None:
    """Naive means UTC (that is how it is stored); aware values are converted to UTC."""
    if value is None:
        return None
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def make_utc_aware(value: Any) -> Any:
    """Recursively mark every naive datetime in a raw Mongo document (dict/list) as UTC."""
    if isinstance(value, datetime):
        return ensure_utc(value)
    if isinstance(value, dict):
        return {k: make_utc_aware(v) for k, v in value.items()}
    if isinstance(value, list):
        return [make_utc_aware(v) for v in value]
    return value


# A datetime field that always serialises as UTC with an explicit offset ("...Z").
UtcDatetime = Annotated[datetime, AfterValidator(ensure_utc)]
