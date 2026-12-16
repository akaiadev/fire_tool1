from contextlib import asynccontextmanager
from datetime import date, timedelta
from math import ceil, cos, radians
from typing import Literal
from pathlib import Path
import asyncio
import os
import random

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import Field, model_validator

from calculations import HeatInput, Input, WeatherDay, thermal_flux, weather_index
from forest_zones import (assessed_hazard, forest_grid, initial_samples, neighbourhood,
                          polygons, refinement_samples, rasterize)
from providers import Inventory, ProviderError, WeatherProvider, land_cover, land_details

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")
MIN_DATE = date(1979, 2, 1)
LAT_LIMIT = 85.051128
MAX_CELLS = 400
MAX_WEATHER_NODES = 24


@asynccontextmanager
async def lifespan(app):
    app.state.inventory = Inventory(os.getenv("FOREST_INVENTORY"))
    async with httpx.AsyncClient(timeout=6, limits=httpx.Limits(max_connections=8)) as client:
        app.state.weather = WeatherProvider(client)
        yield


app = FastAPI(title="Лесная пожарная опасность", version="0.1.0", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=ROOT / "static"), name="static")


class Options(Input):
    date_of_assessment: date | None = Field(default=None, ge=MIN_DATE)
    demo: bool = False
    history_days: int = Field(default=30, ge=1, le=30)


class Point(Options):
    lat: float = Field(ge=-LAT_LIMIT, le=LAT_LIMIT)
    lon: float = Field(ge=-180, lt=180)
    forest_type: str | None = Field(default=None, min_length=1, max_length=120)
    natural_class: int | None = Field(default=None, ge=1, le=5)


class Area(Options):
    south: float = Field(ge=-LAT_LIMIT, lt=LAT_LIMIT)
    north: float = Field(gt=-LAT_LIMIT, le=LAT_LIMIT)
    west: float = Field(ge=-180, lt=180)
    east: float = Field(gt=-180, le=180)
    cell_km: float = Field(default=15, ge=1, le=100)
    forest_type: str | None = Field(default=None, min_length=1, max_length=120)
    natural_class: int | None = Field(default=None, ge=1, le=5)
    forest_mode: Literal["auto", "manual"] | None = None
    outline: list[tuple[float, float]] | None = Field(default=None, min_length=3, max_length=500)
    refine_outline: bool = False
    detail_m: int = Field(default=100, ge=10, le=5000)
    sample_count: int = Field(default=16, ge=1, le=24)
    refinement_km: float = Field(default=10, ge=0.1, le=50)

    @model_validator(mode="after")
    def check_bounds(self):
        if self.south >= self.north or self.west >= self.east:
            raise ValueError("Укажите прямоугольник с запада на восток и с юга на север")
        if self.north - self.south > 8 or self.east - self.west > 16:
            raise ValueError("Максимальный размер области: 8° по широте и 16° по долготе")
        if self.forest_mode == "manual" and not self.outline:
            raise ValueError("Нарисуйте контур леса")
        if self.outline:
            if len(set(self.outline)) < 3 or any(
                not (self.west <= lon <= self.east and self.south <= lat <= self.north)
                for lon, lat in self.outline
            ):
                raise ValueError("Контур должен содержать три разные вершины внутри прямоугольника")
            ring = self.outline + [self.outline[0]]
            area = sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:]))
            if abs(area) < 1e-12:
                raise ValueError("Нарисуйте контур с ненулевой площадью")
        return self


class ManualWeather(Input):
    days: list[WeatherDay] = Field(min_length=1, max_length=366)

    @model_validator(mode="after")
    def check_dates(self):
        self.days.sort(key=lambda day: day.date, reverse=True)
        for newer, older in zip(self.days, self.days[1:]):
            if newer.date - older.date != timedelta(days=1):
                raise ValueError("Дни должны идти подряд и без повторов")
        return self


