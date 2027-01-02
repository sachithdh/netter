"""Billing and forecasting based on measured local-calendar traffic."""

from collections import defaultdict
from datetime import datetime
from statistics import fmean

from analytics_time import DAY, midnight, windows


METHODS = {"cycle": "Current billing cycle average", "moving": "Seven-day moving average",
           "weekday": "Historical weekday average"}


def minute_lookup(ranges):
    lookup = set()
    for start, end in windows(ranges):
        lookup.update(range(start, end))
    return lookup


def eligible_seconds(day, zone, minutes, cutoff):
    first = midnight(day, zone)
    last = min(cutoff, midnight(day + DAY, zone))
    if last <= first:
        return 0
    if len(minutes) == 1440:
        return last - first
    if midnight(day + DAY, zone) - first == 86400:
        return sum(max(0, min(60, last - first - minute * 60)) for minute in minutes)
    # Date-based windows follow the wall clock, including repeated DST minutes.
    return sum(min(60, last - stamp) for stamp in range(first, last, 60)
               if (local := datetime.fromtimestamp(stamp, zone)).hour * 60 + local.minute in minutes)


def forecast_rates(method, recent_days, day, elapsed, consumed, coverage):
    recent_week = [recent_days.get(day - offset * DAY) for offset in range(1, 8)]
    weekdays = defaultdict(list)
    for date, value in recent_days.items():
        if day - 56 * DAY <= date < day:
            weekdays[date.weekday()].append(value)
    available = {}
    if elapsed >= 1 and coverage is not None and coverage >= .8:
        rate = consumed / elapsed
        available["cycle"] = lambda _date: rate
    if all(value is not None for value in recent_week):
        rate = fmean(recent_week)
        available["moving"] = lambda _date: rate
    if all(len(weekdays[index]) >= 2 for index in range(7)):
        rates = {index: fmean(values) for index, values in weekdays.items()}
        available["weekday"] = lambda date: rates[date.weekday()]
    used = next((key for key in dict.fromkeys((method, "cycle", "moving", "weekday")) if key in available), None)
    return used, available.get(used)


