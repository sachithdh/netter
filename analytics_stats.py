"""Statistics derived from Netter's byte counters and measured intervals."""

from collections import defaultdict
from datetime import datetime, timedelta
import math
from statistics import fmean, median, pstdev

from analytics_time import DAY, WEEKDAYS, bucket_start, midnight, month_shift, percent_change, windows


def total(row):
    return row[1] + row[2]


def aggregate(rows, interval, zone):
    groups = {}
    for stamp, rx, tx, seconds, peak_rx, peak_tx in rows:
        key = bucket_start(stamp, interval, zone)
        value = groups.setdefault(key, [key, 0, 0, 0, None, None])
        value[1] += rx
        value[2] += tx
        value[3] += seconds
        for index, peak in ((4, peak_rx), (5, peak_tx)):
            if peak is not None and (value[index] is None or peak > value[index]):
                value[index] = peak
    return list(groups.values())


def series(rows, interval, zone, start, end):
    groups = {row[0]: row for row in aggregate(rows, interval, zone)}
    stamp = bucket_start(start, interval, zone)
    while stamp < end and end > start:
        groups.setdefault(stamp, [stamp, None, None, 0, None, None])
        if interval == "hourly":
            stamp += 3600
        else:
            day = datetime.fromtimestamp(stamp, zone).date()
            if interval == "monthly":
                day = month_shift(day, 1)
            else:
                day += timedelta(days=7 if interval == "weekly" else 1)
            stamp = midnight(day, zone)
    return [row for _, row in sorted(groups.items())]


def summary(rows, zone):
    if not rows:
        return {"rx": None, "tx": None, "total": None, "averageDay": None, "peakHour": None,
                "peakDay": None, "peakRx": None, "peakTx": None, "observed": 0}
    days = aggregate(rows, "daily", zone)
    hours = aggregate(rows, "hourly", zone)
    return {
        "rx": sum(row[1] for row in days), "tx": sum(row[2] for row in days),
        "total": sum(map(total, days)), "averageDay": fmean(map(total, days)),
        "peakHour": max(hours, key=total), "peakDay": max(days, key=total),
        "peakRx": max((row[4] for row in days if row[4] is not None), default=None),
        "peakTx": max((row[5] for row in days if row[5] is not None), default=None),
        "observed": sum(row[3] for row in days),
    }


def pattern_group(rows):
    return {"rx": sum(row[1] for row in rows), "tx": sum(row[2] for row in rows),
            "count": len(rows), "average": fmean(map(total, rows)) if rows else None}


def variance_bounds(groups):
    present = [index for index, entry in enumerate(groups) if entry["count"]]
    return ([max(present, key=lambda i: groups[i]["average"]),
             min(present, key=lambda i: groups[i]["average"])] if present else [None, None])