async def get_weather(weather, lat, lon, options):
    try:
        async with asyncio.timeout(90):
            return await weather.estimate(lat, lon, options.date_of_assessment, options.history_days, options.demo), None
    except ProviderError as error:
        return None, str(error)
    except TimeoutError:
        return None, "Истекло время ожидания данных Open-Meteo."


def forest_details(inventory, lat, lon, forest_type=None, natural_class=None, demo=False):
    inventory_type, inventory_class = (None, None) if demo else inventory.at(lat, lon)
    return {
        "type": forest_type or inventory_type,
        "type_source": "manual" if forest_type else "inventory" if inventory_type else None,
        "natural_class": natural_class or inventory_class,
        "natural_class_source": "manual" if natural_class else "inventory" if inventory_class else None,
    }


@app.get("/", include_in_schema=False)
async def home(request: Request):
    if "map" in request.query_params:
        return await map_page()
    return FileResponse(ROOT / "static/landing.html")


@app.get("/map", include_in_schema=False)
async def map_page():
    return FileResponse(ROOT / "static/index.html")


@app.get("/api/config")
async def config(request: Request):
    return {"weather_provider": "open_meteo", "weather_configured": True}


@app.post("/api/weather-index")
async def manual_weather(body: ManualWeather):
    return weather_index(body.days, "manual")


@app.post("/api/heat")
async def heat(body: HeatInput):
    return thermal_flux(body)


@app.post("/api/point")
async def point(body: Point, request: Request):
    state = request.app.state
    (weather, weather_error), cover = await asyncio.gather(
        get_weather(state.weather, body.lat, body.lon, body),
        land_cover([(body.lat, body.lon)], body.demo),
    )
    return {
        "demo": body.demo, "lat": body.lat, "lon": body.lon,
        "land_cover": land_details(cover[0], body.demo),
        "forest": forest_details(state.inventory, body.lat, body.lon, body.forest_type,
                                 body.natural_class, body.demo),
        "weather": weather, "weather_error": weather_error,
    }


