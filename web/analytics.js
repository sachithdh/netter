import { button, bytes, card, empty, field, node, releaseCharts, select, stampFormat } from "./analytics-charts.js";

const page = document.getElementById("analytics");
const tabs = [
  ["overview", "Overview", "Overview"],
  ["patterns", "Usage Patterns", "UsagePatterns"],
  ["applications", "Applications", "Applications"],
  ["bandwidth", "Bandwidth", "Bandwidth"],
  ["quota", "Quota & Forecasting", "Quota"],
  ["advanced", "Advanced", "Advanced"],
];
const presets = [
  ["today", "Today"], ["yesterday", "Yesterday"], ["24h", "Last 24 Hours"], ["7d", "Last 7 Days"],
  ["30d", "Last 30 Days"], ["week", "This Week"], ["last-week", "Last Week"], ["month", "This Month"],
  ["last-month", "Last Month"], ["year", "This Year"], ["billing", "Current Billing Cycle"],
  ["custom", "Custom Date Range"],
];
const intervals = [["auto", "Automatic"], ["hourly", "Hourly"], ["daily", "Daily"], ["weekly", "Weekly"], ["monthly", "Monthly"]];
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const defaults = { preset: "7d", interval: "auto", direction: "both", interface: "", application: "",
  comparison: "1", timezone };
let filters = { ...defaults };
let chosen = "overview";
let report;
let controller;
let timer;
let active = false;
let initialized = false;

const intro = node("div", "", "a-intro");
const controls = node("div", "", "a-inline");
const summary = node("p", "Explore recorded network usage, activity, and billing forecasts.", "a-description");
const exportButton = node("a", "↓ Export CSV", "a-button");
exportButton.download = "netter-analytics.csv";
exportButton.setAttribute("aria-disabled", "true");
exportButton.addEventListener("click", event => {
  if (exportButton.getAttribute("aria-disabled") === "true") event.preventDefault();
});
const refreshButton = button("Refresh", () => load());
controls.append(refreshButton, exportButton);
intro.append(summary, controls);

const filterPanel = node("div", "", "card a-filters");
const preset = select(presets, filters.preset, value => update({ preset: value }));
const interfaceField = select([["", "All uplinks"]], "");
const applicationField = select([["", "All applications"]], "");
const direction = select([["both", "Both"], ["download", "Download"], ["upload", "Upload"]],
  filters.direction, value => update({ direction: value }));
const interval = select(intervals, filters.interval, value => update({ interval: value }));
const compare = node("input");
compare.type = "checkbox";
compare.checked = true;
compare.addEventListener("change", () => update({ comparison: compare.checked ? "1" : "0" }));
const from = node("input");
const to = node("input");
const formatDate = stampFormat(timezone, "iso");
for (const input of [from, to]) {
  input.type = "date";
  input.max = formatDate(Date.now() / 1000);
  input.addEventListener("change", () => update({ exactStart: null, exactEnd: null }));
}
const dates = node("div", "", "a-inline a-custom-dates");
dates.append(field("From", from), field("Through", to));
dates.hidden = true;
interfaceField.addEventListener("change", () => update({ interface: interfaceField.value, application: "" }));
applicationField.addEventListener("change", () => update({ application: applicationField.value, interface: "" }));
const row = node("div", "", "a-filter-row");
row.append(field("Date range", preset), field("Network interface", interfaceField), field("Application", applicationField),
  field("Traffic direction", direction), field("Granularity", interval));
const extras = node("div", "", "a-filter-extras");
extras.append(dates, field("Compare previous period", compare),
  button("Reset filters", () => {
    from.value = "";
    to.value = "";
    filters = { ...defaults };
    update({});
  }));
const filterInfo = node("p", `Local time · ${timezone}`, "a-note");
filterPanel.append(row, extras, filterInfo);

const tabList = node("div", "", "a-tabs");
tabList.setAttribute("role", "tablist");
tabList.setAttribute("aria-label", "Analytics sections");
const contents = node("div", "", "a-contents");
contents.id = "analytics-panel";
contents.tabIndex = 0;
contents.setAttribute("role", "tabpanel");
const status = node("p", "", "sr-only");
status.setAttribute("role", "status");
const tabButtons = tabs.map(([key, label]) => {
  const item = button(label, () => switchTab(key), "a-tab");
  item.id = `analytics-tab-${key}`;
  item.setAttribute("role", "tab");
  item.setAttribute("aria-controls", contents.id);
  tabList.append(item);
  return item;
});
tabList.addEventListener("keydown", event => {
  const current = tabs.findIndex(tab => tab[0] === chosen);
  const movement = { ArrowLeft: current - 1, ArrowRight: current + 1, Home: 0, End: tabs.length - 1 };
  if (!(event.key in movement)) return;
  const index = (movement[event.key] + tabs.length) % tabs.length;
  event.preventDefault();
  switchTab(tabs[index][0]);
  tabButtons[index].focus();
});

const dialog = node("dialog", "", "card a-dialog");
const dialogTitle = node("h2", "Period details");
dialogTitle.id = "a-dialog-title";
dialog.setAttribute("aria-labelledby", dialogTitle.id);
const details = node("div");
dialog.append(dialogTitle, details);
page.append(intro, filterPanel, tabList, status, contents, dialog);

function selectTab() {
  tabButtons.forEach((item, index) => {
    const selected = tabs[index][0] === chosen;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
  });
  contents.setAttribute("aria-labelledby", `analytics-tab-${chosen}`);
}

function switchTab(next) {
  if (next === chosen) return;
  chosen = next;
  selectTab();
  load();
}

