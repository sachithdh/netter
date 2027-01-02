import {
  button, bytes, card, dash, directions, donut, duration, empty, field, heatLegend, hour, metrics,
  mountPlot, node, number, percent, select, signed, speed, stampFormat, sum, table, weekdays,
} from "./analytics-charts.js";

const grid = () => node("div", "", "a-grid");
const note = copy => node("p", copy, "a-note");
const traffic = [
  { name: directions[0], token: "--teal" },
  { name: directions[1], token: "--violet" },
];
const textAt = (row, zone, style = "date") => row ? stampFormat(zone, style)(row[0]) : dash;
const measured = report => report.summary.total !== null;
const difference = (a, b) => a == null || b == null || !b ? null : (a - b) / b * 100;
const cycleTier = quota => quota?.tiers.find(tier => tier.name === "Overall") ?? quota?.tiers[0];
const drawTraffic = (rows, report) => traffic.map((item, index) => ({
  ...item, values: rows.map(row => row[index + 1]),
})).filter((_, index) => report.direction === "both" || report.direction === directions[index].toLowerCase());
const reportTime = report => stampFormat(report.timezone, report.interval === "hourly" ? "time" : "short");

function usageChart(report, actions, title = "Data usage over time") {
  const panel = card(title, `By ${{ hourly: "hour", daily: "day", weekly: "week", monthly: "month" }[report.interval]} · ${report.timezone}`, "a-wide");
  const rows = report.series;
  const datasets = drawTraffic(rows, report);
  const previous = report.previousSeries;
  if (previous?.some(row => sum(row) !== null)) {
    datasets.push({ name: "Previous equivalent period", token: "--muted", overlay: true,
      values: rows.map((_, index) => sum(previous[index])) });
  }
  const actual = rows.map(sum).filter(Number.isFinite);
  const reference = actual.length ? actual.reduce((total, value) => total + value, 0) / actual.length : null;
  const plot = node("div");
  panel.append(plot);
  const showAverage = node("input");
  showAverage.type = "checkbox";
  showAverage.checked = true;
  const redraw = () => {
    actions.clear(plot);
    mountPlot(plot, rows.map(row => row[0]), datasets, {
      title, mode: "bar", label: reportTime(report), reference: showAverage.checked ? reference : null, zoom: true,
      onInspect: (stamp, index) => actions.inspect(stamp, rows[index], rows[index + 1]?.[0]),
    });
  };
  if (actual.length) {
    panel.append(field("Average reference", showAverage));
    showAverage.addEventListener("change", redraw);
  }
  redraw();
  return panel;
}

function cumulativeSeries(rows, length) {
  let consumed = 0;
  return Array.from({ length }, (_, index) => {
    const value = sum(rows[index]);
    if (value === null) return null;
    consumed += value;
    return consumed;
  });
}

function cumulative(report) {
  const panel = card("Cumulative usage", "Running total within the selected range", "a-wide");
  const rows = report.series;
  const sets = [{ name: "Observed", token: "--teal", values: cumulativeSeries(rows, rows.length) }];
  if (report.previousSeries?.some(row => sum(row) !== null)) sets.unshift({
    name: "Previous period", token: "--muted", values: cumulativeSeries(report.previousSeries, rows.length),
  });
  mountPlot(panel, rows.map(row => row[0]), sets, {
    label: reportTime(report), title: "Cumulative usage", zoom: true,
  });
  const tier = cycleTier(report.quota);
  if (tier) {
    const body = node("details", "", "a-subchart");
    body.append(node("summary", "Billing cycle trajectory"));
    body.addEventListener("toggle", () => {
      if (body.open && body.children.length === 1) body.append(forecastChart(report, tier));
    });
    panel.append(body);
  }
  return panel;
}

function trafficSplit(report) {
  const panel = card("Traffic split", "Download and upload share", "a-narrow");
  const { rx, tx } = report.summary;
  donut(panel, [["Download", rx, "--teal"], ["Upload", tx, "--violet"]]);
  if (rx != null && tx != null && (rx || tx)) {
    panel.append(note(`Download-to-upload ratio · ${tx ? `${number(rx / tx, 2)} : 1` : "Download only"}`));
  }
  return panel;
}

function comparisonPanel(report) {
  const panel = card("Usage comparisons", "Incomplete periods use equal elapsed time", "a-narrow");
  for (const row of report.comparisons) {
    const line = node("div", "", "a-comparison");
    line.append(node("h3", row.name), node("strong", bytes(row.current)),
      node("span", `Previous ${bytes(row.previous)}`, "a-note"));
    if (row.difference !== null) line.append(node("span",
      `${row.difference > 0 ? "↑" : row.difference < 0 ? "↓" : "↔"} ${signed(row.difference, bytes)} · ${signed(row.change)}`,
      row.difference > 0 ? "a-warning" : "a-note"));
    panel.append(line);
  }
  return panel;
}

