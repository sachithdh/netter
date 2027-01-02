"""Calendar boundaries and input validation for local analytics."""

import calendar
from datetime import date, datetime, timedelta
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


DAY = timedelta(days=1)
MINUTE = 60
PRESETS = ("today", "yesterday", "24h", "7d", "30d", "week", "last-week",
           "month", "last-month", "year", "billing", "custom")
INTERVALS = ("auto", "hourly", "daily", "weekly", "monthly")
WEEKDAYS = ("Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday")
DEFAULT_SETTINGS = {
    "billingDay": 1, "monthlyGB": 0, "dayGB": 0, "nightGB": 0,
    "extraGB": 0, "dayExtraGB": 0, "nightExtraGB": 0,
    "dayWindows": "06:00–00:00", "nightWindows": "00:00–06:00", "unlimitedWindows": "",
    "periods": [{"name": name, "window": window} for name, window in
                zip(("Morning", "Afternoon", "Evening", "Night"),
                    ("06:00–12:00", "12:00–18:00", "18:00–00:00", "00:00–06:00"))],
    "cost": 0, "currency": "LKR", "warnings": [50, 75, 90, 95, 100],
    "forecast": "cycle", "maxDown": 0, "maxUp": 0, "activeKbps": 1, "highMbps": 10,
}


def windows(value):
    """Return local minute ranges, splitting overnight windows at midnight."""
    if not isinstance(value, str) or len(value) > 256:
        raise ValueError("Enter time windows as HH:MM–HH:MM, separated by commas.")
    intervals = []
    for window in value.split(",") if value.strip() else ():
        match = re.fullmatch(r"\s*([01]\d|2[0-3]):([0-5]\d)\s*[-–]\s*([01]\d|2[0-3]):([0-5]\d)\s*", window)
        if not match:
            raise ValueError("Enter time windows as HH:MM–HH:MM, separated by commas.")
        h, m, end_h, end_m = map(int, match.groups())
        start, end = h * 60 + m, end_h * 60 + end_m
        if start == end:
            raise ValueError("A time window must have different start and end times.")
        intervals.extend([(start, end)] if start < end else [(start, 1440), (0, end)])
    return [(start, end) for start, end in intervals if start < end]


def check_overlap(intervals):
    spans = sorted(intervals)
    if any(left[1] > right[0] for left, right in zip(spans, spans[1:])):
        raise ValueError("Time windows in the same group must not overlap.")


def validate_settings(payload, current=None):
    if not isinstance(payload, dict) or payload.keys() - DEFAULT_SETTINGS.keys():
        raise ValueError("Unknown analytics setting.")
    settings = (current or DEFAULT_SETTINGS) | payload
    for key in ("monthlyGB", "dayGB", "nightGB", "extraGB", "dayExtraGB", "nightExtraGB",
                "cost", "maxDown", "maxUp", "activeKbps", "highMbps"):
        value = settings[key]
        if type(value) not in (int, float) or not 0 <= value <= 1_000_000_000:
            raise ValueError(f"{key} must be a number between 0 and 1,000,000,000.")
    for key in ("monthlyGB", "dayGB", "nightGB", "extraGB", "dayExtraGB", "nightExtraGB"):
        if 0 < settings[key] < 1e-9:
            raise ValueError(f"{key} must be zero or at least one byte.")
    if (type(settings["billingDay"]) is not int or not 1 <= settings["billingDay"] <= 31):
        raise ValueError("Billing cycle start must be a day from 1 to 31.")
    if not settings["activeKbps"] or settings["highMbps"] * 1000 < settings["activeKbps"]:
        raise ValueError("Use a positive activity threshold and a high-bandwidth threshold at least as large.")
    if not isinstance(settings["currency"], str) or not re.fullmatch(r"[A-Z]{3}", settings["currency"]):
        raise ValueError("Use a three-letter uppercase currency code.")
    if settings["forecast"] not in ("cycle", "moving", "weekday"):
        raise ValueError("Choose a supported forecasting method.")
    alerts = settings["warnings"]
    if not isinstance(alerts, list) or len(alerts) > 20 or any(
            type(value) not in (int, float) or not 0 < value <= 100 for value in alerts):
        raise ValueError("Warning thresholds must be percentages above 0 and at most 100.")
    settings["warnings"] = sorted(set(alerts))
    day = windows(settings["dayWindows"])
    night = windows(settings["nightWindows"])
    unlimited = windows(settings["unlimitedWindows"])
    check_overlap(day + night)
    check_overlap(unlimited)
    if ((settings["dayGB"] or settings["dayExtraGB"]) and not day or
            (settings["nightGB"] or settings["nightExtraGB"]) and not night):
        raise ValueError("Each configured tier needs at least one time window.")
    periods = settings["periods"]
    if not isinstance(periods, list) or not 1 <= len(periods) <= 12:
        raise ValueError("Configure between 1 and 12 usage periods.")
    spans = []
    names = set()
    for period in periods:
        if not isinstance(period, dict) or period.keys() != {"name", "window"}:
            raise ValueError("Each usage period needs a name and a time window.")
        name = period["name"]
        if not isinstance(name, str) or not name.strip() or len(name) > 40 or name in names:
            raise ValueError("Usage period names must be unique and 1–40 characters long.")
        names.add(name)
        parts = windows(period["window"])
        if not parts:
            raise ValueError("Each usage period needs a time window.")
        spans.extend(parts)
    check_overlap(spans)
    return settings


