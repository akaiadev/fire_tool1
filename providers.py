import asyncio
from collections import OrderedDict, defaultdict
from datetime import UTC, date, datetime, timedelta, timezone
from math import cos, floor, sin
from pathlib import Path
import json
import os
import subprocess
from time import monotonic

import httpx
from pydantic import ValidationError

from calculations import WeatherDay, weather_index


COVER = {
    10: ("tree_cover", "Древесный покров"),
    20: ("shrubland", "Кустарники"),
    30: ("grassland", "Травяной покров"),
    40: ("cropland", "Пашня"),
    50: ("built_up", "Застроенная территория"),
    60: ("bare", "Открытый грунт"),
    70: ("snow_ice", "Снег и лёд"),
    80: ("water", "Поверхностные воды"),
    90: ("wetland", "Травяные водно-болотные угодья"),
    95: ("mangroves", "Мангровые заросли"),
    100: ("moss_lichen", "Мхи и лишайники"),
}
WORLD_COVER = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map"


class ProviderError(Exception):
    pass


class WeatherProvider:
    def __init__(self, client):
        self.client = client
        self.cache = OrderedDict()
        self.pending = {}
        self.slots = asyncio.Semaphore(8)

    async def _fetch(self, cache_key, lat, lon, start, end, archive):
        try:
            async with self.slots:
                response = await self.client.get(
                    ("https://archive-api.open-meteo.com/v1/archive" if archive
                     else "https://api.open-meteo.com/v1/forecast"),
                    params={"latitude": lat, "longitude": lon,
                            "start_date": start.isoformat(), "end_date": end.isoformat(),
                            "hourly": "temperature_2m,relative_humidity_2m",
                            "daily": "precipitation_sum", "timezone": "auto"},
                )
            if response.status_code in (401, 403):
                raise ProviderError("Open-Meteo отклонил запрос.")
            if response.status_code == 429:
                raise ProviderError("Исчерпан лимит запросов Open-Meteo.")
            response.raise_for_status()
            payload = response.json()
            self.cache[cache_key] = monotonic(), payload
            if len(self.cache) > 16000:
                self.cache.popitem(last=False)
            return payload
        except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
            raise ProviderError("Open-Meteo не вернул погодные данные.") from error
        finally:
            self.pending.pop(cache_key, None)

    async def summary(self, lat, lon, start, end, archive):
        cache_key = (round(lat, 5), round(lon, 5), start, end, archive)
        cached = self.cache.get(cache_key)
        if cached and monotonic() - cached[0] < 3600:
            self.cache.move_to_end(cache_key)
            return cached[1]
        if cache_key not in self.pending:
            self.pending[cache_key] = asyncio.create_task(
                self._fetch(cache_key, lat, lon, start, end, archive))
        return await asyncio.shield(self.pending[cache_key])

    async def estimate(self, lat, lon, day, history_days, demo):
        if demo:
            return demo_weather(lat, lon, day)
        now = datetime.now(UTC)
        end = day or now.date()
        # With an automatic time zone, local yesterday may be two dates behind UTC today.
        start = end - timedelta(days=history_days - 1 if day else history_days + 1)
        archive = start < now.date() - timedelta(days=92)
        data = await self.summary(lat, lon, start, end, archive)
        try:
            seconds = data["utc_offset_seconds"]
            if type(seconds) is not int or not -43200 <= seconds <= 50400:
                raise ValueError("Invalid timezone offset")
            daily = data["daily"]
            hourly = data["hourly"]
            precipitation = dict(zip(daily["time"], daily["precipitation_sum"], strict=True))
            noon = {stamp[:10]: (temperature, humidity)
                    for stamp, temperature, humidity in zip(
                        hourly["time"], hourly["temperature_2m"],
                        hourly["relative_humidity_2m"], strict=True)
                    if stamp.endswith("T12:00")}
        except (KeyError, TypeError, ValueError) as error:
            raise ProviderError("Неполные данные Open-Meteo.") from error
        last_day = now.astimezone(timezone(timedelta(seconds=seconds))).date() - timedelta(days=1)
        if day and day > last_day:
            raise ProviderError("Укажите завершённые местные сутки.")
        day = day or last_day
        days = []
        for back in range(history_days):
            observation_date = day - timedelta(days=back)
            try:
                temperature, humidity = noon[observation_date.isoformat()]
                entry = WeatherDay(
                    date=observation_date,
                    temperature_c=temperature,
                    humidity_pct=humidity,
                    precipitation_mm=precipitation[observation_date.isoformat()],
                )
            except (KeyError, TypeError, ValueError, ValidationError) as error:
                raise ProviderError("Неполные данные Open-Meteo за " + observation_date.isoformat() + ".") from error
            days.append(entry)
            if entry.precipitation_mm > 3:
                break
        sign = "+" if seconds >= 0 else "-"
        hours, minutes = divmod(abs(seconds) // 60, 60)
        offset = f"{sign}{hours:02}:{minutes:02}"
        return {**weather_index(days, "open_meteo"), "timezone_offset": offset}


def demo_weather(lat, lon, day):
    day = day or date(2021, 6, 25)
    wave = sin(lon * 2.4) + cos(lat * 3.1)
    run = max(1, round(10 + 7 * wave))
    temperature = 29 + 4 * wave
    days = [
        WeatherDay(date=day - timedelta(days=back), temperature_c=temperature,
                   humidity_pct=44 - 8 * wave, precipitation_mm=5 if back == run - 1 else 0)
        for back in range(run)
    ]
    return weather_index(days, "synthetic_demo")


def demo_cover(lat, lon):
    signal = sin(17 * lat) + cos(9 * lon) + sin(5 * lat + 5 * lon)
    if signal > 0.1:
        return 10
    if signal > -0.5:
        return 30
    if signal > -1.75:
        return 40
    return 80 if signal < -2.35 else 50


def tile_name(lat, lon):
    south, west = floor(lat / 3) * 3, floor(lon / 3) * 3
    return f"ESA_WorldCover_10m_2021_v200_{'NS'[south < 0]}{abs(south):02}{'EW'[west < 0]}{abs(west):03}_Map.tif"


def read_tile(path, remote, points):
    options = dict(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR", GDAL_HTTP_TIMEOUT="8",
                   GDAL_HTTP_CONNECTTIMEOUT="4", GDAL_HTTP_MAX_RETRY="0")
    try:
        try:
            import rasterio
            from numpy.ma import is_masked
        except ImportError:
            source = "/vsicurl/" + path if remote else path
            values = subprocess.run(
                ["gdallocationinfo", "-wgs84", "-valonly", source],
                input="".join(f"{lon:.10f} {lat:.10f}\n" for lat, lon in points),
                text=True, capture_output=True, check=True, timeout=30, env={**os.environ, **options},
            ).stdout.splitlines()
            if len(values) != len(points):
                raise ValueError("Missing pixels")
            return [int(value) if value.strip() else None for value in values]
        with rasterio.Env(**options), rasterio.open(path) as dataset:
            if dataset.crs is None or dataset.crs.to_epsg() != 4326:
                raise ValueError("WorldCover rasters must use EPSG:4326")
            return [None if is_masked(pixel[0]) else int(pixel[0])
                    for pixel in dataset.sample([(lon, lat) for lat, lon in points], masked=True)]
    except (OSError, ValueError, subprocess.SubprocessError, RuntimeError):
        return [None] * len(points)


async def land_cover(points, demo):
    if demo:
        return [demo_cover(lat, lon) for lat, lon in points]

    groups = defaultdict(list)
    result = [None] * len(points)
    directory = os.getenv("WORLDCOVER_DIR")
    for index, (lat, lon) in enumerate(points):
        groups[tile_name(lat, lon)].append((index, (lat, lon)))

    # Read each 3° tile once per request. GDAL fetches only the internal blocks being sampled.
    slots = asyncio.Semaphore(4)

    async def sample_group(name, items):
        local = Path(directory) / name if directory else None
        remote = not (local and local.is_file())
        path = f"{WORLD_COVER}/{name}" if remote else str(local)
        async with slots:
            values = await asyncio.to_thread(read_tile, path, remote, [point for _, point in items])
        for (index, _), value in zip(items, values):
            result[index] = value if value in COVER else None

    await asyncio.gather(*(sample_group(name, items) for name, items in groups.items()))
    return result


def land_details(code, demo):
    key, label = COVER.get(code, ("unknown", "Нет данных"))
    return {"code": code, "type": key, "label": label,
            "source": "synthetic_demo" if demo else "ESA WorldCover 2021 v200"}


def ring_contains(ring, lon, lat):
    inside = False
    for (x1, y1, *_), (x2, y2, *_) in zip(ring, ring[1:]):
        if (y1 > lat) != (y2 > lat) and lon < x1 + (x2 - x1) * (lat - y1) / (y2 - y1):
            inside = not inside
    return inside


class Inventory:
    def __init__(self, filename):
        self.polygons = []
        if not filename:
            return
        data = json.loads(Path(filename).read_text(encoding="utf-8-sig"))
        if data.get("type") != "FeatureCollection":
            raise ValueError("FOREST_INVENTORY: требуется GeoJSON FeatureCollection")
        for feature in data["features"]:
            geometry = feature["geometry"]
            if geometry["type"] not in ("Polygon", "MultiPolygon"):
                raise ValueError("FOREST_INVENTORY: допустимы только Polygon и MultiPolygon")
            polygons = [geometry["coordinates"]] if geometry["type"] == "Polygon" else geometry["coordinates"]
            props = feature["properties"]
            forest_type, natural_class = props.get("forest_type"), props.get("natural_class")
            if forest_type is not None and (not isinstance(forest_type, str) or not forest_type.strip()):
                raise ValueError("FOREST_INVENTORY: неверное значение forest_type")
            if natural_class is not None and (type(natural_class) is not int or natural_class not in range(1, 6)):
                raise ValueError("FOREST_INVENTORY: natural_class должен быть целым числом 1–5")
            for polygon in polygons:
                for ring in polygon:
                    if len(ring) < 4 or ring[0] != ring[-1]:
                        raise ValueError("FOREST_INVENTORY: кольца должны быть замкнуты")
                lons, lats, *_ = zip(*polygon[0])
                self.polygons.append(((min(lons), min(lats), max(lons), max(lats)), polygon,
                                      (forest_type, natural_class)))

    def at(self, lat, lon):
        for (west, south, east, north), (outer, *holes), result in self.polygons:
            if west <= lon <= east and south <= lat <= north and ring_contains(outer, lon, lat):
                if not any(ring_contains(ring, lon, lat) for ring in holes):
                    return result
        return None, None