function insightsPanel(title, insights, copy = "More observations are needed to identify a pattern.") {
  const panel = card(title, "", "a-half");
  if (!insights?.length) return empty(panel, copy);
  const list = node("ul", "", "a-insights");
  for (const [kind, copy] of insights) {
    const item = node("li", "", `a-${kind}`);
    item.append(node("span", kind, "a-severity"), node("span", copy));
    list.append(item);
  }
  panel.append(list);
  return panel;
}

function anomalyPanel(report, limit = 100) {
  const panel = card(limit < 100 ? "Recent anomalies" : "Anomaly history",
    "Unusual activity compared with earlier observations", limit < 100 ? "a-half" : "");
  const anomalies = report.anomalies.slice(0, limit);
  if (!anomalies.length) return empty(panel, "No anomalies met the baseline and minimum-change thresholds in this range.");
  const date = stampFormat(report.timezone, "time");
  if (limit < 100) {
    const list = node("ul", "", "a-insights");
    for (const item of anomalies) {
      const line = node("li", "", `a-${item.severity}`);
      line.append(node("span", item.severity, "a-severity"),
        node("span", `${date(item.stamp)} · ${item.type} · ${item.affected}`));
      list.append(line);
    }
    panel.append(list);
  } else {
    panel.append(table(["Time", "Type", "Scope", "Observed", "Expected", "Deviation", "Severity", "Explanation"],
      anomalies.map(item => {
        const format = item.unit === "percent" ? percent : bytes;
        return [date(item.stamp), item.type, item.affected, format(item.observed), format(item.expected),
          signed(item.change), node("span", item.severity, `a-${item.severity}`), item.explanation];
      })));
  }
  return panel;
}

function rankingsPanel(apps, actions, key = "total", wrapper = null, scope = "system") {
  const panel = wrapper || card("Top applications", "Observed application payload", "a-narrow");
  const rows = apps.filter(app => app[key] !== null).sort((a, b) => b[key] - a[key]);
  if (!rows.length) return empty(panel, scope === "interface" ?
    "The collector does not attribute application traffic to interfaces." : "No application traffic was recorded here.");
  const max = rows[0][key];
  const format = ["average", "peak"].includes(key) ? speed : bytes;
  const list = node("div", "", "a-rank-list");
  for (const app of rows) {
    const rank = button("", () => actions.application(app.name), "a-rank");
    const name = node("span", app.name);
    const value = node("strong", format(app[key]));
    const bar = node("span", "", "a-track");
    const fill = node("i");
    fill.style.width = `${max ? app[key] / max * 100 : 0}%`;
    if (key === "tx") fill.style.background = "var(--violet)";
    bar.append(fill);
    rank.append(name, value, bar);
    list.append(rank);
  }
  panel.append(list);
  return panel;
}

function heatmap(report) {
  const panel = card("Usage heatmap", "Average transfer for each observed weekday and hour", "a-wide");
  const cells = report.patterns.heatmap;
  const best = Math.max(0, ...cells.flatMap(row => row.map(item => item.average ?? 0)));
  const area = node("div", "", "a-heat-scroll");
  const layout = node("div", "", "a-heat-grid");
  const details = node("p", "Focus or hover over a cell to see its observations.", "a-note a-heat-detail");
  const cell = (text, description, value, peak = false) => {
    const tile = node("span", text, value === null ? "a-heat-missing" : "a-heat-cell");
    if (description) {
      tile.tabIndex = 0;
      tile.title = description;
      tile.setAttribute("aria-label", description);
      tile.addEventListener("mouseenter", () => { details.textContent = description; });
      tile.addEventListener("focus", () => { details.textContent = description; });
      tile.style.setProperty("--intensity", `${best && value ? 25 + value / best * 75 : 0}%`);
      tile.classList.toggle("a-heat-peak", peak);
    }
    return tile;
  };
  layout.append(node("span"));
  for (let index = 0; index < 24; index++) layout.append(node("span", index % 3 === 0 ? hour(index).slice(0, 2) : ""));
  for (const [day, row] of cells.entries()) {
    layout.append(node("span", weekdays[day].slice(0, 3)));
    for (const [index, item] of row.entries()) {
      const prefix = `${weekdays[day]} ${hour(index)}–${hour((index + 1) % 24)}`;
      const description = item.count ?
        `${prefix} · ${bytes(item.average)} average · ${bytes(item.rx + item.tx)} total · ${item.count} observed` :
        `${prefix} · no observation`;
      layout.append(cell("", description, item.average, best > 0 && item.average === best));
    }
  }
  area.append(layout);
  panel.append(area, heatLegend(), details);
  return panel;
}

