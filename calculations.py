from bisect import bisect_left
from datetime import date
from math import atan, hypot, log, pi

from pydantic import BaseModel, ConfigDict, Field, model_validator


class Input(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="forbid")


class WeatherDay(Input):
    date: date
    temperature_c: float = Field(ge=-100, le=70)
    humidity_pct: float | None = Field(default=None, gt=0, le=100)
    dew_point_c: float | None = Field(default=None, ge=-150, le=70)
    precipitation_mm: float = Field(ge=0, le=3000)

    @model_validator(mode="after")
    def check_dew_point(self):
        if self.dew_point_c is None and self.humidity_pct is None:
            raise ValueError("Укажите влажность или точку росы")
        if self.dew_point_c is not None and self.dew_point_c > self.temperature_c:
            raise ValueError("Точка росы выше температуры воздуха")
        return self


def weather_index(days: list[WeatherDay], source: str) -> dict:
    """Days are consecutive and ordered from newest to oldest."""
    index = 0.0
    rain_date = None
    latest_dew_point = None
    steps = []
    for day in days:
        dew_point = day.dew_point_c
        if dew_point is None:
            gamma = log(day.humidity_pct / 100) + 17.625 * day.temperature_c / (243.04 + day.temperature_c)
            dew_point = 243.04 * gamma / (17.625 - gamma)
        if latest_dew_point is None:
            latest_dew_point = dew_point
        contribution = max(0, day.temperature_c) * max(0, day.temperature_c - dew_point)
        index += contribution
        steps.append({"date": day.date, "temperature_c": day.temperature_c,
                      "humidity_pct": day.humidity_pct, "dew_point_c": round(dew_point, 4),
                      "precipitation_mm": day.precipitation_mm,
                      "contribution": round(contribution, 4)})
        if day.precipitation_mm > 3:
            rain_date = day.date
            break
    # Without a reset the observed sum is only a lower bound. Class V has no upper limit.
    lower_class = bisect_left((300, 1000, 4000, 10000), index) + 1
    return {
        "steps": steps[::-1], "source": source, "date": days[0].date, "index": round(index, 4),
        "class": lower_class if rain_date or lower_class == 5 else None,
        "minimum_class": lower_class, "history_complete": rain_date is not None,
        "rain_reset_date": rain_date, "days_used": (days[0].date - day.date).days + 1,
        "temperature_c": days[0].temperature_c, "humidity_pct": days[0].humidity_pct,
        "dew_point_c": round(latest_dew_point, 2), "precipitation_mm": days[0].precipitation_mm,
    }


class HeatInput(Input):
    fire_type: str = Field(pattern="^(surface|crown)$")
    flame_temperature_k: float = Field(default=1273, gt=0, le=4000)
    flame_emissivity: float = Field(default=0.7, gt=0, le=1)
    target_temperature_k: float = Field(default=663, gt=0, le=4000)
    target_emissivity: float = Field(default=0.9, gt=0, le=1)
    flame_width_m: float = Field(gt=0, le=10000)
    flame_height_m: float = Field(gt=0, le=10000)
    distance_m: float = Field(gt=0, le=100000)
    critical_flux_kw_m2: float = Field(default=13.9, gt=0, le=1000)
    offset_x_m: float = Field(default=0, ge=-10000, le=10000)
    offset_y_m: float = Field(default=0, ge=-10000, le=10000)


def thermal_flux(inputs: HeatInput) -> dict:
    half_width = inputs.flame_width_m / 2
    half_height = inputs.flame_height_m * (0.75 if inputs.fire_type == "crown" else 0.5)
    emissivity = 1 / (1 / inputs.flame_emissivity + 1 / inputs.target_emissivity - 1)
    emission = emissivity * 5.7 * max(
        0, (inputs.flame_temperature_k / 100) ** 4 - (inputs.target_temperature_k / 100) ** 4
    ) / 1000

    def quarter(x, y, distance):
        length_x, length_y = hypot(x, distance), hypot(y, distance)
        return (x / length_x * atan(y / length_x) + y / length_y * atan(x / length_y)) / (2 * pi)

    def geometry(distance):
        x1, x2 = -half_width - inputs.offset_x_m, half_width - inputs.offset_x_m
        y1, y2 = -half_height - inputs.offset_y_m, half_height - inputs.offset_y_m
        return max(0, quarter(x2, y2, distance) - quarter(x1, y2, distance)
                   - quarter(x2, y1, distance) + quarter(x1, y1, distance))

    factor = geometry(inputs.distance_m)
    flux = emission * factor
    centered_distance = None
    if inputs.offset_x_m == inputs.offset_y_m == 0:
        low, high = 0., max(half_width, half_height)
        if emission > inputs.critical_flux_kw_m2:
            while emission * geometry(high) > inputs.critical_flux_kw_m2:
                high *= 2
            for _ in range(55):
                middle = (low + high) / 2
                if emission * geometry(middle) > inputs.critical_flux_kw_m2:
                    low = middle
                else:
                    high = middle
            centered_distance = high
        else:
            centered_distance = 0.

    return {
        "fire_type": inputs.fire_type, "dist_m": inputs.distance_m,
        "effective_emissivity": emissivity,
        "centered_quarter_view_factor": quarter(half_width, half_height, inputs.distance_m),
        "view_factor": factor, "flux_kw_m2": flux,
        "critical_flux_kw_m2": inputs.critical_flux_kw_m2,
        "critical_flux_reached": flux >= inputs.critical_flux_kw_m2,
        "centered_threshold_distance_m": centered_distance,
    }
