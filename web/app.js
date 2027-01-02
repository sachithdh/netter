"use strict";

const el = id => document.getElementById(id);
const periods = { live: "LAST 5 MINUTES", "1h": "LAST HOUR", "24h": "LAST 24 HOURS", "7d": "LAST 7 DAYS", "30d": "LAST 30 DAYS" };
const titles = { overview: "Network usage", applications: "Applications", interfaces: "Interfaces", analytics: "Analytics" };
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const theme = getComputedStyle(document.documentElement);
const themeValue = name => theme.getPropertyValue(name).trim();
const chartColors = [themeValue("--teal"), themeValue("--violet")];
const canvas = el("plot");
const context = canvas.getContext("2d");
const sidebar = el("sidebar");
const sidebarToggle = el("sidebar-toggle");
const sidebarPreference = "netter.sidebarHidden";
const connectionText = el("connection-text");
const connectionDot = el("connection-dot");
let period = "1h";
let data = null;
let request = 0;
let refreshTimer;
let hover = null;
let page = "overview";
let sortBy = "total";
let ascending = false;

function bytes(value) {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const unit = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(value) / 3)));
  const scaled = value / 1000 ** unit;
  const digits = unit === 0 && scaled >= 1 ? 0 : scaled < 10 ? 2 : scaled < 100 ? 1 : 0;
  return `${Number(scaled.toFixed(digits))} ${units[unit]}`;
}

function speed(value) {
  return `${bytes(value)}/s`;
}

function time(stamp) {
  return timeFormat.format(stamp * 1000);
}

