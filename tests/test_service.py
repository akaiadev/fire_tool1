import asyncio
from datetime import UTC, date, datetime, timedelta, timezone
import unittest
from unittest.mock import patch
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import rasterio
from rasterio.transform import from_bounds

import httpx

from calculations import HeatInput, WeatherDay, thermal_flux, weather_index
from main import app
from providers import WeatherProvider, tile_name


class CalculationsTest(unittest.TestCase):
    def test_rain_day_starts_new_sum(self):
        days = [
            WeatherDay(date=date(2021, 6, 25), temperature_c=25, dew_point_c=13, precipitation_mm=3),
            WeatherDay(date=date(2021, 6, 24), temperature_c=25, dew_point_c=13, precipitation_mm=3.1),
            WeatherDay(date=date(2021, 6, 23), temperature_c=30, dew_point_c=0, precipitation_mm=0),
        ]
        estimate = weather_index(days, "test")
        self.assertEqual(estimate["index"], 600)
        self.assertEqual(estimate["class"], 2)
        self.assertEqual(estimate["days_used"], 2)
        self.assertEqual([step["date"] for step in estimate["steps"]],
                         [date(2021, 6, 24), date(2021, 6, 25)])
        self.assertEqual(sum(step["contribution"] for step in estimate["steps"]), 600)
        incomplete = weather_index(days[:1], "test")
        self.assertIsNone(incomplete["class"])
        self.assertEqual(incomplete["minimum_class"], 1)
        self.assertFalse(incomplete["history_complete"])

    def test_workbook_and_crown_scenarios(self):
        workbook = thermal_flux(HeatInput(fire_type="surface", flame_width_m=1, flame_height_m=1,
                                          target_temperature_k=633, distance_m=5))
        self.assertAlmostEqual(workbook["flux_kw_m2"], 1.14688863, places=6)
        for height, expected in ((15, 16.66), (25, 23.61)):
            scenario = thermal_flux(HeatInput(fire_type="crown", flame_width_m=20,
                                              flame_height_m=height, distance_m=25))
            self.assertAlmostEqual(scenario["flux_kw_m2"], expected, places=2)

    def test_worldcover_tile_lower_left_corner(self):
        self.assertIn("_N54E036_", tile_name(55.65, 37.2))
        self.assertIn("_S03W003_", tile_name(-0.2, -0.5))