export function Overview(report, actions) {
  const result = grid();
  const { summary: stats, previousSummary: previous } = report;
  const tier = cycleTier(report.quota);
  const date = row => textAt(row, report.timezone);
  const history = report.series;
  const peakHour = row => textAt(row, report.timezone, "time");
  result.append(metrics([
    ["Total data usage", bytes(stats.total), "⇄", "Download and upload bytes in the selected period.",
      difference(stats.total, previous?.total), history.map(sum)],
    ["Total download", bytes(stats.rx), "↓", "Received bytes for the selected filters.", difference(stats.rx, previous?.rx),
      history.map(row => row[1])],
    ["Total upload", bytes(stats.tx), "↑", "Sent bytes for the selected filters.", difference(stats.tx, previous?.tx),
      history.map(row => row[2]), "--violet"],
    ["Average daily usage", bytes(stats.averageDay), "▥", "Mean of observed days, including partial days.",
      difference(stats.averageDay, previous?.averageDay), report.patterns.days.map(sum)],
    ["Peak usage hour", peakHour(stats.peakHour), "◷", "Local hour with the most transferred bytes.",
      difference(sum(stats.peakHour), sum(previous?.peakHour))],
    ["Highest daily usage", bytes(sum(stats.peakDay)), "▦", stats.peakDay ? date(stats.peakDay) : "Largest observed local day total.",
      difference(sum(stats.peakDay), sum(previous?.peakDay))],
    ["Projected billing usage", bytes(tier?.projected), "↗", tier?.method || "Uses eligible billing-cycle system history.", null,
      tier?.predicted.map(row => row[1]), "--amber"],
    ["Remaining data quota", bytes(tier?.remaining), "◔", tier ? `${tier.name} billing quota · all monitored traffic` :
      "Configure a quota in Quota & Forecasting.", null, null, "--amber"],
  ]));
  if (!measured(report)) result.append(note("No data was observed for the selected dates and filters."));
  result.append(usageChart(report, actions), trafficSplit(report), cumulative(report), comparisonPanel(report));
  result.append(metrics([
    ["Peak download speed", speed(stats.peakRx == null ? null : stats.peakRx * 8), "↓", "Highest measured download sample.",
      difference(stats.peakRx, previous?.peakRx), history.map(row => row[4])],
    ["Peak upload speed", speed(stats.peakTx == null ? null : stats.peakTx * 8), "↑", "Highest measured upload sample.",
      difference(stats.peakTx, previous?.peakTx), history.map(row => row[5]), "--violet"],
    ["Top application", report.applications[0]?.name ?? dash, "⊞", "Ranked by observed application payload.",
      report.applications[0]?.change],
    ["Active network duration", duration(report.activity?.active), "◷", "Time above the activity threshold in retained samples."],
  ]));
  result.append(heatmap(report), rankingsPanel(report.applications.slice(0, 5), actions, "total", null, report.scope),
    insightsPanel("Intelligent insights", report.insights), anomalyPanel(report, 4));
  return result;
}

function calendarPanel(report, actions) {
  const panel = card("Usage calendar", "Select a recorded date to inspect its transfer history");
  const formatter = stampFormat(report.timezone, "iso");
  const records = new Map(report.patterns.days.map(row => [formatter(row[0]), row]));
  const selected = new Date(`${formatter(Math.max(report.start, report.end - 1))}T00:00:00Z`);
  const today = formatter(report.now);
  const monthNames = Array.from({ length: 12 }, (_, index) =>
    new Intl.DateTimeFormat(undefined, { month: "long", timeZone: "UTC" }).format(Date.UTC(2025, index, 1)));
  let view = "month";
  const scroll = node("div", "", "a-calendar-scroll");
  const heading = node("h3");
  const draw = () => {
    const year = selected.getUTCFullYear();
    const month = selected.getUTCMonth();
    const start = new Date(Date.UTC(year, view === "year" ? 0 : month, 1));
    const end = new Date(Date.UTC(year, view === "year" ? 12 : month + 1, 1));
    const peak = Math.max(1, ...report.patterns.days.map(sum));
    heading.textContent = view === "month" ? `${monthNames[month]} ${year}` : String(year);
    const layout = node("div", "", `a-calendar a-calendar-${view}`);
    const offset = (start.getUTCDay() + 6) % 7;
    const labels = node("div", "", "a-calendar-labels");
    for (const day of weekdays) labels.append(node("span", day.slice(0, 3)));
    if (view === "year") scroll.replaceChildren(labels, layout);
    else {
      for (const day of weekdays) layout.append(node("span", day.slice(0, 3), "a-note"));
      scroll.replaceChildren(layout);
    }
    for (let i = 0; i < offset; i++) layout.append(node("span"));
    for (let date = start; date < end; date.setUTCDate(date.getUTCDate() + 1)) {
      const key = date.toISOString().slice(0, 10);
      const row = records.get(key);
      const copy = view === "month" ? String(date.getUTCDate()) : "";
      const tile = row ? button(copy, () => actions.inspectDate(key), "a-heat-cell") :
        node("span", copy, "a-heat-missing");
      const description = row ? `${key} · ${bytes(sum(row))} · ${bytes(row[1])} downloaded · ${bytes(row[2])} uploaded` :
        `${key} · no observation in selection`;
      tile.title = description;
      tile.setAttribute("aria-label", description);
      if (key === today) tile.setAttribute("aria-current", "date");
      tile.style.setProperty("--intensity", `${row && sum(row) ? 25 + sum(row) / peak * 75 : 0}%`);
      layout.append(tile);
    }
  };
  const controls = node("div", "", "a-inline");
  const step = amount => {
    selected.setUTCDate(1);
    if (view === "year") selected.setUTCFullYear(selected.getUTCFullYear() + amount);
    else selected.setUTCMonth(selected.getUTCMonth() + amount);
    draw();
  };
  controls.append(field("Calendar view", select([["month", "Monthly"], ["year", "Yearly"]], view, next => {
    view = next;
    draw();
  })), button("Earlier", () => step(-1)), button("Later", () => step(1)), heading);
  panel.append(controls, scroll, heatLegend());
  draw();
  return panel;
}

