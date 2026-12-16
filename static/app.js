const byId = (id) => document.getElementById(id);
const value = (id) => byId(id).value;
const number = (id) => byId(id).valueAsNumber;
const roman = ["", "I", "II", "III", "IV", "V"];
const palette = [null, "#67a984", "#bed45b", "#f2cb48", "#ed8a45", "#c94847"];
const unknown = "#a9afad";
const mixed = "#9c89b2";
const coverPalette = {
  10: ["#398763", "Деревья"], 20: ["#92a758", "Кустарники"], 30: ["#bdcf74", "Травы"],
  40: ["#dac466", "Пашня"], 50: ["#a66677", "Застройка"], 60: ["#c89468", "Грунт"],
  70: ["#e8ecf3", "Снег и лёд"], 80: ["#54a2bf", "Вода"], 90: ["#65a7a4", "Болота"],
  95: ["#227961", "Мангры"], 100: ["#b2a970", "Мхи и лишайники"],
};
const weatherLabels = ["Отсутствует", "Малая", "Средняя", "Высокая", "Чрезвычайная"];
const naturalLabels = ["Очень высокая", "Высокая", "Средняя", "Ниже средней", "Низкая"];
const assessment = byId("assessment");
const result = byId("result");
const map = new AssessmentMap(byId("map"), chooseOnMap);
let mode = "point";
let firstCorner = null;
let lastArea = null;
let lastPoint = null;
let revision = 0;
const pointIds = ["lat", "lon"];
const areaIds = ["south", "west", "north", "east"];

function element(tag, text, parent, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function details(parent, entries) {
  const list = element("dl", "", parent);
  for (const [label, value] of entries) {
    element("dt", label, list);
    element("dd", value, list);
  }
}

function updateModeNote() {
  byId("mode-note").textContent = byId("demo").checked
    ? "В деморежиме используются синтетические данные."
    : "Погода из Open-Meteo. Без указанной даты берутся последние завершённые местные сутки.";
}

function resetResult() {
  lastArea = null;
  lastPoint = null;
  revision += 1;
  byId("calculate").disabled = false;
  map.features = [];
  map.refinements = [];
  map.samples = [];
  map.forestZones = [];
  map.hazardZones = [];
  byId("map-readout").textContent = "";
  result.replaceChildren();
}

function setMode(next) {
  mode = next;
  resetResult();
  firstCorner = null;
  map.selection = null;
  map.outline = [];
  map.drawing = false;
  byId("draw-outline").textContent = "Нарисовать контур";
  byId("pan-mode").setAttribute("aria-pressed", false);
  map.point = null;
  const isPoint = next === "point";
  map.areaMode = !isPoint;
  byId("point-mode").setAttribute("aria-pressed", isPoint);
  byId("area-mode").setAttribute("aria-pressed", !isPoint);
  byId("form-title").textContent = isPoint ? "Оценка по точке" : "Оценка по области";
  byId("map-hint").textContent = isPoint
    ? "Нажмите на карту, чтобы выбрать точку. Перетаскивайте карту для перемещения."
    : "Протяните прямоугольник по карте или укажите два противоположных угла.";
  for (const [id, active] of [["point-fields", isPoint], ["area-fields", !isPoint]]) {
    byId(id).hidden = !active;
    byId(id).querySelectorAll("input,select").forEach((input) => { input.disabled = !active; });
  }
  updateOutlineTools();
  map.draw();
}

function chooseOnMap([lat, lon]) {
  const sample = sampleAt(lat, lon);
  if (sample) {
    showAreaSample(sample, true);
    return;
  }
  if (byId("pan-mode").getAttribute("aria-pressed") === "true") return;
  if (mode === "point") {
    pointIds.forEach((id, index) => { byId(id).value = [lat, lon][index].toFixed(6); });
    map.showPoint(number("lat"), number("lon"));
    assessment.requestSubmit();
    return;
  }
  const cell = !firstCorner && map.features.find((feature) => {
    const [sw, , ne] = feature.geometry.coordinates[0];
    return sw[1] <= lat && lat < ne[1] && sw[0] <= lon && lon < ne[0];
  });
  if (cell) {
    showEstimate(cell.properties, "Ячейка", map.datasetDemo);
    return;
  }
  if (!firstCorner) {
    firstCorner = [lat, lon];
    map.point = firstCorner;
    byId("map-hint").textContent = "Теперь укажите противоположный угол.";
    map.draw();
    return;
  }
  const bounds = [Math.min(lat, firstCorner[0]), Math.min(lon, firstCorner[1]),
                  Math.max(lat, firstCorner[0]), Math.max(lon, firstCorner[1])];
  map.onRectangle(bounds);
}

map.onRectangle = (bounds) => {
  resetResult();
  firstCorner = null;
  map.point = null;
  map.outline = [];
  map.selection = bounds;
  areaIds.forEach((id, index) => { byId(id).value = bounds[index]; });
  byId("map-hint").textContent = "Область выбрана. Нажмите «Рассчитать» или нарисуйте контур леса.";
  map.draw();
};

function updateOutlineTools() {
  byId("outline-tools").hidden = mode !== "area" || value("forest-mode") !== "manual";
}

function contains(ring, lat, lon) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [x, y] = ring[i];
    const [previousX, previousY] = ring[j];
    if ((y > lat) !== (previousY > lat) &&
        lon < x + (previousX - x) * (lat - y) / (previousY - y)) inside = !inside;
  }
  return inside;
}

