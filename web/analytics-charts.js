export const directions = ["Download", "Upload"];
export const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
export const palette = ["--teal", "--violet", "--cyan", "--amber", "--pink", "--muted"];
export const dash = "—";

export function node(tag, copy = "", className = "") {
  const result = document.createElement(tag);
  if (copy !== "") result.textContent = copy;
  if (className) result.className = className;
  return result;
}

export function button(copy, action, className = "a-button") {
  const item = node("button", copy, className);
  item.type = "button";
  item.addEventListener("click", action);
  return item;
}

export function number(value, decimals = 1) {
  return Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: decimals }).format(value) : dash;
}

function units(value, labels) {
  if (!Number.isFinite(value)) return dash;
  const index = Math.min(labels.length - 1, Math.max(0, Math.floor(Math.log10(Math.abs(value) || 1) / 3)));
  const amount = value / 1000 ** index;
  return `${number(amount, index === 0 ? 0 : 2)} ${labels[index]}`;
}

export const bytes = value => units(value, ["B", "KB", "MB", "GB", "TB", "PB", "EB"]);
export const speed = value => units(value, ["bps", "Kbps", "Mbps", "Gbps", "Tbps"]);
export const percent = value => Number.isFinite(value) ? `${number(value)}%` : dash;
export const signed = (value, format = percent) => {
  if (!Number.isFinite(value)) return dash;
  if (format === percent && Math.abs(value) < .05) return percent(0);
  return `${value > 0 ? "+" : ""}${format(value)}`;
};
export const sum = row => Number.isFinite(row?.[1]) ? row[1] + row[2] : null;
export const hour = value => Number.isInteger(value) ? `${String(value).padStart(2, "0")}:00` : dash;
export const duration = value => {
  if (!Number.isFinite(value)) return dash;
  if (value >= 3600) return `${number(value / 3600)} h`;
  if (value >= 60) return `${number(value / 60)} min`;
  return `${number(value)} s`;
};