export function UsagePatterns(report, actions) {
  const result = grid();
  const p = report.patterns;
  result.append(heatmap(report));
  const hourly = card("Average hourly usage", "Local time of day", "a-half");
  const hourlyValues = p.hourly.map(item => item.average);
  mountPlot(hourly, p.hourly.map((_, index) => index), [
    { name: "Observed average", token: "--teal", values: hourlyValues },
    { name: "Peak hour", token: "--amber", values: hourlyValues.map((value, index) => index === p.peakHour ? value : null) },
    { name: "Least active hour", token: "--muted", values: hourlyValues.map((value, index) => index === p.lowHour ? value : null) },
  ], { title: "Average hourly usage", mode: "bar", stacked: false, label: hour, reference: p.averageHour });
  const weekday = card("Day-of-week averages", `Highest · ${weekdays[p.peakWeekday] ?? dash}   Lowest · ${weekdays[p.lowWeekday] ?? dash}`, "a-half");
  const days = p.weekdays.map((item, index) => [index, item.count ? item.rx / item.count : null, item.count ? item.tx / item.count : null]);
  mountPlot(weekday, days.map(row => row[0]), drawTraffic(days, report), {
    title: "Day-of-week averages", mode: "bar", label: index => weekdays[index].slice(0, 3), reference: p.averageDay,
  });
  const split = card("Weekdays and weekends", "Comparison uses per-day averages", "a-half");
  mountPlot(split, [0, 1], [{ name: "Daily average", token: "--teal", values: [p.work.average, p.weekend.average] }],
    { label: index => ["Weekdays", "Weekends"][index], mode: "bar", title: "Weekdays and weekends" });
  split.append(note(`Weekends ${signed(p.weekendChange)} · Weekday total ${p.work.count ? bytes(p.work.rx + p.work.tx) : dash} · Weekend total ${p.weekend.count ? bytes(p.weekend.rx + p.weekend.tx) : dash}`));
  const periods = card("Time-of-day distribution", "Local time windows", "a-half");
  donut(periods, p.periods.filter(row => sum(row)).map(([name, rx, tx]) => [name, rx + tx]));
  periods.append(periodSettings(report.settings, actions));
  result.append(hourly, weekday, split, periods, calendarPanel(report, actions));
  result.append(metrics([
    ["Peak usage hour", hour(p.peakHour), "◷", "Hour of day with the highest mean observed usage."],
    ["Least active hour", hour(p.lowHour), "◷", "Hour with the lowest mean among observed hours."],
    ["Busiest weekday", weekdays[p.peakWeekday] ?? dash], ["Least active weekday", weekdays[p.lowWeekday] ?? dash],
    ["Highest consumption date", textAt(p.peakDay, report.timezone), "▦", bytes(sum(p.peakDay))],
    ["Lowest consumption date", textAt(p.lowDay, report.timezone), "▦", bytes(sum(p.lowDay))],
    ["Average daily usage", bytes(p.averageDay), "÷", "Total divided by the number of observed days."],
    ["Median daily usage", bytes(p.medianDay), "≈", "The middle value after sorting daily totals."],
    ["Daily standard deviation", bytes(p.stdDay), "±", "How far daily totals typically vary from their average."],
    ["Peak-hour contribution", percent(p.hourShare), "◔", "Fraction of all observed data transferred during the highest-average hour of day."],
    ["Average active time per day", duration(report.activity?.averageActiveDay), "◷", "Mean active time per observed sample day."],
    ["Longest continuous activity", duration(report.activity?.longest), "↔", "Longest uninterrupted run above the activity threshold."],
  ]));
  return result;
}