def month_shift(day, offset, billing=1):
    month_index = day.year * 12 + day.month - 1 + offset
    year, month = divmod(month_index, 12)
    month += 1
    return date(year, month, min(billing, calendar.monthrange(year, month)[1]))


def midnight(day, zone):
    return int(datetime.combine(day, datetime.min.time(), zone).timestamp())


def billing_days(day, billing):
    start = month_shift(day, 0, billing)
    if day < start:
        start = month_shift(day, -1, billing)
    return start, month_shift(start, 1, billing)


def to_stamp(value, zone):
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            return midnight(date.fromisoformat(value), zone)
        if re.fullmatch(r"\d{1,11}", value):
            return int(value)
    except ValueError:
        pass
    raise ValueError("Use a local date (YYYY-MM-DD) or Unix seconds for start and end.")


def elapsed_previous(start, end, prior_start, prior_end):
    return prior_start, min(prior_end, prior_start + end - start)


def query_options(params, settings, now):
    allowed = {"preset", "start", "end", "interval", "interface", "application",
               "direction", "timezone", "comparison", "tab"}
    if params.keys() - allowed or any(len(values) != 1 or len(values[0]) > 255 for values in params.values()):
        raise ValueError("Unknown, duplicate or oversized analytics filter.")
    options = {key: values[0] for key, values in params.items()}
    zone_name = options.get("timezone", "UTC")
    try:
        zone = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError("Choose a valid IANA time zone.") from None
    preset, interval = options.get("preset", "7d"), options.get("interval", "auto")
    direction, comparison = options.get("direction", "both"), options.get("comparison", "1")
    tab = options.get("tab", "overview")
    if (preset not in PRESETS or interval not in INTERVALS or direction not in ("both", "download", "upload")
            or comparison not in ("0", "1") or tab not in
            ("overview", "patterns", "applications", "bandwidth", "quota", "advanced")):
        raise ValueError("Unsupported analytics filter.")
    interface, application = options.get("interface", ""), options.get("application", "")
    day = datetime.fromtimestamp(now, zone).date()
    week = day - day.weekday() * DAY
    month = day.replace(day=1)
    year = day.replace(month=1, day=1)
    billing = settings["billingDay"]
    cycle, cycle_end = billing_days(day, billing)
    calendar_ranges = {
        "today": (day, day + DAY, day - DAY),
        "yesterday": (day - DAY, day, day - 2 * DAY),
        "week": (week, week + 7 * DAY, week - 7 * DAY),
        "last-week": (week - 7 * DAY, week, week - 14 * DAY),
        "month": (month, month_shift(month, 1), month_shift(month, -1)),
        "last-month": (month_shift(month, -1), month, month_shift(month, -2)),
        "year": (year, year.replace(year=year.year + 1), year.replace(year=year.year - 1)),
        "billing": (cycle, cycle_end, month_shift(cycle, -1, billing)),
    }
    if preset == "custom" or "start" in options or "end" in options:
        if not options.get("start") or not options.get("end"):
            raise ValueError("Choose both start and end dates.")
        start = to_stamp(options["start"], zone)
        end = min(now, to_stamp(options["end"], zone))
        previous = (start - (end - start), start)
    elif preset in calendar_ranges:
        first, last, prior = calendar_ranges[preset]
        start, end = midnight(first, zone), min(now, midnight(last, zone))
        previous = elapsed_previous(start, end, midnight(prior, zone), start)
    else:
        duration = {"24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400}[preset]
        start, end = now - duration, now
        previous = (start - duration, start)
    if not 0 <= start <= end or end - start > 370 * 86400:
        raise ValueError("Choose an ordered range of up to 370 days ending by today.")
    if interval == "auto":
        interval = ("hourly" if end - start <= 3 * 86400 else "daily" if end - start <= 94 * 86400
                    else "weekly" if end - start <= 190 * 86400 else "monthly")
    return {"start": start, "end": end, "previous": previous if comparison == "1" else None,
            "interval": interval, "direction": direction, "zone": zone, "tab": tab,
            "interface": interface, "application": application, "now": now,
            "cycle": (cycle, cycle_end), "ranges": calendar_ranges}


def floor_hour(stamp, zone):
    local = datetime.fromtimestamp(stamp, zone)
    offset = int(local.utcoffset().total_seconds())
    return (stamp + offset) // 3600 * 3600 - offset


def bucket_start(stamp, interval, zone):
    if interval == "hourly":
        return floor_hour(stamp, zone)
    day = datetime.fromtimestamp(stamp, zone).date()
    if interval == "weekly":
        day -= day.weekday() * DAY
    elif interval == "monthly":
        day = day.replace(day=1)
    return midnight(day, zone)


def percent_change(current, previous):
    if current is None or previous is None:
        return None
    return (current - previous) / previous * 100 if previous else (0 if not current else None)