export function stampFormat(zone, style = "date") {
  const parts = {
    date: { month: "short", day: "numeric", year: "numeric" },
    short: { month: "short", day: "numeric" },
    time: { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" },
    precise: { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" },
    iso: { year: "numeric", month: "2-digit", day: "2-digit" },
  };
  const format = new Intl.DateTimeFormat(style === "iso" ? "sv-SE" : undefined, { timeZone: zone, ...parts[style] });
  return stamp => Number.isFinite(stamp) ? format.format(stamp * 1000) : dash;
}

export function select(options, value, onChange) {
  const field = node("select");
  for (const [key, label] of options) {
    const option = node("option", label);
    option.value = key;
    field.append(option);
  }
  field.value = value;
  if (onChange) field.addEventListener("change", () => onChange(field.value));
  return field;
}

export function field(title, control) {
  const label = node("label", "", "a-field");
  label.append(node("span", title), control);
  return label;
}

export function card(title, subtitle = "", span = "") {
  const panel = node("article", "", `card a-card ${span}`);
  panel.append(node("h2", title));
  if (subtitle) panel.append(node("p", subtitle, "a-note"));
  return panel;
}

export function empty(parent, copy = "No observations for the selected filters.") {
  parent.append(node("p", copy, "a-empty"));
  return parent;
}

export function table(headers, rows) {
  const wrap = node("div", "", "a-table-wrap");
  wrap.tabIndex = 0;
  wrap.setAttribute("role", "region");
  wrap.setAttribute("aria-label", "Scrollable data table");
  const grid = node("table");
  const header = grid.createTHead().insertRow();
  for (const title of headers) {
    const cell = node("th");
    cell.scope = "col";
    cell.append(title);
    header.append(cell);
  }
  const body = grid.createTBody();
  for (const row of rows) {
    const entry = body.insertRow();
    for (const value of row) entry.insertCell().append(value ?? dash);
  }
  wrap.append(grid);
  return wrap;
}

export function metrics(items) {
  const layout = node("div", "", "a-metrics");
  for (const [title, value, icon, hint, change, history, token = "--teal"] of items) {
    const tile = node("article", "", "card a-metric");
    const heading = node("div", "", "a-metric-heading");
    heading.append(node("h3", title));
    if (icon) {
      const symbol = node("span", icon);
      symbol.style.color = `var(${token})`;
      symbol.setAttribute("aria-hidden", "true");
      heading.append(symbol);
    }
    tile.append(heading, node("strong", value));
    if (hint) {
      const detail = node("span", "ⓘ", "a-info");
      detail.tabIndex = 0;
      detail.title = hint;
      detail.setAttribute("aria-label", hint);
      detail.dataset.hint = hint;
      heading.append(detail);
    }
    if (change !== undefined && change !== null) {
      tile.append(node("small", `${signed(change)} vs previous`, "a-note"));
    }
    if (history?.filter(Number.isFinite).length > 1) {
      const spark = node("div", "", "a-spark");
      tile.append(spark);
      mountPlot(spark, history.map((_, index) => index), [{ values: history, token }], { spark: true });
    }
    layout.append(tile);
  }
  return layout;
}

export function mountPlot(panel, x, datasets, options = {}) {
  const { format = bytes, label = String, onInspect, zoom = false, spark = false, reference,
    mode = "line", title = "Chart", timed = false, step = Infinity, stacked = true } = options;
  if (!x.length || !datasets.some(set => set.values.some(Number.isFinite))) {
    empty(panel);
    return;
  }
  const frame = node("div", "", spark ? "a-spark-frame" : "a-plot");
  const canvas = node("canvas");
  const tooltip = node("div", "", "plot-tooltip a-chart-tooltip");
  tooltip.hidden = true;
  if (spark) canvas.setAttribute("aria-hidden", "true");
  else {
    canvas.tabIndex = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${title}. Use arrow keys to inspect points${onInspect ? " and Enter for details" : ""}.`);
    tooltip.setAttribute("role", "status");
  }
  frame.append(canvas, tooltip);
  panel.append(frame);
  const ctx = canvas.getContext("2d");
  const enabled = datasets.map(() => true);
  let first = 0;
  let last = x.length - 1;
  let focus = null;
  let geometry = null;
  const selected = () => datasets.filter((set, index) => enabled[index]);
  const color = name => getComputedStyle(panel).getPropertyValue(name).trim();

  function draw() {
    if (!panel.isConnected) return;
    const width = frame.clientWidth;
    const height = frame.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(2, devicePixelRatio);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.fillStyle = color("--surface");
    ctx.fillRect(0, 0, width, height);
    const left = spark ? 0 : 63;
    const right = width - (spark ? 0 : 13);
    const top = spark ? 1 : 9;
    const bottom = height - (spark ? 1 : 27);
    const active = selected();
    const count = last - first + 1;
    const values = active.flatMap(set => set.values.slice(first, last + 1)).filter(Number.isFinite);
    const stacks = mode === "bar" && stacked ? x.slice(first, last + 1).map((_, offset) =>
      active.filter(set => !set.overlay).reduce((sum, set) => sum + (set.values[first + offset] ?? 0), 0)) : [];
    const max = [...values, ...stacks, reference ?? 0].reduce((peak, value) => Math.max(peak, value), 1);
    const peak = max * (spark ? 1 : 1.10);
    const gutter = mode === "bar" ? (right - left) / count : 0;
    const position = index => timed && x[last] !== x[first] ?
      left + (right - left) * (x[index] - x[first]) / (x[last] - x[first]) :
      left + (gutter ? (index - first + .5) * gutter : (right - left) * (count === 1 ? .5 : (index - first) / (count - 1)));
    const vertical = value => bottom - value / peak * (bottom - top);
    geometry = { position, left, right, top, bottom, width };
    ctx.font = `11px ${color("--sans")}`;
    if (!spark) {
      for (let tick = 0; tick <= 4; tick++) {
        const value = max * tick / 4;
        const y = vertical(value);
        ctx.strokeStyle = color("--chart-grid");
        ctx.fillStyle = color("--subtle");
        ctx.textAlign = "right";
        ctx.fillText(format(value), left - 6, y + 3, left - 8);
        ctx.beginPath();
        ctx.moveTo(left, y);
        ctx.lineTo(right, y);
        ctx.stroke();
      }
      const ticks = Math.min(count - 1, Math.max(1, Math.floor((right - left) / 90)));
      for (let tick = 0; tick <= ticks; tick++) {
        const index = ticks ? first + Math.round(tick / ticks * (last - first)) : first;
        const text = label(x[index], index);
        ctx.fillStyle = color("--subtle");
        ctx.textAlign = "center";
        const padding = ctx.measureText(text).width / 2 + 4;
        ctx.fillText(text, Math.max(padding, Math.min(width - padding, position(index))), bottom + 18);
      }
    }
    if (Number.isFinite(reference)) {
      ctx.strokeStyle = color("--muted");
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(left, vertical(reference));
      ctx.lineTo(right, vertical(reference));
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (mode === "bar") {
      const bars = active.filter(set => !set.overlay);
      for (let index = first; index <= last; index++) {
        let baseline = 0;
        const barWidth = Math.max(1, gutter * .65 / (stacked ? 1 : Math.max(1, bars.length)));
        for (const [offset, dataset] of bars.entries()) {
          const value = dataset.values[index];
          if (!Number.isFinite(value)) continue;
          const center = position(index) + (stacked ? 0 : (offset - (bars.length - 1) / 2) * barWidth);
          ctx.fillStyle = color(dataset.token);
          ctx.fillRect(center - barWidth / 2, vertical(baseline + value),
            barWidth, value ? vertical(baseline) - vertical(baseline + value) : 1);
          if (stacked) baseline += value;
        }
      }
    }
    for (const dataset of active.filter(set => mode !== "bar" || set.overlay)) {
      ctx.strokeStyle = color(dataset.token);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = spark ? 1.4 : 2;
      ctx.setLineDash(dataset.dashed ? [6, 5] : []);
      ctx.beginPath();
      let connected = false;
      for (let index = first; index <= last; index++) {
        const value = dataset.values[index];
        if (!Number.isFinite(value)) {
          connected = false;
          continue;
        }
        if (connected && x[index] - x[index - 1] <= step) ctx.lineTo(position(index), vertical(value));
        else ctx.moveTo(position(index), vertical(value));
        connected = true;
      }
      ctx.stroke();
      ctx.setLineDash([]);
      if (dataset.dot || count <= 1) {
        for (let index = first; index <= last; index++) {
          const value = dataset.values[index];
          if (!Number.isFinite(value)) continue;
          ctx.beginPath();
          ctx.arc(position(index), vertical(value), dataset.dot ? 3.6 : 2.3, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    if (focus !== null) {
      ctx.strokeStyle = color("--chart-cursor");
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(position(focus), top);
      ctx.lineTo(position(focus), bottom);
      ctx.stroke();
    }
  }

  function inspect(index) {
    focus = index;
    draw();
    if (!geometry || index === null) {
      tooltip.hidden = true;
      return;
    }
    tooltip.replaceChildren(node("strong", options.hoverLabel?.(x[index], index) ?? label(x[index], index)));
    for (const set of selected()) tooltip.append(node("div", `${set.name} · ${format(set.values[index])}`));
    tooltip.hidden = false;
    tooltip.style.left = `${Math.max(2, Math.min(geometry.width - tooltip.offsetWidth - 2, geometry.position(index) - 18))}px`;
  }

  const nearest = px => {
    if (!geometry) return null;
    let index = first;
    while (index < last && px > (geometry.position(index) + geometry.position(index + 1)) / 2) index++;
    return index;
  };
  if (!spark) {
    canvas.addEventListener("pointermove", event => inspect(nearest(event.offsetX)));
    canvas.addEventListener("pointerleave", () => inspect(null));
    canvas.addEventListener("blur", () => inspect(null));
    if (onInspect) canvas.addEventListener("click", event => {
      const index = nearest(event.offsetX);
      if (index !== null) onInspect(x[index], index);
    });
    canvas.addEventListener("keydown", event => {
      if (event.key === "Enter" && onInspect && focus !== null) onInspect(x[focus], focus);
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      inspect(event.key === "Home" ? first : event.key === "End" ? last :
        Math.max(first, Math.min(last, (focus ?? first) + (event.key === "ArrowLeft" ? -1 : 1))));
    });

    const legend = node("div", "", "a-chart-controls");
    for (const [index, set] of datasets.entries()) {
      if (set.legend === false) continue;
      const toggle = button(set.name, () => {
        enabled[index] = !enabled[index];
        toggle.setAttribute("aria-pressed", enabled[index]);
        inspect(focus);
      });
      toggle.setAttribute("aria-pressed", "true");
      const dot = node("i");
      dot.style.background = `var(${set.token})`;
      toggle.prepend(dot);
      legend.append(toggle);
    }
    if (Number.isFinite(reference)) legend.append(node("span", "Dashed guide · average", "a-note"));
    if (zoom && x.length > 4) {
      const changeZoom = factor => {
        const available = last - first + 1;
        const middle = focus ?? Math.floor((first + last) / 2);
        const count = Math.min(x.length, Math.max(4, Math.round(available * factor)));
        first = Math.max(0, Math.min(x.length - count, middle - Math.floor(count / 2)));
        last = first + count - 1;
        inspect(null);
      };
      legend.append(button("Zoom in", () => changeZoom(.5)), button("Zoom out", () => changeZoom(2)));
      legend.append(button("Earlier", () => {
        const move = Math.min(first, Math.max(1, Math.floor((last - first + 1) / 2)));
        first -= move;
        last -= move;
        inspect(null);
      }), button("Later", () => {
        const move = Math.min(x.length - 1 - last, Math.max(1, Math.floor((last - first + 1) / 2)));
        first += move;
        last += move;
        inspect(null);
      }));
    }
    legend.append(button("Expand chart", event => {
      const expanded = panel.classList.toggle("a-expanded");
      event.currentTarget.textContent = expanded ? "Collapse chart" : "Expand chart";
      event.currentTarget.setAttribute("aria-expanded", String(expanded));
    }));
    legend.append(button("Save PNG", () => {
      canvas.toBlob(blob => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const link = node("a");
        link.href = url;
        link.download = `netter-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }, "image/png");
    }));
    panel.append(legend);
  }
  resizeCallbacks.set(frame, draw);
  resizeObserver.observe(frame);
}