function appTable(apps, actions) {
  const panel = card("Application usage", "Observed application payload. Speed and activity use retained samples.");
  let order = "total";
  let ascending = false;
  let page = 0;
  const size = 10;
  const search = node("input");
  search.type = "search";
  search.placeholder = "Search executable names";
  const list = node("div");
  const columns = [["name", "Application"], ["rx", "Download"], ["tx", "Upload"], ["total", "Total"],
    ["share", "Share"], ["average", "Average bandwidth"], ["peak", "Peak bandwidth"], ["active", "Active time"],
    ["change", "Change"]];
  const render = () => {
    const query = search.value.toLocaleLowerCase().trim();
    const matches = apps.filter(app => app.name.toLocaleLowerCase().includes(query));
    matches.sort((a, b) => {
      if (a[order] === null || b[order] === null) return Number(a[order] === null) - Number(b[order] === null);
      const value = typeof a[order] === "string" ? a[order].localeCompare(b[order]) : a[order] - b[order];
      return ascending ? value : -value;
    });
    const headers = columns.map(([key, title]) => button(title, () => {
      ascending = order === key ? !ascending : key === "name";
      order = key;
      page = 0;
      render();
      list.querySelector(`[data-sort-key="${key}"]`)?.focus();
    }, "a-sort"));
    headers.forEach((header, index) => { header.dataset.sortKey = columns[index][0]; });
    const rows = matches.slice(page * size, (page + 1) * size).map(app => {
      const title = button(app.name, () => actions.application(app.name), "text-link a-app-link");
      const icon = node("span", "⊞", "a-app-icon");
      icon.setAttribute("aria-hidden", "true");
      title.prepend(icon);
      const share = node("div", percent(app.share), "a-share");
      const bar = node("progress");
      bar.max = 100;
      bar.value = app.share ?? 0;
      bar.setAttribute("aria-label", "Share of observed application traffic");
      share.append(bar);
      return [title, bytes(app.rx), bytes(app.tx), bytes(app.total), share, speed(app.average), speed(app.peak),
        duration(app.active), signed(app.change)];
    });
    const wrap = table(headers, rows);
    headers[columns.findIndex(column => column[0] === order)].closest("th")
      .setAttribute("aria-sort", ascending ? "ascending" : "descending");
    const controls = node("div", "", "a-inline a-pagination");
    const back = button("Previous", () => { page--; render(); list.querySelector(".a-pagination button")?.focus(); });
    back.disabled = page === 0;
    const next = button("Next", () => { page++; render(); list.querySelector(".a-pagination button:last-child")?.focus(); });
    next.disabled = (page + 1) * size >= matches.length;
    controls.append(back, note(matches.length ? `${page * size + 1}–${Math.min((page + 1) * size, matches.length)} of ${matches.length}` :
      "No matching applications"), next);
    list.replaceChildren(wrap, controls);
  };
  search.addEventListener("input", () => { page = 0; render(); });
  panel.append(field("Search applications", search), list);
  render();
  return panel;
}

export function Applications(report, actions) {
  const result = grid();
  const apps = report.applications;
  if (report.scope === "interface") {
    return empty(card("Application analytics"), "Application traffic cannot be joined to interfaces. Clear the interface filter to view applications.");
  }
  if (report.scope === "application") {
    const selected = actions.filters.application;
    const panel = card(selected, "Application details · grouped by recorded executable identity");
    panel.append(button("Show all applications", () => actions.application("")));
    panel.append(metrics([
      ["Average daily payload", bytes(report.summary.averageDay), "÷"],
      ["Peak usage hour", textAt(report.summary.peakHour, report.timezone, "time"), "◷"],
      ["Share of observed application traffic", percent(apps[0]?.share), "◔"],
      ["Previous-period payload", bytes(report.previousSummary?.total), "↔", null, apps[0]?.change],
    ]));
    result.append(panel, usageChart(report, actions, "Application transfer history"), trafficSplit(report),
      cumulative(report), timeline(report, false));
  }
  const ranked = card("Application ranking", "Rank by transfer or sampled bandwidth", "a-wide");
  let limit = 5;
  let key = "total";
  const bars = node("div");
  const display = () => {
    bars.replaceChildren();
    const order = [...apps].sort((a, b) => (b[key] ?? -1) - (a[key] ?? -1)).filter(app => app[key] !== null);
    rankingsPanel(order.slice(0, limit), actions, key, bars, report.scope);
  };
  const controls = node("div", "", "a-inline");
  controls.append(field("Show", select([["5", "Top 5"], ["10", "Top 10"], ["20", "Top 20"], ["all", "All applications"]],
    "5", value => { limit = value === "all" ? apps.length : Number(value); display(); })),
  field("Rank by", select([["total", "Total consumption"], ["rx", "Download"], ["tx", "Upload"],
    ["average", "Average bandwidth"], ["peak", "Peak bandwidth"]], key, value => { key = value; display(); })));
  ranked.append(controls, bars);
  display();
  const distribution = card("Application distribution", "Share of observed application payload", "a-narrow");
  const parts = apps.slice(0, 5).map(app => [app.name, app.total]);
  const others = apps.slice(5).reduce((total, app) => total + app.total, 0);
  if (others) parts.push(["Others", others, "--muted"]);
  donut(distribution, parts);
  const insight = insightsPanel("Application insights", report.appInsights);
  insight.append(note("The collector does not retain foreground/background state or associated process lists."));
  result.append(ranked, distribution, appTable(apps, actions), insight);
  return result;
}