def usage_patterns(rows, zone, settings):
    days = aggregate(rows, "daily", zone)
    hours = aggregate(rows, "hourly", zone)
    grouped_hours = [[[] for _ in range(24)] for _ in range(7)]
    grouped_days = [[] for _ in range(7)]
    for row in hours:
        local = datetime.fromtimestamp(row[0], zone)
        grouped_hours[local.weekday()][local.hour].append(row)
    for row in days:
        grouped_days[datetime.fromtimestamp(row[0], zone).weekday()].append(row)
    heatmap = [[pattern_group(group) for group in day] for day in grouped_hours]
    hourly = [pattern_group([row for day in column for row in day]) for column in zip(*grouped_hours)]
    weekdays = [pattern_group(group) for group in grouped_days]
    work = pattern_group([row for group in grouped_days[:5] for row in group])
    weekend = pattern_group([row for group in grouped_days[5:] for row in group])
    periods = settings["periods"]
    period_values = [[period["name"], 0, 0] for period in periods] + [["Other times", 0, 0]]
    lookup = [len(periods)] * 1440
    for index, period in enumerate(periods):
        for first, last in windows(period["window"]):
            lookup[first:last] = [index] * (last - first)
    for stamp, rx, tx, *_ in rows:
        local = datetime.fromtimestamp(stamp, zone)
        index = lookup[local.hour * 60 + local.minute]
        period_values[index][1] += rx
        period_values[index][2] += tx
    values = list(map(total, days))
    peak_hour, low_hour = variance_bounds(hourly)
    peak_weekday, low_weekday = variance_bounds(weekdays)
    return {
        "heatmap": heatmap, "hourly": hourly, "weekdays": weekdays,
        "work": work, "weekend": weekend, "weekendChange": percent_change(weekend["average"], work["average"]),
        "periods": period_values if rows else [], "days": days, "peakHour": peak_hour, "lowHour": low_hour,
        "peakWeekday": peak_weekday, "lowWeekday": low_weekday,
        "peakDay": max(days, key=total, default=None), "lowDay": min(days, key=total, default=None),
        "averageDay": fmean(values) if values else None, "medianDay": median(values) if values else None,
        "stdDay": pstdev(values) if values else None,
        "averageHour": fmean(map(total, hours)) if hours else None,
        "hourShare": ((hourly[peak_hour]["rx"] + hourly[peak_hour]["tx"]) / sum(values) * 100
                      if values and sum(values) else None),
    }


def weighted_percentile(points, percentile):
    if not points:
        return None
    threshold = sum(weight for _, weight in points) * percentile
    cumulative = 0
    for value, weight in sorted(points):
        cumulative += weight
        if cumulative >= threshold:
            return value
    return value


def measured_activity(samples, settings, zone):
    idle = active = run = longest = high_events = sessions = 0
    longest_at = previous = None
    was_high = False
    daily = defaultdict(float)
    active_threshold = settings["activeKbps"] * 1000
    high_threshold = settings["highMbps"] * 1_000_000
    for stamp, seconds, rx, tx in samples:
        if previous is None or abs(stamp - seconds - previous) > .75:
            run = 0
            was_high = False
        bits = (rx + tx) * 8 / seconds
        if bits >= active_threshold:
            sessions += run == 0
            active += seconds
            run += seconds
            local = datetime.fromtimestamp(stamp, zone)
            boundary = midnight(local.date(), zone)
            before = min(seconds, max(0, boundary - (stamp - seconds)))
            daily[local.date()] += seconds - before
            if before:
                daily[local.date() - timedelta(days=1)] += before
            if run > longest:
                longest, longest_at = run, stamp - run
        else:
            idle += seconds
            run = 0
            daily.setdefault(datetime.fromtimestamp(stamp, zone).date(), 0)
        high = bits >= high_threshold
        high_events += high and not was_high
        was_high, previous = high, stamp
    return {"active": active, "idle": idle, "longest": longest, "longestAt": longest_at,
            "sessions": sessions, "highEvents": high_events, "averageSession": active / sessions if sessions else None,
            "averageActiveDay": fmean(daily.values()) if daily else None}