function element(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setSidebarHidden(hidden) {
  sidebar.hidden = hidden;
  const label = hidden ? "Show sidebar" : "Hide sidebar";
  sidebarToggle.setAttribute("aria-expanded", String(!hidden));
  sidebarToggle.setAttribute("aria-label", label);
  sidebarToggle.title = label;
}

function navigate() {
  const route = location.hash.slice(1);
  page = Object.hasOwn(titles, route) ? route : "overview";
  for (const name of Object.keys(titles)) el(name).hidden = name !== page;
  for (const link of document.querySelectorAll("nav a")) {
    if (link.dataset.page === page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  el("page-title").textContent = titles[page];
  document.querySelector(".toolbar").hidden = page === "analytics";
  window.dispatchEvent(new CustomEvent("netter:navigate", { detail: page }));
  if (data) render();
}

function availability() {
  return data.appActive ? "No application traffic recorded in this period." : data.appStatus;
}

function renderApplications() {
  const term = el("app-filter").value.toLocaleLowerCase().trim();
  const rows = data.apps.filter(([name]) => name.toLocaleLowerCase().includes(term));
  const compare = {
    name: (a, b) => a[0].localeCompare(b[0]),
    rx: (a, b) => a[1] - b[1],
    tx: (a, b) => a[2] - b[2],
    total: (a, b) => a[1] + a[2] - b[1] - b[2],
  }[sortBy];
  rows.sort((a, b) => (ascending ? compare(a, b) : compare(b, a)) || a[0].localeCompare(b[0]));
  el("app-rows").replaceChildren(...rows.map(([name, rx, tx]) => {
    const row = element("tr");
    row.append(element("td", name), element("td", bytes(rx)), element("td", bytes(tx)),
      element("td", bytes(rx + tx)));
    return row;
  }));
  el("app-empty").hidden = rows.length > 0;
  el("app-empty").textContent = term && data.apps.length ? "No matching applications." : availability();
  const relays = data.proxyRelays ?? [];
  const proxyDetail = el("proxy-detail");
  proxyDetail.hidden = !relays.length;
  if (relays.length) {
    const amount = relays.reduce((sum, [, rx, tx]) => sum + rx + tx, 0);
    proxyDetail.textContent = `Proxy relay traffic · ${bytes(amount)} recorded separately in the CSV export`;
  }
}

function renderTopApps() {
  const apps = data.apps.slice(0, 4);
  if (!apps.length) {
    el("top-apps").replaceChildren(element("p", availability(), "empty"));
    return;
  }
  const max = apps[0][1] + apps[0][2];
  el("top-apps").replaceChildren(...apps.map(([name, rx, tx]) => {
    const row = element("div", "", "mini-app");
    const label = element("span", name);
    label.title = name;
    const bar = element("div", "", "app-track");
    bar.setAttribute("aria-hidden", "true");
    for (const value of [rx, tx]) {
      const fill = element("i");
      fill.style.width = `${100 * value / max}%`;
      bar.append(fill);
    }
    row.append(label, element("strong", bytes(rx + tx)), bar);
    return row;
  }));
}

function renderHeatmap() {
  const key = date => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}-${date.getHours()}`;
  const byHour = new Map();
  let max = 1;
  for (const [stamp, total] of data.hours) {
    const hour = key(new Date(stamp * 1000));
    const value = (byHour.get(hour) || 0) + total;
    byHour.set(hour, value);
    max = Math.max(max, value);
  }
  const now = new Date();
  const cells = document.createDocumentFragment();
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    cells.append(element("span", dayFormat.format(day)));
    for (let hour = 0; hour < 24; hour += 1) {
      const hourDate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour);
      const cell = element("span", "", "heat-cell");
      const value = hourDate.getHours() === hour ? byHour.get(key(hourDate)) : undefined;
      if (hourDate > now) cell.dataset.future = "";
      if (value !== undefined) cell.dataset.level = value ? Math.ceil(4 * (value / max) ** .4) : 0;
      cell.title = `${dateFormat.format(day)} · ${String(hour).padStart(2, "0")}:00 · ${value === undefined ? "No sample" : bytes(value)}`;
      cells.append(cell);
    }
  }
  cells.append(element("span"));
  for (let hour = 0; hour < 24; hour += 1) {
    cells.append(element("span", hour % 6 === 0 ? `${String(hour).padStart(2, "0")}:00` : "", "heat-hour"));
  }
  el("heatmap").replaceChildren(cells);
}

function plot(hoverX = null) {
  if (!data || page !== "overview") return;
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const dpr = window.devicePixelRatio || 1;
  const pxWidth = Math.round(width * dpr);
  const pxHeight = Math.round(height * dpr);
  if (canvas.width !== pxWidth || canvas.height !== pxHeight) {
    canvas.width = pxWidth;
    canvas.height = pxHeight;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, width, height);
  const plotStyle = getComputedStyle(canvas);
  const fontSize = parseFloat(plotStyle.fontSize);
  context.font = `${plotStyle.fontSize} ${plotStyle.fontFamily}`;

  const points = data.series;
  const rates = points.map(row => row[3] ? [row[1] / row[3], row[2] / row[3]] : null);
  const max = Math.max(1, ...rates.filter(Boolean).flat());
  const magnitude = 10 ** Math.floor(Math.log10(max));
  const rounded = [1, 2, 5, 10].find(value => value * magnitude >= max) * magnitude;
  const axis = Array.from({ length: 5 }, (_, tick) => tick === 0 ? "0" : speed(rounded * tick / 4));
  const left = Math.ceil(Math.max(...axis.map(label => context.measureText(label).width))) + 8;
  const right = width - 5, top = 8, bottom = height - fontSize - 12;
  if (left >= right || top >= bottom) return;
  const x = index => left + (right - left) * index / Math.max(1, points.length - 1);
  const y = value => bottom - (bottom - top) * value / rounded;

  context.fillStyle = themeValue("--muted");
  context.strokeStyle = themeValue("--chart-grid");
  context.lineWidth = 1;
  context.textAlign = "right";
  context.textBaseline = "middle";
  for (let tick = 0; tick <= 4; tick += 1) {
    const value = rounded * tick / 4;
    const vertical = y(value);
    context.fillText(axis[tick], left - 6, vertical);
    context.beginPath();
    context.moveTo(left, vertical);
    context.lineTo(right, vertical);
    context.stroke();
  }
  context.textBaseline = "top";
  const ticks = width < 410 ? 3 : 4;
  for (let tick = 0; tick <= ticks; tick += 1) {
    const index = Math.round((points.length - 1) * tick / ticks);
    const timestamp = points[index][0];
    context.textAlign = tick === ticks ? "right" : tick === 0 ? "left" : "center";
    context.fillText(data.bucket >= 10800 ? dateFormat.format(timestamp * 1000) : time(timestamp), x(index), bottom + 6);
  }

  function trace(run, direction, color) {
    if (!run.length) return;
    const first = run[0], last = run.at(-1);
    const traceCurve = () => {
      context.lineTo(x(first), y(rates[first][direction]));
      for (let position = 1; position < run.length; position += 1) {
        const previous = run[position - 1], current = run[position];
        const middle = (x(previous) + x(current)) / 2;
        const nextY = y(rates[current][direction]);
        context.bezierCurveTo(middle, y(rates[previous][direction]), middle, nextY, x(current), nextY);
      }
    };

    const gradient = context.createLinearGradient(0, top, 0, bottom);
    gradient.addColorStop(0, color + (direction === 0 ? "55" : "32"));
    gradient.addColorStop(1, color + "02");
    context.beginPath();
    context.moveTo(x(first), bottom);
    traceCurve();
    context.lineTo(x(last), bottom);
    context.closePath();
    context.fillStyle = gradient;
    context.fill();
    context.strokeStyle = color;
    context.lineWidth = direction === 0 ? 1.7 : 1;
    context.setLineDash(direction === 0 ? [] : [2, 2]);
    context.beginPath();
    context.moveTo(x(first), y(rates[first][direction]));
    traceCurve();
    context.stroke();
    context.setLineDash([]);
    if (run.length === 1) {
      context.beginPath();
      context.arc(x(first), y(rates[first][direction]), 2.4, 0, 2 * Math.PI);
      context.fillStyle = color;
      context.fill();
    }
  }

  for (const direction of [1, 0]) {
    let run = [];
    rates.forEach((value, index) => {
      if (value) run.push(index);
      else { trace(run, direction, chartColors[direction]); run = []; }
    });
    trace(run, direction, chartColors[direction]);
  }
  if (rates.every(value => !value)) {
    context.fillStyle = themeValue("--subtle");
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.font = `${Math.max(10, fontSize)}px ${themeValue("--sans")}`;
    context.fillText("No interface samples in this period", (left + right) / 2, (top + bottom) / 2);
  }

  const tooltip = el("tooltip");
  tooltip.hidden = true;
  if (hoverX === null || hoverX < left || hoverX > right) return;
  const index = Math.round((hoverX - left) / (right - left) * (points.length - 1));
  if (!rates[index]) return;
  const [stamp] = points[index];
  const [rx, tx] = rates[index];
  context.beginPath();
  context.moveTo(x(index), top);
  context.lineTo(x(index), bottom);
  context.strokeStyle = themeValue("--chart-cursor");
  context.lineWidth = 1;
  context.stroke();
  tooltip.replaceChildren(element("strong", `${dateFormat.format(stamp * 1000)} · ${time(stamp)}`),
    element("div", `↓ ${speed(rx)}`), element("div", `↑ ${speed(tx)}`));
  tooltip.hidden = false;
  tooltip.style.left = `${Math.max(0, Math.min(width - tooltip.offsetWidth, x(index) - tooltip.offsetWidth - 8))}px`;
}

function render() {
  const total = data.rx + data.tx;
  const measured = data.series.some(row => row[3] > 0);
  const values = {
    "total-value": measured ? bytes(total) : "—",
    "rx-value": measured ? bytes(data.rx) : "—", "tx-value": measured ? bytes(data.tx) : "—",
    "peak-value": measured ? speed(data.peakRx) : "—", "donut-total": measured ? bytes(total) : "—",
    "rx-speed": data.interfaces.length ? `${speed(data.speed[0])} NOW` : "NO ACTIVE UPLINK",
    "tx-speed": data.interfaces.length ? `${speed(data.speed[1])} NOW` : "NO ACTIVE UPLINK",
    "rail-rx": data.interfaces.length ? speed(data.speed[0]) : "—",
    "rail-tx": data.interfaces.length ? speed(data.speed[1]) : "—",
    "rail-interfaces": data.interfaces.join(", ") || "None",
    "sample-time": `${data.sampleSeconds} s`, "app-status": data.appActive ? "Active" : "Inactive",
    "interface-mode": data.manual ? "MANUAL UPLINK SELECTION" : "AUTOMATIC UPLINK SELECTION",
    "app-description": data.appMethod === "ebpf" ? "TCP / UDP PAYLOAD · GROUPED BY EXECUTABLE NAME" :
      "OBSERVED TCP PAYLOAD · GROUPED BY EXECUTABLE NAME",
  };
  for (const [id, value] of Object.entries(values)) el(id).textContent = value;
  if (connectionText) {
    connectionText.textContent = data.issue ? "Interface counters unavailable" :
      data.interfaces.length ? `Local collector · updated ${time(data.updated)}` : "Local collector · no active uplink";
  }
  connectionDot?.classList.toggle("idle", Boolean(data.issue || !data.interfaces.length));
  const proxies = data.proxyListeners ?? [];
  const appStatus = el("app-status");
  appStatus.title = [data.appStatus, ...proxies].join(" · ");
  const methodLabel = data.appMethod === "ebpf" ? "eBPF active" : "TCP active";
  appStatus.textContent = proxies.length ? "Proxy detected" : data.appActive ? methodLabel : "Inactive";
  el("app-status").classList.toggle("good", data.appActive);

  el("events").replaceChildren(...data.events.map(([stamp, names]) => {
    const event = element("li");
    const copy = element("div");
    copy.append(element("strong", names.length ? `Monitoring ${names.join(", ")}` : "No active uplink"),
      element("small", `${dateFormat.format(stamp * 1000)} · ${time(stamp)}`));
    const icon = element("i", "⇄");
    icon.setAttribute("aria-hidden", "true");
    event.append(icon, copy);
    return event;
  }));
  if (page === "applications") {
    renderApplications();
  } else if (page === "interfaces") {
    const rows = data.available.map(name => {
      const monitored = data.interfaces.includes(name);
      const row = element("div", "", monitored ? "interface-row monitored" : "interface-row");
      row.append(element("span", name), element("span", monitored ? "Monitoring" : "Available"));
      return row;
    });
    el("interface-list").replaceChildren(...(rows.length ? rows : [element("p", "No external interfaces available.", "empty")]));
  } else if (page === "overview") {
    const share = total ? Math.round(100 * data.rx / total) : 0;
    el("rx-share").textContent = total ? `${share}%` : "—";
    el("tx-share").textContent = total ? `${100 - share}%` : "—";
    el("donut").style.setProperty("--share", `${share}%`);
    el("donut").classList.toggle("active", total > 0);
    el("donut").setAttribute("aria-label", total ? `Download ${share} percent, upload ${100 - share} percent` : "No traffic recorded");
    renderTopApps();
    renderHeatmap();
    plot(hover);
  }
}

async function refresh() {
  const token = ++request;
  clearTimeout(refreshTimer);
  try {
    const response = await fetch(`/api/usage?period=${period}`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const next = await response.json();
    if (token !== request) return;
    data = next;
    render();
    el("scope").textContent = periods[period];
    el("export").disabled = false;
  } catch {
    if (token !== request) return;
    if (connectionText) connectionText.textContent = "Waiting for local collector";
    connectionDot?.classList.add("idle");
  } finally {
    if (token === request) {
      const delay = document.hidden ? 30000 : ["live", "1h"].includes(period) ? 2500 : 8000;
      refreshTimer = setTimeout(refresh, delay);
    }
  }
}

function exportCsv() {
  if (!data) return;
  const csvText = value => {
    const text = String(value);
    const safe = /^\s*[=+\-@]|^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  const header = "type,timestamp,application,download_bytes,upload_bytes";
  const system = data.series.filter(row => row[3] > 0)
    .map(([stamp, rx, tx]) => `interface,${new Date(stamp * 1000).toISOString()},,${rx},${tx}`);
  const apps = data.apps.map(([name, rx, tx]) => `application,,${csvText(name)},${rx},${tx}`);
  const relays = (data.proxyRelays ?? []).map(([name, rx, tx]) => `proxy_relay,,${csvText(name)},${rx},${tx}`);
  const url = URL.createObjectURL(new Blob([[header, ...system, ...apps, ...relays].join("\r\n") + "\r\n"], { type: "text/csv" }));
  const link = element("a");
  link.href = url;
  link.download = `netter-${period}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

try {
  setSidebarHidden(localStorage.getItem(sidebarPreference) === "true");
} catch {
  // Keep the default when browser storage is unavailable.
}
sidebarToggle.addEventListener("click", () => {
  const hidden = !sidebar.hidden;
  setSidebarHidden(hidden);
  try {
    localStorage.setItem(sidebarPreference, String(hidden));
  } catch {
    // The toggle still works for the current page.
  }
});
sidebarToggle.hidden = false;

window.addEventListener("hashchange", navigate);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
document.querySelectorAll("[data-period]").forEach(button => button.addEventListener("click", () => {
  period = button.dataset.period;
  for (const option of document.querySelectorAll("[data-period]")) option.setAttribute("aria-pressed", String(option === button));
  el("export").disabled = true;
  refresh();
}));
document.querySelectorAll("[data-sort]").forEach(button => button.addEventListener("click", () => {
  ascending = sortBy === button.dataset.sort ? !ascending : button.dataset.sort === "name";
  sortBy = button.dataset.sort;
  for (const th of document.querySelectorAll("th[aria-sort]")) th.removeAttribute("aria-sort");
  button.closest("th").setAttribute("aria-sort", ascending ? "ascending" : "descending");
  if (data) renderApplications();
}));
el("app-filter").addEventListener("input", () => { if (data) renderApplications(); });
el("export").addEventListener("click", exportCsv);
canvas.addEventListener("pointermove", event => { hover = event.offsetX; plot(hover); });
canvas.addEventListener("pointerleave", () => { hover = null; plot(); });
new ResizeObserver(() => plot(hover)).observe(el("plot-frame"));
navigate();
refresh();