function timeline(report, full = true) {
  const panel = card("Bandwidth timeline", "Interval-weighted throughput, with sampled peak markers", full ? "" : "a-narrow");
  const data = report.bandwidth;
  if (!data?.timeline.length && !data?.historical.length) return empty(panel, "No throughput observations for this selection.");
  const historical = !data.timeline.length ||
    (data.historical.length && data.sampleStart - report.start > 86400 && data.historical[0][0] < data.sampleStart - 3600);
  const timeline = historical ? data.historical : data.timeline;
  if (historical) panel.append(note(data.historyStep > 3600 ? "Daily measured averages" : "Hourly measured averages"));
  const dates = stampFormat(report.timezone, "time");
  const hoverLabel = stampFormat(report.timezone, "precise");
  const sets = traffic.flatMap((set, index) => {
    if (report.direction !== "both" && report.direction !== directions[index].toLowerCase()) return [];
    const average = historical ? data.average[index] : data.sampleAverage[index];
    const maximum = timeline.reduce((peak, row) => Math.max(peak, row[index + 3] ?? 0), 0);
    const firstPeak = timeline.findIndex(row => row[index + 3] === maximum);
    return [
      { ...set, values: timeline.map(row => row[index + 1]) },
      { name: `Average ${set.name.toLowerCase()}`, token: set.token, dashed: true,
        values: timeline.map(() => average) },
      { name: `Peak ${set.name.toLowerCase()}`, token: set.token, dot: true,
        values: timeline.map((row, i) => i === firstPeak ? row[index + 3] : null) },
    ];
  });
  mountPlot(panel, timeline.map(row => row[0]), sets, { title: "Bandwidth timeline", format: speed,
    label: dates, hoverLabel, timed: true, zoom: true, step: historical ? data.historyStep : Math.max(65, data.step * 2) });
  return panel;
}

export function Bandwidth(report, actions) {
  const result = grid();
  const data = report.bandwidth;
  const sampled = data.sampleStart !== null;
  const names = [["Average", data.average, "Observed bytes divided by the measured time."],
    ["Peak", data.peak, "Highest measured sample rate."],
    ["Median", data.median, "The rate at or below which half of sampled time was spent."],
    ["95th percentile", data.p95, "The rate at or below which 95% of sampled time was spent."]];
  const tiles = names.flatMap(([title, values, hint]) => directions
    .map((direction, index) => [`${title} ${direction.toLowerCase()}`, speed(values[index]),
      index ? "↑" : "↓", hint, null, null, traffic[index].token]));
  const utilization = data.utilization;
  tiles.push(["Average bandwidth utilisation", percent(utilization?.average), "◔", "Larger of the configured directional utilisation values per sample."],
    ["Network idle time", duration(data.activity?.idle), "◷", "Measured time below the active threshold."],
    ["Bandwidth saturation time", duration(utilization?.above[2]), "↗", "Sampled time at or above 95% of a configured capacity."]);
  if (sampled) result.append(note(`Sample-based metrics cover ${duration(data.sampleSeconds)} of measured time from ${stampFormat(report.timezone, "time")(data.sampleStart)}.`));
  else result.append(note(`Sample-based metrics require recent observations. Raw samples are kept for ${report.rawDays} days.`));
  result.append(metrics(tiles), timeline(report));
  const histogram = card("Bandwidth distribution", "Observed time in each combined throughput range", "a-half");
  mountPlot(histogram, data.histogram.map((_, index) => index),
    [{ name: "Observed time", token: "--cyan", values: data.histogram.map(row => row[2]) }],
    { title: "Bandwidth distribution", mode: "bar", format: duration, label: index => {
      const [left, right] = data.histogram[index];
      return right === null ? `${left}+` : `${left}–${right}`;
    }, hoverLabel: index => {
      const [left, right] = data.histogram[index];
      return right === null ? `${left}+ Mbps` : `${left}–${right} Mbps`;
    } });
  const capacity = card("Bandwidth utilisation", "Set measured plan capacity in Mbps", "a-half");
  if (utilization) capacity.append(table(["Maximum", "At least 80%", "At least 90%", "At least 95%"], [[
    percent(utilization.max), ...utilization.above.map(duration),
  ]]));
  else empty(capacity, "Set download or upload capacity and select a range with samples to view utilisation.");
  capacity.append(settingsForm(report.settings, actions, [
    ["maxDown", "Maximum download (Mbps)"], ["maxUp", "Maximum upload (Mbps)"],
    ["activeKbps", "Active threshold (Kbps)"], ["highMbps", "High-bandwidth threshold (Mbps)"],
  ], "Save bandwidth settings"));
  const activity = card("Network activity", "Sampled activity. Gaps break continuous sessions.");
  const a = data.activity;
  activity.append(metrics([
    ["Active network duration", duration(a?.active), "◷"], ["Idle network duration", duration(a?.idle), "◷"],
    ["Longest continuous transfer", duration(a?.longest), "↔"], ["High-bandwidth events", number(a?.highEvents), "↗"],
    ["Average active session", duration(a?.averageSession), "÷"],
  ]));
  result.append(histogram, capacity, activity);
  return result;
}

