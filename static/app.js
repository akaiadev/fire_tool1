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
  revision += 1;
  byId("calculate").disabled = false;
  map.features = [];
  map.refinements = [];
  result.replaceChildren();
}

function setMode(next) {
  mode = next;
  resetResult();
  firstCorner = null;
  map.selection = null;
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
  map.draw();
}

function chooseOnMap([lat, lon]) {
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
  areaIds.forEach((id, index) => { byId(id).value = bounds[index].toFixed(6); });
  map.point = null;
  firstCorner = null;
  map.selection = bounds;
  byId("map-hint").textContent = "Нажмите «Рассчитать», чтобы окрасить ячейки.";
  map.draw();
}

map.onRectangle = (bounds) => {
  firstCorner = null;
  map.point = null;
  map.features = [];
  map.refinements = [];
  areaIds.forEach((id, index) => { byId(id).value = bounds[index].toFixed(6); });
  byId("map-hint").textContent = "Область выбрана. Нажмите «Рассчитать».";
  map.draw();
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

function showEstimate(data, title, demo) {
  result.replaceChildren();
  element("h3", title + (demo ? " · демо" : ""), result);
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
  details(result, entries);
  if (data.weather_error) element("p", data.weather_error, result, "status");
  if (weather && !weather.history_complete) {
    element("p", `За ${weather.days_used} дней не найден день с осадками более 3 мм.`, result, "status");
  }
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
    body.cell_km = number("cell-km");
    map.draw();
  }
  byId("calculate").disabled = true;
  element("p", demo ? "Считаем демо-оценку…" : "Запрашиваем данные для расчёта…", result, "status");
  try {
    const data = await post(`/api/${submittedMode}`, body);
    if (revision !== submittedRevision) return;
    if (submittedMode === "point") {
      showEstimate(data, "Результат по точке", data.demo);
    } else {
      map.features = data.features;
      map.refinements = data.refinements;
      map.datasetDemo = data.demo;
      map.showArea(areaIds.map((id) => body[id]));
      byId("map-hint").textContent = "Нажмите ячейку, чтобы увидеть расчёт. Для нового участка нажмите «Прямоугольник».";
      result.replaceChildren();
      element("h3", `Результат по области${data.demo ? " · демо" : ""}`, result);
      const meta = data.meta;
      details(result, [["Сетка", `${meta.columns} × ${meta.rows}`],
        ["Размер ячейки", `${meta.cell_width_km} × ${meta.cell_height_km} км`],
        ["Узлов погоды", meta.weather_nodes], ["Проб на ячейку", meta.land_samples_per_cell],
        ["Дополнительных проб", meta.refinement_points],
        ["Максимальный погодный класс в лесу", roman[data.forest_weather_class] || "Не определён"]]);
      const unavailable = data.features.filter((feature) => !feature.properties.weather);
      if (unavailable.length) {
        element("p", `Без погодных данных: ${unavailable.length} из ${data.features.length}. ${unavailable[0].properties.weather_error}`, result, "status");
      }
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