@app.post("/api/area")
async def area(body: Area, request: Request):
    state = request.app.state
    if body.forest_mode:
        return await forest_area(body, state)
    mid_lat = (body.south + body.north) / 2
    height_km = (body.north - body.south) * 111.195
    width_km = (body.east - body.west) * 111.195 * cos(radians(mid_lat))
    rows, cols = ceil(height_km / body.cell_km), ceil(width_km / body.cell_km)
    if rows * cols > MAX_CELLS:
        raise HTTPException(422, "Больше 400 ячеек. Увеличьте размер ячейки или уменьшите область.")
    delta_lat = (body.north - body.south) / rows
    delta_lon = (body.east - body.west) / cols
    stride = max(1, ceil(45 / body.cell_km))
    while ceil(rows / stride) * ceil(cols / stride) > MAX_WEATHER_NODES:
        stride += 1
    key_list = [(row, col) for row in range(0, rows, stride) for col in range(0, cols, stride)]
    nodes = {
        (row, col): (round(body.south + delta_lat * (row + min(stride, rows - row) / 2), 8),
                     round(body.west + delta_lon * (col + min(stride, cols - col) / 2), 8))
        for row, col in key_list
    }
    cells, sample_points = [], []
    for row in range(rows):
        for col in range(cols):
            south, west = body.south + delta_lat * row, body.west + delta_lon * col
            north = body.north if row == rows - 1 else body.south + delta_lat * (row + 1)
            east = body.east if col == cols - 1 else body.west + delta_lon * (col + 1)
            lat, lon = (south + north) / 2, (west + east) / 2
            node_key = (row // stride * stride, col // stride * stride)
            cells.append(((south, west, north, east), (lat, lon), node_key))
            rng = random.Random(f"{row}:{col}:{south:.6f}:{west:.6f}")
            sample_points.append((lat, lon))
            sample_points.extend((south + delta_lat * (y + rng.random()) / 2,
                                  west + delta_lon * (x + rng.random()) / 2)
                                 for x, y in ((0, 0), (0, 1), (1, 0), (1, 1)))

    weather_results, codes = await asyncio.gather(
        asyncio.gather(*(get_weather(state.weather, lat, lon, body) for lat, lon in nodes.values())),
        land_cover(sample_points, body.demo),
    )
    weather_by_key = dict(zip(key_list, weather_results))
    features = []
    for index, (bounds, center, node_key) in enumerate(cells):
        south, west, north, east = bounds
        samples = codes[index * 5:(index + 1) * 5]
        valid = [code for code in samples if code is not None]
        dominant = None
        if valid:
            candidate = max(valid, key=valid.count)
            if valid.count(candidate) > len(samples) / 2:
                dominant = candidate
        cover = land_details(dominant, body.demo)
        if dominant is None and len(valid) >= 3:
            cover.update(type="mixed", label="Смешанное покрытие")
        weather, weather_error = weather_by_key[node_key]
        lat, lon = center
        features.append({
            "type": "Feature",
            "geometry": {"type": "Polygon", "coordinates": [
                [[west, south], [east, south], [east, north], [west, north], [west, south]]
            ]},
            "properties": {
                "center": {"lat": lat, "lon": lon},
                "land_cover": cover,
                "land_samples": samples,
                "tree_fraction_sampled": round(valid.count(10) / len(valid), 2) if valid else None,
                "forest": forest_details(state.inventory, lat, lon, body.forest_type, body.natural_class, body.demo),
                "weather": weather, "weather_error": weather_error,
                "weather_node": {"lat": nodes[node_key][0], "lon": nodes[node_key][1]},
            },
        })

    # Refine the most dangerous forest cells with a smaller, evenly spread random sample.
    candidates = sorted((feature for feature in features
                         if feature["properties"]["tree_fraction_sampled"] is not None
                         and feature["properties"]["tree_fraction_sampled"] >= 0.6
                         and feature["properties"]["weather"]
                         and feature["properties"]["weather"]["class"] in (4, 5)),
                        key=lambda feature: feature["properties"]["weather"]["class"], reverse=True)[:3]
    refinement_points = []
    for feature in candidates:
        ring = feature["geometry"]["coordinates"][0]
        west, south = ring[0]
        east, north = ring[2]
        rng = random.Random(f"refine:{south:.6f}:{west:.6f}")
        refinement_points.extend((south + (north - south) * (y + rng.random()) / 2,
                                  west + (east - west) * (x + rng.random()) / 2)
                                 for x, y in ((0, 0), (0, 1), (1, 0), (1, 1)))
    if refinement_points:
        refined_weather, refined_cover = await asyncio.gather(
            asyncio.gather(*(get_weather(state.weather, lat, lon, body)
                             for lat, lon in refinement_points)),
            land_cover(refinement_points, body.demo))
    else:
        refined_weather, refined_cover = [], []
    refinements = [
        {"lat": lat, "lon": lon, "land_cover": land_details(code, body.demo),
         "weather": weather, "weather_error": error}
        for (lat, lon), (weather, error), code in zip(
            refinement_points, refined_weather, refined_cover)
    ]
    forest_classes = [feature["properties"]["weather"]["class"] for feature in features
                      if feature["properties"]["land_cover"]["code"] == 10
                      and feature["properties"]["weather"]
                      and feature["properties"]["weather"]["class"]]
    forest_classes.extend(point["weather"]["class"] for point in refinements
                          if point["land_cover"]["code"] == 10 and point["weather"]
                          and point["weather"]["class"])
    return {
        "type": "FeatureCollection", "features": features, "demo": body.demo,
        "refinements": refinements,
        "forest_weather_class": max(forest_classes, default=None),
        "meta": {"rows": rows, "columns": cols, "cell_width_km": round(width_km / cols, 2),
                 "cell_height_km": round(height_km / rows, 2), "weather_nodes": len(nodes),
                 "max_weather_requests": 0 if body.demo else len(nodes) + len(refinement_points),
                 "refinement_points": len(refinement_points),
                 "land_samples_per_cell": 5},
    }

@app.get("/api/places")
async def places(q: str = Query(min_length=3, max_length=120)):
    url = os.getenv("PHOTON_URL", "https://photon.komoot.io/api/")
    try:
        async with httpx.AsyncClient(timeout=6) as client:
            response = await client.get(url, params={"q": q.strip(), "limit": 7,
                                                     "countrycode": "RU", "lang": "ru"})
            response.raise_for_status()
            return response.json()["features"]
    except (httpx.HTTPError, ValueError, KeyError) as error:
        raise HTTPException(502, "Поиск объектов сейчас недоступен.") from error


async def forest_area(body, state):
    bounds = body.south, body.west, body.north, body.east
    outline = None
    if body.forest_mode == "manual":
        outline = {"type": "Polygon", "coordinates": [body.outline + [body.outline[0]]]}
    mask, transform, step, missing, checked, unread_tiles = await asyncio.to_thread(
        forest_grid, bounds, body.detail_m, body.demo, outline, body.refine_outline)
    if outline and not body.refine_outline and not mask.any():
        raise HTTPException(422, "Контур меньше ячейки анализа. Уменьшите шаг контура.")
    contours = ([outline] if outline and not body.refine_outline else polygons(mask, transform))
    components = rasterize(((geometry, index) for index, geometry in enumerate(contours, 1)),
                           out_shape=mask.shape, transform=transform, dtype="int32") if contours else mask
    rng = random.Random(str(bounds))
    samples = initial_samples(components, body.sample_count, rng)
    assessed = {}
    manual = outline and not body.refine_outline
    lat_scale = 111195
    pixel_height = abs(transform.e) * lat_scale
    pixel_width = transform.a * lat_scale * cos(radians((body.south + body.north) / 2))

    async def evaluate(pixel, refined=False):
        row, col = pixel
        lon, lat = transform * (col + .5, row + .5)
        weather, error = await get_weather(state.weather, lat, lon, body)
        assessed[pixel] = {
            "lat": lat, "lon": lon, "refined": refined, "component": int(components[pixel]),
            "land_cover": ({"code": 10, "label": "Лес по ручному контуру", "source": "manual"}
                           if manual else land_details(10, body.demo)),
            "forest": forest_details(state.inventory, lat, lon, body.forest_type,
                                     body.natural_class, body.demo),
            "weather": weather, "weather_error": error,
        }

    def danger(pixel):
        weather = assessed[pixel]["weather"] or {}
        return (weather.get("class") or weather.get("minimum_class") or 0) >= 4

    await asyncio.gather(*(evaluate(pixel) for pixel in samples))
    neighbourhoods = []
    extra = set()
    for pixel in (pixel for pixel in samples if danger(pixel)):
        if any(near[pixel] for near in neighbourhoods):
            continue
        near = neighbourhood(pixel, components == components[pixel],
                             body.refinement_km * 1000, pixel_height, pixel_width)
        neighbourhoods.append(near)
        extra.update(refinement_samples(near, pixel, 8, rng))
        if len(neighbourhoods) >= 3:
            break
    extra.difference_update(assessed)
    await asyncio.gather(*(evaluate(pixel, True) for pixel in sorted(extra)))
    risk = mask.copy()
    risk[:] = False
    for near in neighbourhoods:
        evaluated = [(pixel, danger(pixel)) for pixel in sorted(assessed) if near[pixel]]
        risk |= assessed_hazard(near, evaluated, pixel_height, pixel_width)
    classes = [item["weather"]["class"] for item in assessed.values()
               if item["weather"] and item["weather"]["class"] is not None]
    return {"type": "FeatureCollection", "features": [], "demo": body.demo,
            "forest_zones": contours, "hazard_zones": polygons(risk, transform),
            "samples": [assessed[pixel] for pixel in sorted(assessed)],
            "forest_weather_class": max(classes, default=None),
            "meta": {"detail_m": round(step), "unknown_pixels": missing,
                     "selected_pixels": checked, "unread_tiles": unread_tiles,
                     "refinement_points": len(extra), "weather_nodes": len(samples)}}