const resizeCallbacks = new WeakMap();
const resizeObserver = new ResizeObserver(entries => {
  for (const entry of entries) resizeCallbacks.get(entry.target)?.();
});

export function releaseCharts(container) {
  for (const frame of container.querySelectorAll(".a-plot, .a-spark-frame")) resizeObserver.unobserve(frame);
}

export function donut(panel, parts, format = bytes) {
  const sum = parts.reduce((total, part) => total + (part[1] ?? 0), 0);
  if (!sum) return empty(panel, parts.some(part => part[1] !== null) ? "Recorded traffic totals zero." : "No observed traffic.");
  const graphic = node("div", "", "donut a-donut");
  let offset = 0;
  const gradients = parts.map((part, index) => {
    const next = offset + part[1] / sum * 100;
    const segment = `var(${part[2] || palette[index % palette.length]}) ${offset}% ${next}%`;
    offset = next;
    return segment;
  });
  graphic.style.background = `conic-gradient(${gradients.join(", ")})`;
  const center = node("div", "", "donut-center");
  center.append(node("strong", format(sum)), node("small", "Total"));
  graphic.append(center);
  const legend = node("div", "", "a-donut-legend");
  for (const [index, part] of parts.entries()) {
    const row = node("div");
    const label = node("span", part[0]);
    const dot = node("i");
    dot.style.background = `var(${part[2] || palette[index % palette.length]})`;
    label.prepend(dot);
    row.append(label, node("b", `${format(part[1])} · ${percent(part[1] / sum * 100)}`));
    legend.append(row);
  }
  panel.append(graphic, legend);
  return panel;
}

export function heatLegend() {
  const legend = node("div", "", "a-heat-legend");
  legend.append(node("span", "No observation"), node("i", "", "a-heat-missing"), node("span", "Zero"));
  for (const level of [0, 25, 50, 75, 100]) {
    const swatch = node("i");
    swatch.style.setProperty("--intensity", `${level}%`);
    legend.append(swatch);
  }
  legend.append(node("span", "Higher usage"));
  return legend;
}