function formSubmit(form, fields, actions, title, validate = values => values) {
  const status = node("p", "", "a-note");
  status.setAttribute("role", "status");
  const save = node("button", title, "a-button a-primary");
  save.type = "submit";
  form.append(save, status);
  form.addEventListener("submit", async event => {
    event.preventDefault();
    save.disabled = true;
    status.textContent = "Saving…";
    try {
      await actions.save(validate(fields()));
      status.textContent = "Saved.";
    } catch (error) {
      status.textContent = error.message;
      status.classList.add("a-critical");
    } finally {
      save.disabled = false;
    }
  });
}

function settingsForm(settings, actions, specs, title) {
  const form = node("form", "", "a-settings");
  const controls = {};
  for (const [key, label, type = "number"] of specs) {
    let input;
    if (type === "forecast") {
      input = select([["cycle", "Current billing cycle average"], ["moving", "Seven-day moving average"],
        ["weekday", "Historical weekday average"]], settings[key]);
    } else {
      input = node("input");
      input.type = type;
      input.value = key === "warnings" ? settings[key].join(", ") : settings[key];
      if (type === "number") {
        input.min = key === "billingDay" ? 1 : 0;
        input.max = key === "billingDay" ? 31 : 1_000_000_000;
        input.step = key === "billingDay" ? 1 : "any";
        input.required = true;
      }
    }
    controls[key] = input;
    form.append(field(label, input));
  }
  formSubmit(form, () => Object.fromEntries(Object.entries(controls).map(([key, input]) => [key,
    input.type === "number" ? input.valueAsNumber : key === "warnings" ?
      input.value.split(",").filter(item => item.trim()).map(Number) : input.value])), actions, title);
  return form;
}

function periodSettings(settings, actions) {
  const box = node("details", "", "a-subchart");
  box.append(node("summary", "Configure time periods"));
  const form = node("form", "", "a-settings");
  const input = node("textarea");
  input.rows = 5;
  input.value = settings.periods.map(period => `${period.name} | ${period.window}`).join("\n");
  form.append(field("One name and window set per line, separated by |", input));
  formSubmit(form, () => ({ periods: input.value.split("\n").filter(line => line.trim())
    .map(line => {
      const [name, window] = line.split("|");
      return { name: name.trim(), window: window?.trim() ?? "" };
    }) }), actions, "Save time periods");
  box.append(form);
  return box;
}

function forecastChart(report, tier) {
  const panel = card(`${tier.name} forecast`, tier.method || "A forecast needs more consistently observed days");
  const quota = report.quota;
  const targets = [...new Set([quota.start, quota.end, ...tier.actual.map(row => row[0]),
    ...tier.predicted.map(row => row[0]), ...(tier.exhaustion != null ? [tier.exhaustion] : [])])]
    .sort((a, b) => a - b);
  const actual = new Map(tier.actual);
  const predicted = new Map(tier.predicted);
  const dates = stampFormat(report.timezone, "short");
  mountPlot(panel, targets, [
    { name: "Observed", token: "--teal", values: targets.map(time => actual.get(time) ?? null) },
    { name: "Predicted", token: "--amber", dashed: true, values: targets.map(time => {
      if (predicted.has(time)) return predicted.get(time);
      if (tier.exhaustion === time && tier.predicted.length && time >= report.now) return tier.allowance;
      return null;
    }) },
    { name: "Recommended trajectory", token: "--violet", values: targets.map(time =>
      tier.allowance * (time - quota.start) / (quota.end - quota.start)) },
    { name: "Allowance", token: "--muted", values: targets.map(() => tier.allowance) },
    ...(tier.exhaustion != null ? [{ name: "Quota exhaustion", token: "--pink", dot: true,
      values: targets.map(time => time === tier.exhaustion ? tier.allowance : null) }] : []),
  ], { label: dates, title: `${tier.name} quota forecast`, timed: true, zoom: true });
  return panel;
}

