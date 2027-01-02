"""Local analytics queries with time-bounded reports and cached responses."""

from collections import OrderedDict
from contextlib import closing
import csv
from datetime import datetime, timezone
from io import StringIO
import re
import threading
import time

import analytics_store as store
from analytics_quota import quota_report
from analytics_stats import (aggregate, bandwidth, detect_anomalies, insights, measured_activity,
                             series, summary, total, usage_anomalies, usage_patterns)
from analytics_time import DAY, elapsed_previous, midnight, percent_change, query_options


PROXIES = ("v2ray", "v2ray-core", "xray", "xray-core")
APP_FILTER = "lower(replace(name, ' (deleted)', '')) NOT IN (?, ?, ?, ?)"


def direction_rows(rows, direction):
    if direction == "both":
        return rows
    return ((stamp, rx if direction == "download" else 0, tx if direction == "upload" else 0,
             seconds, peak_rx if direction == "download" else None, peak_tx if direction == "upload" else None)
            for stamp, rx, tx, seconds, peak_rx, peak_tx in rows)


class History:
    def __init__(self, db, options):
        self.db = db
        self.options = options
        self.zone = options["zone"]
        self.direction = options["direction"]
        self.interface = options["interface"]
        self.application = options["application"]

    def usage(self, start, end, *, system=False):
        if end <= start:
            return []
        lower, upper = (start // 60 * 60, (end - 1) // 60 * 60)
        if self.application and not system:
            rows = self.db.execute("""
                SELECT minute, rx, tx, 0, NULL, NULL FROM applications
                WHERE minute BETWEEN ? AND ? AND name = ? ORDER BY minute
            """, (lower, upper, self.application))
            # Application history records positive deltas only. Insert zeros
            # solely where the application sampler confirms an observation.
            observations = {row[0]: row for row in rows}
            for stamp, seconds in self.db.execute("""
                SELECT minute, seconds FROM analytics_app_coverage WHERE minute BETWEEN ? AND ?
            """, (lower, upper)):
                row = observations.get(stamp, (stamp, 0, 0, 0, None, None))
                observations[stamp] = (*row[:3], seconds, None, None)
            rows = (observations[key] for key in sorted(observations))
        elif self.interface and not system:
            rows = self.db.execute("""
                SELECT minute, rx, tx, seconds, peak_rx, peak_tx FROM analytics_interfaces
                WHERE name = ? AND minute BETWEEN ? AND ? ORDER BY minute
            """, (self.interface, lower, upper))
        else:
            rows = self.db.execute("""
                SELECT minute, rx, tx, seconds, peak_rx, peak_tx FROM traffic
                WHERE minute BETWEEN ? AND ? ORDER BY minute
            """, (lower, upper))
        return list(rows) if system else list(direction_rows(rows, self.direction))

    def samples(self, start, end, *, interface=None):
        if self.application and interface is None:
            rows = self.db.execute("""
                SELECT clock.stamp, clock.seconds, COALESCE(app.rx, 0), COALESCE(app.tx, 0)
                FROM analytics_samples AS clock LEFT JOIN analytics_samples AS app
                  ON app.scope = 'application' AND app.name = ? AND app.stamp = clock.stamp
                WHERE clock.scope = 'app-clock' AND clock.name = '' AND clock.stamp > ? AND clock.stamp <= ?
                ORDER BY clock.stamp
            """, (self.application, start, end))
        else:
            name = self.interface if interface is None else interface
            rows = self.db.execute("""
                SELECT stamp, seconds, rx, tx FROM analytics_samples
                WHERE scope = ? AND name = ? AND stamp > ? AND stamp <= ? ORDER BY stamp
            """, ("interface" if name else "system", name, start, end))
        return [(stamp, span, rx if self.direction != "upload" else 0, tx if self.direction != "download" else 0)
                for stamp, span, rx, tx in rows if stamp - span >= start]

    def names(self):
        return {
            "interfaces": [name for name, in self.db.execute("""
                SELECT DISTINCT name FROM analytics_interfaces ORDER BY name
            """)],
            "applications": [name for name, in self.db.execute(
                f"SELECT DISTINCT name FROM applications WHERE {APP_FILTER} ORDER BY name", PROXIES)],
        }

    def app_totals(self, start, end, selected=False):
        if self.interface or end <= start:
            return {}
        clause = "AND name = ?" if selected and self.application else ""
        args = (start // 60 * 60, (end - 1) // 60 * 60, *PROXIES)
        if clause:
            args += (self.application,)
        rows = self.db.execute(f"""
            SELECT name, SUM(rx), SUM(tx) FROM applications
            WHERE minute BETWEEN ? AND ? AND {APP_FILTER} {clause} GROUP BY name
        """, args)
        return {name: (rx if self.direction != "upload" else 0, tx if self.direction != "download" else 0)
                for name, rx, tx in rows}

    def applications(self, start, end, previous, settings, detail=False):
        totals = self.app_totals(start, end, selected=True)
        comparable = self.app_totals(*previous) if previous else {}
        overall = sum(map(sum, self.app_totals(start, end).values()))
        rx = "0" if self.direction == "upload" else "rx"
        tx = "0" if self.direction == "download" else "tx"
        durations = {}
        observed = 0
        if detail and totals:
            observed = self.db.execute("""
                SELECT SUM(seconds) FROM analytics_samples
                WHERE scope = 'app-clock' AND name = '' AND stamp <= ? AND stamp - seconds >= ?
            """, (end, start)).fetchone()[0] or 0
            active = settings["activeKbps"] * 1000
            durations = {name: (volume, peak, seconds) for name, volume, peak, seconds in self.db.execute(f"""
                SELECT name, SUM({rx} + {tx}), MAX(({rx} + {tx}) * 8.0 / seconds),
                  SUM(CASE WHEN ({rx} + {tx}) * 8.0 / seconds >= ? THEN seconds ELSE 0 END)
                FROM analytics_samples WHERE scope = 'application' AND stamp > ? AND stamp <= ?
                  AND stamp - seconds >= ? GROUP BY name
            """, (active, start, end, start))}
        return sorted(({
            "name": name, "rx": rx, "tx": tx, "total": rx + tx,
            "share": (rx + tx) / overall * 100 if overall else None,
            "previous": sum(comparable[name]) if name in comparable else None,
            "change": percent_change(rx + tx, sum(comparable[name])) if name in comparable else None,
            "average": durations[name][0] * 8 / observed if name in durations and observed else None,
            "peak": durations[name][1] if name in durations else None,
            "active": durations[name][2] if name in durations else None,
        } for name, (rx, tx) in totals.items() if rx + tx), key=lambda app: (-app["total"], app["name"]))

    def app_insights(self, apps, start, end, anomalies):
        if not apps:
            return []
        leaders = [("downloads", "rx"), ("uploads", "tx")]
        results = [["informational", f"{app['name']} led observed application {label}."]
                   for label, key in leaders if (app := max(apps, key=lambda item: item[key]))[key]]
        increases = [app for app in apps if app["change"] is not None and
                     app["change"] >= 25 and app["total"] - app["previous"] >= 10e6]
        if increases:
            largest = max(increases, key=lambda app: app["total"] - app["previous"])
            results.append(["warning", f"{largest['name']} had the largest measured increase ({largest['change']:.0f}%)."])
        new = {name for name, in self.db.execute("""
            SELECT name FROM applications GROUP BY name HAVING MIN(minute) >= ? AND MIN(minute) < ?
        """, (start // 60 * 60, end))}
        recent = [app["name"] for app in apps if app["name"] in new][:5]
        if recent:
            results.append(["informational", "First seen in the selected period: " + ", ".join(recent) + "."])
        for event in anomalies[:3]:
            results.append([event["severity"], f"{event['affected']} used unusually high data for an observed day."])
        return results

    def app_anomalies(self, names, end):
        if not names:
            return []
        output = []
        coverage = self.db.execute("""
            SELECT minute, 0, 0, seconds, NULL, NULL FROM analytics_app_coverage
            WHERE minute >= ? AND minute < ? ORDER BY minute
        """, (end - 56 * 86400, end))
        complete = set()
        for row in aggregate(coverage, "daily", self.zone):
            day = datetime.fromtimestamp(row[0], self.zone).date()
            next_day = midnight(day + DAY, self.zone)
            if next_day <= end and row[3] >= .8 * (next_day - row[0]):
                complete.add(row[0])
        for name in names[:12]:
            days = self.db.execute("""
                SELECT minute, rx, tx, 0, NULL, NULL FROM applications
                WHERE minute >= ? AND minute < ? AND name = ? ORDER BY minute
            """, (end - 56 * 86400, end, name))
            grouped = {row[0]: total(row) for row in aggregate(direction_rows(days, self.direction),
                                                               "daily", self.zone)}
            if grouped:
                first_known = min(grouped)
                output.extend(detect_anomalies("Unusual application usage",
                                               [(stamp, 0, grouped.get(stamp, 0)) for stamp in sorted(complete)
                                                if stamp >= first_known],
                                               50e6, name))
        return sorted(output, key=lambda event: event["stamp"], reverse=True)

    def interfaces(self, start, end, settings):
        if self.application:
            return []
        names = [self.interface] if self.interface else [name for name, in self.db.execute("""
            SELECT DISTINCT name FROM analytics_interfaces WHERE minute >= ? AND minute < ?
        """, (start // 60 * 60, end))]
        result = []
        for name in names:
            measured = self.db.execute("""
                SELECT SUM(rx), SUM(tx), SUM(seconds), MAX(peak_rx), MAX(peak_tx)
                FROM analytics_interfaces WHERE name = ? AND minute >= ? AND minute < ?
            """, (name, start // 60 * 60, end)).fetchone()
            rx, tx, seconds, peak_rx, peak_tx = measured
            if not seconds:
                continue
            rx = rx if self.direction != "upload" else 0
            tx = tx if self.direction != "download" else 0
            peak = max(peak_rx if self.direction != "upload" else 0, peak_tx if self.direction != "download" else 0)
            samples = self.samples(start, end, interface=name)
            result.append({"name": name, "rx": rx, "tx": tx, "total": rx + tx,
                           "average": (rx + tx) * 8 / seconds, "peak": peak * 8,
                           "active": measured_activity(samples, settings, self.zone)["active"] if samples else None})
        return sorted(result, key=lambda item: -item["total"])

    def records(self, settings, now):
        # Stream all retained minute rows and retain only hourly buckets.
        if self.application:
            rows = self.db.execute("""SELECT minute, rx, tx, 0, NULL, NULL FROM applications
                                      WHERE name = ? ORDER BY minute""", (self.application,))
        elif self.interface:
            rows = self.db.execute("""SELECT minute, rx, tx, seconds, peak_rx, peak_tx
                                      FROM analytics_interfaces WHERE name = ? ORDER BY minute""", (self.interface,))
        else:
            rows = self.db.execute("SELECT minute, rx, tx, seconds, peak_rx, peak_tx FROM traffic ORDER BY minute")
        hours = aggregate(direction_rows(rows, self.direction), "hourly", self.zone)
        records = []
        if hours:
            for title, group in (("Highest hourly usage", hours),
                                 ("Highest daily usage", aggregate(hours, "daily", self.zone)),
                                 ("Highest monthly usage", aggregate(hours, "monthly", self.zone))):
                row = max(group, key=total)
                records.append([title, total(row), row[0], "bytes"])
            for index, label in ((4, "Highest download speed"), (5, "Highest upload speed")):
                row = max((row for row in hours if row[index] is not None),
                          key=lambda row: row[index], default=None)
                if row:
                    records.append([label, row[index] * 8, row[0], "speed"])
            patterns = usage_patterns(hours, self.zone, settings)
            records.extend([["Busiest weekday", patterns["peakWeekday"], None, "weekday"],
                            ["Most active hour", patterns["peakHour"], None, "hour"]])
        names = self.app_totals(0, now, selected=True)
        if names:
            name, values = max(names.items(), key=lambda item: sum(item[1]))
            records.append(["Largest application usage", sum(values), None, "bytes", name])
        samples = self.samples(now - store.RAW_DAYS * 86400, now)
        if samples:
            activity = measured_activity(samples, settings, self.zone)
            records.append(["Longest transfer in retained samples", activity["longest"],
                            activity["longestAt"], "duration"])
        return records


class Analytics:
    def __init__(self, state):
        self.state = state
        self.cache = OrderedDict()
        self.lock = threading.Lock()
        self.revision = 0

    def invalidate(self):
        with self.lock:
            self.cache.clear()
            self.revision += 1

    def settings(self):
        with closing(store.reader(self.state)) as db:
            return store.settings(db)

    def report(self, params, export=False, now=None):
        supplied_now = now
        now = int(time.time()) if now is None else now
        key = (tuple((key, tuple(value)) for key, value in sorted(params.items())), export, supplied_now)
        with self.lock:
            revision = self.revision
            entry = self.cache.get(key)
            if entry and time.monotonic() - entry[0] < 15:
                self.cache.move_to_end(key)
                return entry[1]
        with closing(store.reader(self.state)) as db:
            value = self.build(db, params, export, now)
        with self.lock:
            if revision == self.revision:
                self.cache[key] = time.monotonic(), value
                self.cache.move_to_end(key)
                if len(self.cache) > 16:
                    self.cache.popitem(last=False)
        return value

    @staticmethod
    def build(db, params, export, now):
        settings = store.settings(db)
        opts = query_options(params, settings, now)
        zone, start, end = opts["zone"], opts["start"], opts["end"]
        interval, previous, tab = opts["interval"], opts["previous"], opts["tab"]
        if opts["interface"] and opts["application"]:
            raise ValueError("Application traffic has no interface attribution. Select one of these filters.")
        history = History(db, opts)
        names = history.names()
        if opts["interface"] and opts["interface"] not in names["interfaces"]:
            raise ValueError("This interface has no recorded history.")
        if opts["application"] and opts["application"] not in names["applications"]:
            raise ValueError("This application has no recorded history.")
        rows = history.usage(start, end)
        stats = summary(rows, zone)
        result = {"start": start, "end": end, "interval": interval, "timezone": zone.key, "now": now,
                  "names": names, "summary": stats, "previous": previous, "rawDays": store.RAW_DAYS,
                  "direction": opts["direction"], "selected": history.application or history.interface,
                  "scope": "application" if history.application else
                  "interface" if history.interface else "system"}
        if export or tab in ("overview", "applications"):
            result["series"] = series(rows, interval, zone, start, end)
            result["applications"] = history.applications(start, end, previous, settings,
                                                          detail=tab == "applications" and not export)
            if previous and not export:
                prior_rows = history.usage(*previous)
                result["previousSeries"] = series(prior_rows, interval, zone, *previous)
                result["previousSummary"] = summary(prior_rows, zone)
        if export:
            return result
        if tab in ("overview", "patterns"):
            result["patterns"] = usage_patterns(rows, zone, settings)
        if tab in ("overview", "patterns", "applications", "bandwidth"):
            samples = history.samples(start, end)
            if history.application:
                for key, index, filtered in (("peakRx", 2, "upload"), ("peakTx", 3, "download")):
                    if history.direction != filtered:
                        stats[key] = max((row[index] / row[1] for row in samples), default=None)
                if previous and "previousSummary" in result:
                    prior = history.samples(*previous)
                    for key, index, filtered in (("peakRx", 2, "upload"), ("peakTx", 3, "download")):
                        if history.direction != filtered:
                            result["previousSummary"][key] = max((row[index] / row[1] for row in prior), default=None)
            if tab == "bandwidth" or (tab == "applications" and history.application):
                # Sparse legacy application totals have no known matching observation duration.
                rate_rows = rows if not history.application else []
                result["bandwidth"] = bandwidth(samples, rate_rows, settings, zone, opts["direction"])
            else:
                result["activity"] = measured_activity(samples, settings, zone) if samples else None
                result["sampleStart"] = samples[0][0] - samples[0][1] if samples else None
        if tab in ("overview", "quota"):
            cycle = opts["cycle"][0]
            quota_rows = []
            if any(settings[key] for key in ("monthlyGB", "dayGB", "nightGB", "extraGB", "dayExtraGB", "nightExtraGB")):
                quota_rows = history.usage(min(midnight(cycle, zone), now - 57 * 86400), now, system=True)
            result["quota"] = quota_report(quota_rows, opts, settings)
        if tab in ("overview", "advanced"):
            baseline = history.usage(max(0, start - 56 * 86400), end)
            anomalies = usage_anomalies(baseline, zone, end, history.interface or history.application or "Monitored uplinks",
                                        settings["maxDown"] if not history.application and history.direction != "upload" else 0,
                                        settings["maxUp"] if not history.application and history.direction != "download" else 0)
            if tab == "advanced" and not history.interface:
                apps = history.applications(start, end, previous, settings)
                anomalies += history.app_anomalies([app["name"] for app in apps], end)
            result["anomalies"] = sorted((event for event in anomalies if start <= event["stamp"] < end),
                                         key=lambda event: event["stamp"], reverse=True)[:100]
        if tab == "overview":
            comparisons = []
            for key, name in (("today", "Today vs Yesterday"), ("week", "This Week vs Last Week"),
                              ("month", "This Month vs Last Month"), ("billing", "Current vs Previous Billing Cycle")):
                day, last, prior = opts["ranges"][key]
                first, stop = midnight(day, zone), min(now, midnight(last, zone))
                start_prior, end_prior = elapsed_previous(first, stop, midnight(prior, zone), first)
                # Clip the current period as well if the preceding calendar period is shorter.
                stop = min(stop, first + end_prior - start_prior)
                current, old = (history.usage(first, stop), history.usage(start_prior, end_prior))
                current_total, prior_total = (sum(map(total, group)) if group else None for group in (current, old))
                comparisons.append({"name": name, "current": current_total, "previous": prior_total,
                                    "difference": current_total - prior_total if None not in (current_total, prior_total) else None,
                                    "change": percent_change(current_total, prior_total)})
            result["comparisons"] = comparisons
            result["insights"] = insights(result["patterns"], stats, result.get("previousSummary"),
                                          result["applications"], result["quota"])
        elif tab == "applications":
            apps = result["applications"]
            anomalies = history.app_anomalies([app["name"] for app in apps], end)
            result["appInsights"] = history.app_insights(apps, start, end,
                                                         [event for event in anomalies if event["stamp"] >= start])
        elif tab == "advanced":
            result["interfaces"] = history.interfaces(start, end, settings)
            result["records"] = history.records(settings, now)
        if tab in ("quota", "bandwidth", "patterns"):
            result["settings"] = settings
        return result


def analytics_csv(report):
    output = StringIO(newline="")
    writer = csv.writer(output)
    writer.writerow(["type", "timestamp_utc", "name", "download_bytes", "upload_bytes", "observed_seconds"])
    selected = report.get("selected", "")
    if re.match(r"\s*[=+@-]|^[\t\r\n]", selected):
        selected = "'" + selected
    for stamp, rx, tx, seconds, *_ in report["series"]:
        iso = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
        writer.writerow([report["scope"], iso, selected, rx, tx, seconds if rx is not None else ""])
    for app in report["applications"]:
        name = app["name"]
        if re.match(r"\s*[=+@-]|^[\t\r\n]", name):
            name = "'" + name
        writer.writerow(["application", "", name, app["rx"], app["tx"], ""])
    return output.getvalue()