function clear(container) {
  releaseCharts(container);
  container.replaceChildren();
}

function syncFilters() {
  for (const [input, key] of [[preset, "preset"], [interfaceField, "interface"], [applicationField, "application"],
    [direction, "direction"], [interval, "interval"]]) input.value = filters[key];
  compare.checked = filters.comparison === "1";
  dates.hidden = filters.preset !== "custom";
}

function update(updates) {
  if (updates.preset && updates.preset !== "custom") {
    filters.exactStart = null;
    filters.exactEnd = null;
  }
  Object.assign(filters, updates);
  syncFilters();
  controller?.abort();
  contents.setAttribute("aria-busy", "true");
  disableExport();
  clearTimeout(timer);
  timer = setTimeout(load, 180);
}

function disableExport() {
  exportButton.removeAttribute("href");
  exportButton.setAttribute("aria-disabled", "true");
}

function query() {
  const params = new URLSearchParams({ tab: chosen });
  for (const key of Object.keys(defaults)) params.set(key, filters[key]);
  if (filters.preset === "custom") {
    if (filters.exactStart !== null && filters.exactStart !== undefined) {
      params.set("start", filters.exactStart);
      params.set("end", filters.exactEnd);
    } else {
      if (!from.value || !to.value) throw new Error("Choose both dates to load the custom range.");
      if (from.value > to.value) throw new Error("The start date must be on or before the end date.");
      const next = new Date(`${to.value}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      params.set("start", from.value);
      params.set("end", next.toISOString().slice(0, 10));
    }
  }
  return params;
}

async function request(url, options = {}) {
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Request failed (HTTP ${response.status}).`);
  return payload;
}

function populate(input, values, placeholder, value) {
  const current = JSON.stringify(values);
  if (input.dataset.names !== current) {
    input.replaceChildren(new Option(placeholder, ""), ...values.map(name => new Option(name, name)));
    input.dataset.names = current;
  }
  input.value = value;
}

function skeleton() {
  const group = node("div", "", "a-skeletons");
  for (let index = 0; index < 4; index++) group.append(node("div", "", "card a-skeleton"));
  group.setAttribute("aria-hidden", "true");
  contents.append(group);
}

async function load() {
  if (!active) return;
  clearTimeout(timer);
  controller?.abort();
  const pending = new AbortController();
  controller = pending;
  disableExport();
  clear(contents);
  contents.setAttribute("aria-busy", "true");
  status.textContent = "Loading analytics.";
  try {
    const params = query();
    skeleton();
    const tab = tabs.find(([key]) => key === chosen);
    const [payload, components] = await Promise.all([
      request(`/api/analytics?${params}`, { signal: AbortSignal.any([pending.signal, AbortSignal.timeout(30000)]) }),
      import("./analytics-tabs.js"),
    ]);
    if (pending.signal.aborted) return;
    report = payload;
    populate(interfaceField, report.names.interfaces, "All uplinks", filters.interface);
    populate(applicationField, report.names.applications, "All applications", filters.application);
    clear(contents);
    const date = stampFormat(timezone, "time");
    filterInfo.textContent = `${date(report.start)} – ${date(report.end)} · ${timezone}`;
    contents.append(components[tab[2]](report, actions));
    exportButton.href = `/api/analytics/export?${params}`;
    exportButton.setAttribute("aria-disabled", "false");
    status.textContent = `${tab[1]} loaded.`;
  } catch (error) {
    if (pending.signal.aborted) return;
    clear(contents);
    const panel = empty(card("Analytics unavailable"), error.message);
    panel.append(button("Retry", load));
    contents.append(panel);
    status.textContent = error.message;
  } finally {
    if (controller === pending) contents.setAttribute("aria-busy", "false");
  }
}

function inspectDate(date) {
  from.value = date;
  to.value = date;
  update({ preset: "custom", interval: "hourly", exactStart: null, exactEnd: null });
}

const actions = {
  get filters() { return filters; },
  clear,
  application(name) {
    filters.application = name;
    filters.interface = "";
    syncFilters();
    if (chosen === "applications") load();
    else switchTab("applications");
  },
  inspectDate,
  inspect(stamp, row, next) {
    const start = Math.max(stamp, report.start);
    const end = Math.min(next ?? report.end, report.end);
    const format = stampFormat(timezone, "time");
    details.replaceChildren(
      node("p", `${format(start)} – ${format(end)}`, "a-note"),
      node("p", row[1] === null ? "No observations in this interval." :
        `Download ${bytes(row[1])} · Upload ${bytes(row[2])}`),
    );
    if (end > start && end - start > 3600) details.append(button("View hourly data", () => {
      dialog.close();
      from.value = formatDate(start);
      to.value = formatDate(end - 1);
      update({ preset: "custom", interval: "hourly", exactStart: start, exactEnd: end });
    }));
    details.append(button("Close", () => dialog.close()));
    if (!dialog.open) dialog.showModal();
  },
  async save(values) {
    await request("/api/analytics/settings", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(values),
    });
    await load();
    status.textContent = "Analytics settings saved.";
  },
};

function show(isActive) {
  if (isActive === active) return;
  active = isActive;
  if (active) {
    if (!initialized) {
      selectTab();
      syncFilters();
      initialized = true;
    }
    load();
  } else {
    controller?.abort();
    clearTimeout(timer);
    if (dialog.open) dialog.close();
  }
}

window.addEventListener("netter:navigate", event => show(event.detail === "analytics"));
show(location.hash === "#analytics");