def quota_report(rows, options, settings):
    zone, now = options["zone"], options["now"]
    first, last = options["cycle"]
    start, end = midnight(first, zone), midnight(last, zone)
    local = datetime.fromtimestamp(now, zone)
    today = local.date()
    today_start, tomorrow_start = midnight(today, zone), midnight(today + DAY, zone)
    fraction = (now - today_start) / (tomorrow_start - today_start)
    elapsed = (today - first).days + fraction
    duration = (last - first).days
    remaining_days = duration - elapsed
    cycle_seconds = max(0, now - start)
    allowed = [
        ("Overall", settings["monthlyGB"] + settings["extraGB"], None),
        ("Daytime", settings["dayGB"] + settings["dayExtraGB"], minute_lookup(settings["dayWindows"])),
        ("Nighttime", settings["nightGB"] + settings["nightExtraGB"], minute_lookup(settings["nightWindows"])),
    ]
    unlimited = minute_lookup(settings["unlimitedWindows"])
    tiers = [(name, round(allowance * 1e9), (lookup if lookup is not None else set(range(1440))) - unlimited)
             for name, allowance, lookup in allowed if allowance]
    result = {"start": start, "end": end, "elapsed": elapsed, "daysRemaining": remaining_days,
              "tiers": [], "currency": settings["currency"]}
    if not tiers:
        return result
    daily = defaultdict(lambda: [0] * len(tiers))
    coverage = defaultdict(float)
    meter_coverage = [defaultdict(float) for _ in tiers]
    cycle_usage = [0] * len(tiers)
    exhausted_at = [None] * len(tiers)
    unlimited_bytes = 0
    for stamp, rx, tx, seconds, *_ in rows:
        date_time = datetime.fromtimestamp(stamp, zone)
        date = date_time.date()
        minute = date_time.hour * 60 + date_time.minute
        coverage[date] += seconds
        if minute in unlimited:
            if first <= date <= today:
                unlimited_bytes += rx + tx
            continue
        for index, (_, allowance, lookup) in enumerate(tiers):
            if minute in lookup:
                daily[date][index] += rx + tx
                meter_coverage[index][date] += seconds
                if first <= date <= today:
                    cycle_usage[index] += rx + tx
                    if exhausted_at[index] is None and cycle_usage[index] >= allowance:
                        exhausted_at[index] = stamp
    observed = sum(seconds for day, seconds in coverage.items() if first <= day <= today)
    ratio = min(1, observed / cycle_seconds) if cycle_seconds else None
    result["coverage"] = ratio
    result["unlimitedBytes"] = unlimited_bytes if observed and unlimited else None
    for index, (name, allowance, eligible) in enumerate(tiers):
        meter_times = meter_coverage[index]
        expected = {day: eligible_seconds(day, zone, eligible, now) for day in coverage}
        recent_days = {day: daily[day][index] for day, seconds in meter_times.items()
                       if day < today and expected[day] and seconds >= .8 * expected[day]}
        cycle_expected = 0
        for offset in range((today - first).days + 1):
            day = first + offset * DAY
            if day not in expected:
                expected[day] = eligible_seconds(day, zone, eligible, now)
            cycle_expected += expected[day]
        cycle_observed = sum(seconds for day, seconds in meter_times.items() if first <= day <= today)
        meter_ratio = min(1, cycle_observed / cycle_expected) if cycle_expected else None
        tier_observed = cycle_observed > 0 or (not eligible and observed > 0)
        consumed = 0
        exhausted = exhausted_at[index]
        points = []
        for offset in range((today - first).days + 1):
            day = first + offset * DAY
            consumed += daily[day][index]
            stamp = min(now, midnight(day + DAY, zone))
            points.append([stamp, consumed if meter_times.get(day) or not expected[day] else None])
        method, rate = forecast_rates(settings["forecast"], recent_days, today,
                                      elapsed, consumed, meter_ratio) if tier_observed else (None, None)
        predicted = [[now, consumed]]
        projection = consumed if rate else None
        if rate:
            for offset in range((last - today).days):
                day = today + offset * DAY
                interval_start = now if offset == 0 else midnight(day, zone)
                interval_end = midnight(day + DAY, zone)
                expected = rate(day) * (1 - fraction if offset == 0 else 1)
                if exhausted is None and expected and projection + expected >= allowance:
                    exhausted = interval_start + (interval_end - interval_start) * (allowance - projection) / expected
                projection += expected
                predicted.append([interval_end, projection])
        remaining = allowance - consumed if tier_observed else None
        used = consumed / allowance * 100 if tier_observed else None
        warnings = []
        reached = [threshold for threshold in settings["warnings"] if used is not None and used >= threshold]
        if reached:
            warnings.append(["critical" if used >= 100 else "warning",
                             f"{used:.1f}% used ({reached[-1]:g}% threshold)."])
        if projection is not None and projection > allowance and consumed < allowance:
            warnings.append(["warning", "Forecast exceeds the allowance before the cycle ends."])
        result["tiers"].append({
            "name": name, "allowance": allowance, "consumed": consumed if tier_observed else None,
            "coverage": meter_ratio,
            "remaining": remaining, "used": used, "average": consumed / elapsed if elapsed and tier_observed else None,
            "recommended": max(0, remaining) / remaining_days if remaining is not None and remaining_days else None,
            "projected": projection, "exhaustion": exhausted, "method": METHODS.get(method),
            "exhaustionDays": max(0, (exhausted - now) / 86400) if exhausted is not None else None,
            "extraCost": max(0, projection - allowance) / 1e9 * settings["cost"] if projection is not None else None,
            "actual": [[start, 0], *points] if tier_observed else [], "predicted": predicted if rate else [],
            "warnings": warnings,
        })
    return result