def bandwidth(samples, minute_rows, settings, zone, direction="both"):
    activity = measured_activity(samples, settings, zone) if samples else None
    sample_start = samples[0][0] - samples[0][1] if samples else None
    sample_end = samples[-1][0] if samples else None
    coverage = sum(row[1] for row in samples)
    span = sum(row[3] for row in minute_rows)
    sample_averages = [sum(row[index] for row in samples) * 8 / coverage if coverage else None for index in (2, 3)]
    averages = ([sum(row[index] for row in minute_rows) * 8 / span for index in (1, 2)]
                if span else sample_averages)
    peaks = [max((row[index] * 8 for row in minute_rows if row[index] is not None), default=None)
             for index in (4, 5)]
    sampled = [[], []]
    utilization = []
    caps = [settings["maxDown"] * 1_000_000, settings["maxUp"] * 1_000_000]
    directions = ([0, 1] if direction == "both" else [0] if direction == "download" else [1])
    max_observed = 0
    speeds = []
    timeline = {}
    step = max(1, math.ceil((sample_end - sample_start) / 600)) if samples else 1
    for stamp, seconds, rx, tx in samples:
        rates = (rx * 8 / seconds, tx * 8 / seconds)
        for index, speed in enumerate(rates):
            sampled[index].append((speed, seconds))
        if any(caps[index] for index in directions):
            utilization.append((max(rates[index] / caps[index] * 100
                                    for index in directions if caps[index]), seconds))
        max_observed = max(max_observed, sum(rates))
        speeds.append((sum(rates), seconds))
        key = int((stamp - sample_start) / step)
        value = timeline.setdefault(key, [stamp, 0, 0, 0, 0, 0])
        value[1] += rx
        value[2] += tx
        value[3] += seconds
        value[4] = max(value[4], rates[0])
        value[5] = max(value[5], rates[1])
    for index in directions:
        if sampled[index]:
            peaks[index] = max(peaks[index] or 0, max(speed for speed, _ in sampled[index]))
    cutoffs = ([0, .1, .25, .5, 1, 2, 5] if max_observed < 5e6 else [0, 1, 5, 10, 25, 50, 100])
    histogram = [[left, right, 0] for left, right in zip(cutoffs, cutoffs[1:] + [None])]
    for speed, seconds in speeds:
        index = next(i for i, (_, right, _) in enumerate(histogram) if right is None or speed < right * 1e6)
        histogram[index][2] += seconds
    historical = aggregate(minute_rows, "hourly", zone)
    history_step = 3600
    if len(historical) > 600:
        history_step = 90000
        historical = aggregate(historical, "daily", zone)
    historical_timeline = [[stamp, rx * 8 / span, tx * 8 / span,
                            peak_rx * 8 if peak_rx is not None else None,
                            peak_tx * 8 if peak_tx is not None else None]
                           for stamp, rx, tx, span, peak_rx, peak_tx in historical if span]
    return {
        "historical": historical_timeline,
        "historyStep": history_step,
        "average": [value if index in directions else None for index, value in enumerate(averages)],
        "peak": [value if index in directions else None for index, value in enumerate(peaks)],
        "median": [weighted_percentile(points, .5) if index in directions else None
                   for index, points in enumerate(sampled)],
        "p95": [weighted_percentile(points, .95) if index in directions else None
                for index, points in enumerate(sampled)],
        "sampleAverage": sample_averages,
        "sampleStart": sample_start, "sampleEnd": sample_end, "sampleSeconds": coverage,
        "activity": activity, "histogram": histogram if samples else [],
        "utilization": {"average": sum(value * seconds for value, seconds in utilization) / coverage,
                        "max": max(value for value, _ in utilization),
                        "above": [sum(seconds for value, seconds in utilization if value >= limit)
                                  for limit in (80, 90, 95)]} if utilization else None,
        "timeline": [[stamp, rx * 8 / seconds, tx * 8 / seconds, peak_rx, peak_tx]
                     for stamp, rx, tx, seconds, peak_rx, peak_tx in timeline.values()],
        "step": step,
    }


def anomaly_baseline(values):
    center = median(values)
    deviation = median(abs(value - center) for value in values)
    return center, 1.4826 * deviation


def detect_anomalies(metric, observations, minimum, affected):
    """Compare each observation with earlier comparable observations only."""
    history = defaultdict(list)
    anomalies = []
    cooldown = -math.inf
    for stamp, group, value in observations:
        baseline = history[group][-28:]
        if len(baseline) >= 7 and stamp - cooldown >= 6 * 3600:
            expected, dispersion = anomaly_baseline(baseline)
            excess = value - expected
            if excess >= max(minimum, 4 * dispersion, .6 * expected):
                severity = "critical" if excess >= max(4 * minimum, 2 * expected, 8 * dispersion) else "warning"
                anomalies.append({"stamp": stamp, "type": metric, "affected": affected, "observed": value,
                                  "expected": expected, "change": percent_change(value, expected),
                                  "severity": severity,
                                  "explanation": f"Above the median of {len(baseline)} comparable prior observations."})
                cooldown = stamp
        history[group].append(value)
    return anomalies