class ApiTest(unittest.IsolatedAsyncioTestCase):
    async def test_area_aggregation_and_limit(self):
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url="http://test") as client:
                body = dict(south=55.2, west=35.85, north=56.1, east=39, demo=True)
                result = await client.post("/api/area", json=body)
                self.assertEqual(result.status_code, 200)
                data = result.json()
                self.assertEqual(len(data["features"]), 98)
                self.assertEqual(data["meta"]["weather_nodes"], 15)
                for feature in data["features"]:
                    self.assertEqual(len(feature["properties"]["land_samples"]), 5)
                    self.assertTrue(feature["properties"]["weather"]["history_complete"])
                invalid = await client.post("/api/area", json={**body, "cell_km": 1})
                self.assertEqual(invalid.status_code, 422)
                home = await client.get("/")
                self.assertIn("Лесная пожарная опасность", home.text)
                self.assertEqual((await client.get("/static/map.js")).status_code, 200)

    async def test_forest_contours_and_hazard_refinement(self):
        bounds = (55.0, 37.0, 55.02, 37.03)
        south, west, north, east = bounds
        cover = np.full((30, 30), 10, dtype="uint8")
        cover[:, 12:18] = 30
        outline = [[west, south], [east, south], [east, north], [west, north]]
        outcome = {"class": 4, "minimum_class": 4}
        body = dict(zip(("south", "west", "north", "east"), bounds),
                    forest_mode="auto", forest_type="Сосняк", sample_count=4,
                    detail_m=80, refinement_km=.6)
        with TemporaryDirectory() as directory:
            path = Path(directory) / tile_name(south, west)
            with rasterio.open(path, "w", driver="GTiff", height=30, width=30,
                               count=1, dtype="uint8", crs="EPSG:4326",
                               transform=from_bounds(west, south, east, north, 30, 30)) as dataset:
                dataset.write(cover, 1)
            with patch.dict("os.environ", {"WORLDCOVER_DIR": directory}), \
                    patch("main.get_weather", return_value=(outcome, None)):
                async with app.router.lifespan_context(app):
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                                 base_url="http://test") as client:
                        auto = await client.post("/api/area", json=body)
                        self.assertEqual(auto.status_code, 200, auto.text)
                        data = auto.json()
                        self.assertEqual(len(data["forest_zones"]), 2)
                        self.assertEqual(data["meta"]["unknown_pixels"], 0)
                        self.assertEqual(data["forest_weather_class"], 4)
                        self.assertGreater(data["meta"]["refinement_points"], 0)
                        self.assertTrue(data["hazard_zones"])
                        for sample in data["samples"]:
                            self.assertEqual(sample["forest"]["type"], "Сосняк")
                            self.assertFalse(37.012 <= sample["lon"] <= 37.018)
                        for zone in data["hazard_zones"]:
                            ring = zone["coordinates"][0]
                            self.assertFalse(min(x for x, _ in ring) < 37.015 <
                                             max(x for x, _ in ring))
                        for refine, expected in ((False, 1), (True, 2)):
                            manual = await client.post("/api/area", json={
                                **body, "forest_mode": "manual", "outline": outline,
                                "refine_outline": refine})
                            self.assertEqual(manual.status_code, 200, manual.text)
                            self.assertEqual(len(manual.json()["forest_zones"]), expected)

    async def test_open_meteo_archive_schema_and_coalescing(self):
        calls = []
        requested = date(2021, 6, 25)

        def reply(request):
            calls.append(str(request.url))
            self.assertEqual(request.url.host, "archive-api.open-meteo.com")
            self.assertEqual(request.url.params["timezone"], "auto")
            self.assertEqual(request.url.params["start_date"], "2021-06-23")
            self.assertEqual(request.url.params["end_date"], "2021-06-25")
            dates = ["2021-06-23", "2021-06-24", "2021-06-25"]
            return httpx.Response(200, json={
                "utc_offset_seconds": 10800,
                "daily": {"time": dates, "precipitation_sum": [0, 3.2, 0]},
                "hourly": {"time": [f"{day}T12:00" for day in dates],
                           "temperature_2m": [25, 25, 25],
                           "relative_humidity_2m": [45, 45, 45]},
            })

        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            provider = WeatherProvider(client)
            result, duplicate = await asyncio.gather(
                provider.estimate(55.65, 37.2, requested, 3, False),
                provider.estimate(55.65, 37.2, requested, 3, False),
            )
        self.assertEqual(result, duplicate)
        self.assertEqual(len(calls), 1)
        self.assertAlmostEqual(result["temperature_c"], 25)
        self.assertEqual(result["rain_reset_date"], date(2021, 6, 24))
        self.assertEqual(result["class"], 2)
        self.assertEqual(result["source"], "open_meteo")
        self.assertEqual(result["timezone_offset"], "+03:00")

    async def test_open_meteo_recent_range_and_local_yesterday(self):
        calls = []

        def reply(request):
            calls.append(request.url.host)
            start = date.fromisoformat(request.url.params["start_date"])
            end = date.fromisoformat(request.url.params["end_date"])
            dates = [(start + timedelta(days=offset)).isoformat()
                     for offset in range((end - start).days + 1)]
            return httpx.Response(200, json={
                "utc_offset_seconds": 10800,
                "daily": {"time": dates, "precipitation_sum": [4] * len(dates)},
                "hourly": {"time": [f"{day}T12:00" for day in dates],
                           "temperature_2m": [20] * len(dates),
                           "relative_humidity_2m": [50] * len(dates)},
            })

        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            result = await WeatherProvider(client).estimate(55.65, 37.2, None, 30, False)
        self.assertEqual(calls, ["api.open-meteo.com"])
        self.assertEqual(result["date"],
                         datetime.now(UTC).astimezone(timezone(timedelta(hours=3))).date()
                         - timedelta(days=1))
        self.assertEqual(result["days_used"], 1)

    async def test_negative_timezone_has_full_history(self):
        def reply(request):
            start = date.fromisoformat(request.url.params["start_date"])
            end = date.fromisoformat(request.url.params["end_date"])
            dates = [(start + timedelta(days=offset)).isoformat()
                     for offset in range((end - start).days + 1)]
            return httpx.Response(200, json={
                "utc_offset_seconds": -43200,
                "daily": {"time": dates, "precipitation_sum": [0] * len(dates)},
                "hourly": {"time": [f"{day}T12:00" for day in dates],
                           "temperature_2m": [20] * len(dates),
                           "relative_humidity_2m": [50] * len(dates)},
            })

        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
            result = await WeatherProvider(client).estimate(55.65, 37.2, None, 30, False)
        self.assertEqual(result["days_used"], 30)
        self.assertFalse(result["history_complete"])