function sampleAt(lat, lon) {
  if (!map.samples.length) return null;
  const [x, y] = map.project(lat, lon);
  let nearest = null;
  let best = 12;
  for (const sample of map.samples) {
    const [sx, sy] = map.project(sample.lat, sample.lon);
    const distance = Math.hypot(sx - x, sy - y);
    if (distance < best) { nearest = sample; best = distance; }
  }
  if (nearest) return nearest;
  const zone = map.forestZones.findIndex(({coordinates: [outer, ...holes]}) =>
    contains(outer, lat, lon) && !holes.some((ring) => contains(ring, lat, lon)));
  if (zone < 0) return null;
  best = Infinity;
  for (const sample of map.samples) {
    if (sample.component !== zone + 1) continue;
    const [sx, sy] = map.project(sample.lat, sample.lon);
    const distance = Math.hypot(sx - x, sy - y);
    if (distance < best) { nearest = sample; best = distance; }
  }
  return nearest;
}

map.onHover = ([lat, lon]) => {
  const sample = sampleAt(lat, lon);
  const weather = sample?.weather;
  const mark = weather?.class ? roman[weather.class] : weather ? `от ${roman[weather.minimum_class]}` : "нет данных";
  byId("map-readout").textContent = sample
    ? `Ближайшая проба · ${sample.lat.toFixed(5)}, ${sample.lon.toFixed(5)} · ${sample.forest.type || sample.land_cover.label} · класс ${mark}`
    : `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
};

function colorFor(properties) {
  switch (value("layer")) {
    case "natural": return palette[6 - properties.forest.natural_class] || unknown;
    case "cover":
      if (properties.land_cover.type === "mixed") return mixed;
      return coverPalette[properties.land_cover.code]?.[0] || unknown;
    default: return palette[properties.weather?.class] || unknown;
  }
}

function updateLegend() {
  const layer = value("layer");
  const legend = byId("legend");
  legend.replaceChildren();
  const values = layer === "cover" ? Object.values(coverPalette) : roman.slice(1).map((mark, index) => {
    const natural = layer === "natural";
    const label = (natural ? naturalLabels : weatherLabels)[index];
    return [palette[natural ? 5 - index : index + 1], `${mark} · ${label.toLowerCase()}`];
  });
  if (layer === "cover") values.push([mixed, "Смешанное покрытие"]);
  values.push([unknown, "Нет класса или данных"]);
  for (const [color, label] of values) {
    const item = element("span", "", legend);
    element("i", "", item).style.backgroundColor = color;
    item.append(document.createTextNode(label));
  }
  map.color = colorFor;
  map.draw();
}

function showEstimate(data, title, demo, target = result) {
  target.replaceChildren();
  const heading = element("h3", title + (demo ? " · демо" : ""), target);
  const position = data.center ?? data;
  const entries = [
    ["Координаты", `${position.lat.toFixed(5)}, ${position.lon.toFixed(5)}`],
    ["Покрытие", data.land_cover.label],
    ["Тип леса", data.forest.type ?? "Нет данных"],
    ["Природный класс", roman[data.forest.natural_class] || "Нет данных"],
  ];
  if (data.land_samples) {
    const count = data.land_samples.filter((code) => code !== null).length;
    const trees = data.land_samples.filter((code) => code === 10).length;
    entries.push(["Древесный покров в пробах", count ? `${trees} из ${count}` : "Нет данных"]);
  }
  const weather = data.weather;
  if (weather) {
    entries.push(["Дата погоды", weather.date],
      ["Класс по погоде", weather.class ? roman[weather.class] : `От ${roman[weather.minimum_class]}`],
      ["Комплексный показатель", `${weather.history_complete ? "" : "≥ "}${weather.index.toFixed(1)}`],
      ["Температура в 12:00", `${weather.temperature_c.toFixed(1)} °C`],
      ["Точка росы", `${weather.dew_point_c.toFixed(1)} °C`],
      ["Осадки за сутки", `${weather.precipitation_mm} мм`]);
    if (data.weather_node) {
      entries.push(["Узел погоды", `${data.weather_node.lat.toFixed(4)}, ${data.weather_node.lon.toFixed(4)}`]);
    }
  }
  details(target, entries);
  if (weather?.steps?.length) {
    const breakdown = element("details", "", target, "breakdown");
    breakdown.open = true;
    element("summary", "Пошаговый расчёт погодного класса", breakdown);
    element("p", "Точка росы: γ = ln(RH/100) + 17,625 × T/(243,04 + T), Td = 243,04 × γ/(17,625 − γ). Если точка росы задана, используется её значение.", breakdown);
    const scroller = element("div", "", breakdown, "breakdown-table");
    scroller.tabIndex = 0;
    scroller.setAttribute("role", "region");
    scroller.setAttribute("aria-label", "Таблица расчёта по дням");
    const table = element("table", "", scroller);
    const header = element("tr", "", element("thead", "", table));
    for (const label of ["Дата", "Влажность", "Осадки", "Вклад в показатель"]) {
      element("th", label, header).scope = "col";
    }
    const rows = element("tbody", "", table);
    for (const day of weather.steps) {
      const row = element("tr", "", rows);
      const reset = day.date === weather.rain_reset_date ? " · начало периода" : "";
      for (const item of [day.date + reset, day.humidity_pct == null ? "—" : `${day.humidity_pct.toFixed(2)}%`,
           `${day.precipitation_mm} мм`,
           `max(0, ${day.temperature_c.toFixed(2)}) × max(0, ${day.temperature_c.toFixed(2)} − (${day.dew_point_c})) ≈ ${day.contribution}`]) {
        element("td", item, row);
      }
    }
    const label = weather.class ? roman[weather.class] : `от ${roman[weather.minimum_class]}`;
    element("p", `Сумма вкладов ≈ ${weather.index}. Класс ${label}. Верхние границы I–IV: 300, 1000, 4000, 10000. Выше 10000 — V.`, breakdown);
  }
  if (data.weather_error) element("p", data.weather_error, target, "status");
  if (weather && !weather.history_complete) {
    element("p", `За ${weather.days_used} дней не найден день с осадками более 3 мм.`, target, "status");
  }
  return heading;
}

async function post(path, body) {
  const response = await fetch(path, {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) {
    const error = data.detail;
    const message = Array.isArray(error) ? error.map((item) => `${item.loc.at(-1)} · ${item.msg}`).join(". ") : error;
    throw new Error(message || "Сервис не смог выполнить расчёт.");
  }
  return data;
}

assessment.addEventListener("submit", async (event) => {
  event.preventDefault();
  resetResult();
  const submittedRevision = revision;
  const submittedMode = mode;
  const demo = byId("demo").checked;
  const body = {demo, date_of_assessment: value("date") || null};
  if (mode === "point") {
    body.lat = number("lat");
    body.lon = number("lon");
    body.forest_type = value("forest-type").trim() || null;
    body.natural_class = Number(value("natural-class")) || null;
    map.showPoint(body.lat, body.lon);
  } else {
    areaIds.forEach((id) => { body[id] = number(id); });
    body.forest_mode = value("forest-mode");
    body.forest_type = value("area-forest-type").trim() || null;
    body.natural_class = Number(value("area-natural-class")) || null;
    body.detail_m = number("detail-m");
    body.sample_count = number("sample-count");
    body.refinement_km = number("refinement-km");
    if (body.forest_mode === "manual") {
      const vertices = map.outline.map(([lat, lon]) => [lon, lat]);
      body.outline = vertices.filter((point, index) => index === 0 ||
        point.some((coordinate, axis) => coordinate !== vertices[index - 1][axis]));
      body.refine_outline = byId("refine-outline").checked;
      stopDrawing();
    }
    map.draw();
  }
  byId("calculate").disabled = true;
  element("p", demo ? "Считаем демо-оценку…" : "Запрашиваем данные для расчёта…", result, "status");
  try {
    const data = await post(`/api/${submittedMode}`, body);
    if (revision !== submittedRevision) return;
    if (submittedMode === "point") {
      lastPoint = data;
      showEstimate(data, "Результат по точке", data.demo);
    } else {
      showAreaResult(data, areaIds.map((id) => body[id]));

    }
  } catch (error) {
    if (revision === submittedRevision) {
      result.replaceChildren();
      element("p", error.message, result, "status");
    }
  } finally {
    if (revision === submittedRevision) byId("calculate").disabled = false;
  }
});

function showAreaResult(data, bounds) {
  map.samples = data.samples;
  map.forestZones = data.forest_zones;
  map.hazardZones = data.hazard_zones;
  map.datasetDemo = data.demo;
  map.showArea(bounds);
  byId("map-hint").textContent = "Зелёный контур — лес. Красный — оценённая зона IV–V. Нажмите на пробу или выберите её в списке «Проба для расчёта».";
  result.replaceChildren();
  element("h3", `Результат по лесным участкам${data.demo ? " · демо" : ""}`, result);
  const meta = data.meta;
  details(result, [["Лесных контуров", data.forest_zones.length],
    ["Фактический шаг контура", `${meta.detail_m} м`],
    ["Погодных проб", meta.weather_nodes], ["Дополнительных проб", meta.refinement_points],
    ["Максимальный установленный погодный класс", roman[data.forest_weather_class] || "Не определён"]]);
  if (meta.unread_tiles?.length) {
    element("p", `Не удалось прочитать тайлы ESA WorldCover: ${meta.unread_tiles.join(", ")}. Попробуйте повторить расчёт.`, result, "status");
  }
  if (meta.unknown_pixels) {
    element("p", `Нет покрытия для ${meta.unknown_pixels} из ${meta.selected_pixels} ячеек.`, result, "status");
  }
  if (!data.forest_zones.length) {
    const message = meta.unknown_pixels
      ? "Из-за пропусков в данных нельзя заключить, что леса в области нет."
      : "В прочитанных данных лесные контуры не найдены.";
    element("p", message, result, "status");
  }
  const unavailable = data.samples.filter((sample) => !sample.weather);
  if (unavailable.length) element("p", `Без погоды: ${unavailable.length} из ${data.samples.length}. ${unavailable[0].weather_error}`, result, "status");
  if (data.hazard_zones.length) element("p", "Граница опасной зоны оценена по ближайшим погодным пробам внутри леса.", result);
  if (data.samples.length) {
    const controls = element("div", "", result, "sample-controls");
    const label = element("label", "Проба для расчёта", controls);
    label.htmlFor = "sample-picker";
    const picker = element("select", "", controls);
    picker.id = "sample-picker";
    data.samples.forEach((sample, index) => {
      const mark = sample.weather?.class ? roman[sample.weather.class]
        : sample.weather ? `от ${roman[sample.weather.minimum_class]}` : "нет погоды";
      element("option", `№ ${index + 1} · ${sample.lat.toFixed(4)}, ${sample.lon.toFixed(4)} · ${mark}`, picker).value = String(index);
    });
    const estimate = element("section", "", result, "sample-estimate");
    estimate.id = "sample-estimate";
    picker.setAttribute("aria-controls", estimate.id);
    picker.onchange = () => showAreaSample(data.samples[Number(picker.value)]);
    const first = data.samples.find((sample) => sample.weather?.steps?.length) ?? data.samples[0];
    showAreaSample(first);
  }
  lastArea = data;
}

function showAreaSample(sample, fromMap = false) {
  const picker = byId("sample-picker");
  const estimate = byId("sample-estimate");
  if (!picker || !estimate) return;
  const index = map.samples.indexOf(sample);
  picker.value = String(index);
  const type = sample.refined ? "Дополнительная проба" : "Погодная проба";
  const heading = showEstimate(sample, `${type} № ${index + 1}`, map.datasetDemo, estimate);
  if (fromMap) {
    heading.tabIndex = -1;
    heading.focus({preventScroll: true});
    heading.scrollIntoView({block: "nearest"});
  }
}

function stopDrawing() {
  map.drawing = false;
  byId("draw-outline").textContent = "Нарисовать контур";
  map.draw();
}

byId("forest-mode").onchange = () => {
  stopDrawing();
  resetResult();
  if (value("forest-mode") === "auto") map.outline = [];
  updateOutlineTools();
  map.draw();
};

byId("draw-outline").onclick = () => {
  if (map.drawing) {
    stopDrawing();
    byId("map-hint").textContent = "Контур завершён. Нажмите «Рассчитать».";
    return;
  }
  resetResult();
  map.outline = [];
  map.drawing = true;
  byId("draw-outline").textContent = "Завершить контур";
  byId("map-hint").textContent = "Обведите границу внутри прямоугольника. Можно ставить вершины кликами.";
  map.draw();
};

byId("pan-mode").onclick = () => {
  stopDrawing();
  const button = byId("pan-mode");
  const active = button.getAttribute("aria-pressed") !== "true";
  button.setAttribute("aria-pressed", active);
  map.areaMode = mode === "area" && !active;
};

byId("open-map").onclick = () => {
  try {
    sessionStorage.setItem("forest-map-view", JSON.stringify({
      mode, center: map.center, zoom: map.zoom, selection: map.selection, outline: map.outline,
      point: map.point, pointResult: lastPoint, data: lastArea, demo: byId("demo").checked, layer: value("layer"),
      inputs: Object.fromEntries([...assessment.querySelectorAll("input[id],select[id]")]
        .map((input) => [input.id, input.type === "checkbox" ? input.checked : input.value])),
    }));
    window.open("/map?map=1", "_blank");
  } catch {
    byId("map-hint").textContent = "Не удалось сохранить состояние карты для новой вкладки.";
  }
};

byId("export-map").onclick = () => {
  const scale = 3;
  map.draw(scale);
  const output = document.createElement("canvas");
  output.width = map.canvas.width;
  output.height = map.canvas.height;
  const ctx = output.getContext("2d");
  ctx.fillStyle = "#dfe9df";
  ctx.fillRect(0, 0, output.width, output.height);
  ctx.scale(scale, scale);
  let tileCount = 0;
  for (const tile of map.tileCache.values()) {
    if (!tile.complete || !tile.naturalWidth || tile.hidden) continue;
    ctx.drawImage(tile, parseFloat(tile.style.left), parseFloat(tile.style.top), 256, 256);
    tileCount++;
  }
  ctx.drawImage(map.canvas, 0, 0, map.element.clientWidth, map.element.clientHeight);
  ctx.font = "12px system-ui";
  const credit = "© OpenStreetMap contributors · ESA WorldCover 2021";
  const width = ctx.measureText(credit).width + 16;
  const height = map.element.clientHeight;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, height - 23, width, 23);
  ctx.fillStyle = "#152e22";
  ctx.fillText(credit, 8, height - 7);
  map.draw();
  output.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "forest-map.png";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (!tileCount) byId("map-hint").textContent = "PNG сохранён с контурами и сеткой. Подложка не была загружена.";
  });
};

let searchTimer;
let searchRequest;
async function searchPlaces() {
  searchRequest?.abort();
  const output = byId("place-results");
  output.replaceChildren();
  const query = value("place-query").trim();
  if (query.length < 3) return;
  const request = new AbortController();
  searchRequest = request;
  try {
    const response = await fetch(`/api/places?q=${encodeURIComponent(query)}`, {signal: request.signal});
    if (!response.ok) throw new Error("Поиск сейчас недоступен.");
    const places = await response.json();
    if (request.signal.aborted) return;
    if (!places.length) element("span", "Ничего не найдено.", output);
    for (const place of places) {
      const props = place.properties;
      const title = [...new Set([props.name || props.street, props.city, props.state].filter(Boolean))].join(" · ");
      if (!title) continue;
      const option = element("button", title, output);
      option.type = "button";
      option.onclick = () => {
        byId("place-query").value = props.name || title;
        output.replaceChildren();
        const [lon, lat] = place.geometry.coordinates;
        const [west, north, east, south] = props.extent || [];
        if (north > south && east > west) {
          const bounds = [south, west, north, east];
          if (mode === "area") map.onRectangle(bounds);
          map.showArea(bounds, true);
          if (mode !== "area") map.selection = null;
        } else {
          map.zoom = 14;
          map.center = map.project(lat, lon);
          map.draw();
        }
      };
    }
  } catch (error) {
    if (!request.signal.aborted) element("span", error.message, output);
  }
}

byId("place-search").onsubmit = (event) => {
  event.preventDefault();
  clearTimeout(searchTimer);
  searchPlaces();
};
byId("place-query").oninput = () => {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  byId("place-results").replaceChildren();
  searchTimer = setTimeout(searchPlaces, 650);
};

if (new URLSearchParams(location.search).has("map")) {
  document.body.classList.add("map-view");
  byId("open-map").hidden = true;
  const saved = JSON.parse(sessionStorage.getItem("forest-map-view") || "null");
  if (saved) {
    byId("demo").checked = saved.demo;
    setMode(saved.mode);
    for (const [id, inputValue] of Object.entries(saved.inputs)) {
      if (typeof inputValue === "boolean") byId(id).checked = inputValue;
      else byId(id).value = inputValue;
    }
    updateOutlineTools();
    byId("layer").value = saved.layer;
    map.outline = saved.outline;
    if (saved.data) showAreaResult(saved.data, saved.selection);
    if (saved.pointResult) {
      lastPoint = saved.pointResult;
      showEstimate(lastPoint, "Результат по точке", lastPoint.demo);
    }
    map.zoom = saved.zoom;
    map.center = saved.center;
    map.selection = saved.selection;
    map.point = saved.point;
  }
}

byId("point-mode").onclick = () => setMode("point");
byId("area-mode").onclick = () => setMode("area");
byId("layer").onchange = updateLegend;
byId("demo").onchange = () => { setMode(mode); updateModeNote(); };
byId("fire-type").onchange = () => {
  const crown = value("fire-type") === "crown";
  byId("flame-height").value = crown ? 15 : 1.5;
  byId("flame-width").value = crown ? 20 : 5;
};
byId("heat").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const output = byId("heat-result");
  const button = form.querySelector("button");
  const data = Object.fromEntries([...new FormData(form)].map(([key, val]) =>
    [key, key === "fire_type" ? val : Number(val)]));
  button.disabled = true;
  output.replaceChildren();
  try {
    const answer = await post("/api/heat", data);
    details(output, [
      ["Расчётный поток", `${answer.flux_kw_m2.toFixed(3)} кВт/м²`],
      ["Критический поток", `${answer.critical_flux_kw_m2} кВт/м²`],
      ["Порог", answer.critical_flux_reached ? "Достигнут" : "Не достигнут"],
      ["Расстояние до порога", answer.centered_threshold_distance_m === null
        ? "Расчёт только по центру" : `${answer.centered_threshold_distance_m.toFixed(2)} м`],
    ]);
  } catch (error) {
    element("p", error.message, output, "status");
  } finally {
    button.disabled = false;
  }
});
updateLegend();
updateModeNote();