export function Quota(report, actions) {
  const result = grid();
  const q = report.quota;
  const format = stampFormat(report.timezone);
  const setup = card("Quota configuration", "Allowances are in decimal GB. Separate time windows with commas.");
  setup.append(settingsForm(report.settings, actions, [
    ["monthlyGB", "Overall allowance (GB)"], ["extraGB", "Overall add-on (GB)"],
    ["billingDay", "Cycle start day"], ["currency", "Currency", "text"],
    ["dayGB", "Daytime allowance (GB)"], ["dayExtraGB", "Daytime add-on (GB)"],
    ["nightGB", "Nighttime allowance (GB)"], ["nightExtraGB", "Nighttime add-on (GB)"],
    ["dayWindows", "Daytime windows", "text"], ["nightWindows", "Nighttime windows", "text"],
    ["unlimitedWindows", "Unlimited windows", "text"], ["cost", "Cost per additional GB"],
    ["warnings", "Warning percentages", "text"], ["forecast", "Preferred forecasting method", "forecast"],
  ], "Save quota settings"));
  const context = card("Current billing cycle", `${format(q.start)} – ${format(q.end)} · ${number(q.daysRemaining)} days remaining`);
  context.append(note("Quota uses all monitored uplink traffic and the current billing cycle."));
  if (q.coverage != null && q.coverage < .98) context.append(note(
    `Observations cover ${percent(q.coverage * 100)} of elapsed cycle time. Recorded consumption can be lower than your ISP total.`));
  if (q.unlimitedBytes != null) context.append(note(`${bytes(q.unlimitedBytes)} excluded during unlimited windows.`));
  result.append(context);
  if (!q.tiers.length) result.append(empty(card("Quota overview"), "Configure an allowance to track metered usage and forecasts."));
  for (const tier of q.tiers) {
    const panel = card(`${tier.name} quota`, tier.method || "Waiting for sufficient forecast history");
    const header = node("div", "", "a-quota-progress");
    header.append(node("strong", `${bytes(tier.consumed)} / ${bytes(tier.allowance)}`), note(percent(tier.used)));
    if (tier.used != null) {
      const progress = node("progress");
      progress.max = 100;
      progress.value = Math.min(100, tier.used);
      progress.setAttribute("aria-label", `${tier.name} quota utilisation`);
      header.append(progress);
    }
    panel.append(header);
    if (tier.coverage != null && tier.coverage < .98) {
      panel.append(note(`Measured ${percent(tier.coverage * 100)} of elapsed metered time for this quota.`));
    }
    panel.append(metrics([
      ["Remaining", bytes(tier.remaining), "◔"], ["Average daily usage", bytes(tier.average), "÷"],
      ["Recommended per day", bytes(tier.recommended), "≈"], ["Projected consumption", bytes(tier.projected), "↗"],
      ["Estimated exhaustion", format(tier.exhaustion), "◷", tier.exhaustionDays == null ? null :
        `${number(tier.exhaustionDays)} days until exhaustion.`],
      ["Estimated extra cost", tier.extraCost == null ? dash : `${q.currency} ${number(tier.extraCost, 2)}`, "¤"],
    ]));
    if (tier.warnings.length) panel.append(insightsPanel("Quota warnings", tier.warnings));
    result.append(panel, forecastChart(report, tier));
  }
  result.append(setup);
  return result;
}

export function Advanced(report) {
  const result = grid();
  const interfaces = card("Network interfaces", "Individual monitored uplinks. VPN and physical layers can carry overlapping traffic.");
  if (!report.interfaces.length) empty(interfaces, "No matching per-interface history. Recording begins with this version for monitored uplinks.");
  else interfaces.append(table(["Interface", "Download", "Upload", "Total", "Average throughput", "Peak direction rate", "Active time"],
    report.interfaces.map(item => [item.name, bytes(item.rx), bytes(item.tx), bytes(item.total), speed(item.average),
      speed(item.peak), duration(item.active)])));
  const unsupported = card("Measurement availability");
  const metrics = [
    ["Protocol distribution", "Socket accounting reports per-app payload without a stored protocol breakdown."],
    ["Remote destinations", "Remote IP addresses and domains are not retained in Netter history."],
    ["Network reliability", "Uptime, disconnections, latency, jitter and packet loss require separate connectivity measurements."],
  ];
  for (const [title, copy] of metrics) {
    const row = node("div", "", "a-availability");
    row.append(node("h3", title), note(copy));
    unsupported.append(row);
  }
  const records = card("All-time records", "Retained history for the selected traffic scope and direction");
  const formats = { bytes, speed, duration, weekday: index => weekdays[index] ?? dash, hour };
  if (report.records.length) records.append(table(["Record", "Value", "Observed period", "Application"],
    report.records.map(([title, value, stamp, type, app]) => [title, formats[type](value),
      stampFormat(report.timezone, type === "speed" || title.includes("hourly") || type === "duration" ? "time" : "date")(stamp), app ?? dash])));
  else empty(records, "No historical records for the selected scope.");
  result.append(interfaces, unsupported, records, anomalyPanel(report));
  return result;
}