def usage_anomalies(rows, zone, end, affected, max_down=0, max_up=0):
    days = []
    for stamp, rx, tx, seconds, *_ in aggregate(rows, "daily", zone):
        day = datetime.fromtimestamp(stamp, zone).date()
        next_day = midnight(day + DAY, zone)
        if next_day <= end and seconds >= .8 * (next_day - stamp):
            days.append((stamp, "weekday" if day.weekday() < 5 else "weekend", rx + tx))
    qualified = [row for row in aggregate(rows, "hourly", zone)
                 if row[0] + 3600 <= end and row[3] >= 2700]
    hours = [(row[0], datetime.fromtimestamp(row[0], zone).hour, row[2]) for row in qualified]
    night = [(row[0], 0, total(row)) for row in qualified
             if datetime.fromtimestamp(row[0], zone).hour < 6]
    shifts = [(row[0], datetime.fromtimestamp(row[0], zone).hour, total(row)) for row in qualified]
    results = (detect_anomalies("High daily usage", days, 100e6, affected)
               + detect_anomalies("Upload spike", hours, 25e6, affected)
               + detect_anomalies("High nighttime usage", night, 50e6, affected)
               + detect_anomalies("Hourly usage shift", shifts, 75e6, affected))
    saturation = []
    if max_down or max_up:
        for stamp, rx, tx, seconds, *_ in qualified:
            ratio = max(rx * 8 / seconds / (max_down * 1e6) if max_down else 0,
                        tx * 8 / seconds / (max_up * 1e6) if max_up else 0)
            if ratio >= .95:
                saturation.append((stamp, datetime.fromtimestamp(stamp, zone).hour, ratio * 100))
            else:
                saturation.append((stamp, datetime.fromtimestamp(stamp, zone).hour, 0))
    return results + [anomaly | {"unit": "percent"} for anomaly in
                      detect_anomalies("Unusual sustained saturation", saturation, 20, affected)
                      if anomaly["observed"] >= 95]


def insights(patterns, current, previous, applications, quota):
    results = []
    change = percent_change(current["total"], previous["total"]) if previous else None
    if change is not None and abs(change) >= 10:
        results.append(["warning" if change > 0 else "positive",
                        f"Usage is {abs(change):.0f}% {'higher' if change > 0 else 'lower'} than the previous period."])
    upload = percent_change(current["tx"], previous["tx"]) if previous else None
    if upload is not None and upload >= 25 and current["tx"] - previous["tx"] >= 10e6:
        results.append(["warning", f"Uploaded data increased by {upload:.0f}% from the previous period."])
    day = patterns["peakWeekday"]
    if day is not None and sum(entry["count"] > 0 for entry in patterns["weekdays"]) >= 2:
        results.append(["informational", f"{WEEKDAYS[day]} had the highest average observed usage."])
    hour = patterns["peakHour"]
    if patterns["hourShare"] and sum(entry["count"] > 0 for entry in patterns["hourly"]) >= 2:
        results.append(["informational", f"The {hour:02d}:00 hour accounted for {patterns['hourShare']:.0f}% of observed data."])
    weekend = patterns["weekendChange"]
    if weekend is not None and abs(weekend) >= 10:
        results.append(["informational", f"Weekend daily usage averaged {abs(weekend):.0f}% "
                        f"{'more' if weekend > 0 else 'less'} than weekday usage."])
    if applications:
        app = applications[0]
        if app["share"] is not None:
            results.append(["informational", f"{app['name']} accounted for {app['share']:.0f}% of observed application payload."])
    for tier in quota.get("tiers", []) if quota else []:
        for level, message in tier["warnings"]:
            results.append([level, f"{tier['name']} quota: {message}"])
    return results
