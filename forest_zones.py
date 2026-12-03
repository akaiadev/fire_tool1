"""Delineation on a bounded WorldCover grid and stratified forest sampling."""
from concurrent.futures import ThreadPoolExecutor
from math import ceil, cos, radians, sqrt
from pathlib import Path
from random import Random
import os

import numpy as np
import rasterio
from rasterio.features import rasterize, shapes
from rasterio.transform import from_bounds
from rasterio.vrt import WarpedVRT

from providers import WORLD_COVER, demo_cover, tile_name

MAX_GRID_CELLS = 180_000


def forest_grid(bounds, detail_m, demo, outline, refine_outline):
    south, west, north, east = bounds
    lat_scale = 111195
    lon_scale = lat_scale * cos(radians((north + south) / 2))
    height, width = (north - south) * lat_scale, (east - west) * lon_scale
    step = max(detail_m, sqrt(height * width / MAX_GRID_CELLS),
               max(height, width) / 1200)
    rows, cols = ceil(height / step), ceil(width / step)
    transform = from_bounds(west, south, east, north, cols, rows)
    lons = west + (np.arange(cols) + .5) * transform.a
    lats = north + (np.arange(rows) + .5) * transform.e
    shape = rows, cols
    cover = np.zeros(shape, dtype='uint8')
    selected = (rasterize([outline], out_shape=shape, transform=transform).astype(bool)
                if outline else np.ones(shape, dtype=bool))
    if outline and not refine_outline:
        return selected, transform, step, 0, int(selected.sum()), []
    unread_tiles = []
    if demo:
        cover[:] = [[demo_cover(lat, lon) for lon in lons] for lat in lats]
    else:
        directory = os.getenv('WORLDCOVER_DIR')
        windows = []
        for tile_lat in sorted(set(np.floor(lats / 3))):
            row_ids = np.flatnonzero(np.floor(lats / 3) == tile_lat)
            for tile_lon in sorted(set(np.floor(lons / 3))):
                col_ids = np.flatnonzero(np.floor(lons / 3) == tile_lon)
                if selected[np.ix_(row_ids, col_ids)].any():
                    windows.append((row_ids, col_ids))

        def read_tile_grid(window):
            rr, cc = window
            name = tile_name(lats[rr[0]], lons[cc[0]])
            local = Path(directory) / name if directory else None
            path = str(local) if local and local.is_file() else f'{WORLD_COVER}/{name}'
            tile_transform = transform * rasterio.Affine.translation(int(cc[0]), int(rr[0]))
            try:
                with rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',
                                   GDAL_HTTP_TIMEOUT='8', GDAL_HTTP_MAX_RETRY='1',
                                   GDAL_HTTP_RETRY_DELAY='1'):
                    with rasterio.open(path) as src:
                        with WarpedVRT(src, crs='EPSG:4326', transform=tile_transform,
                                       width=len(cc), height=len(rr), nodata=0) as vrt:
                            return rr, cc, vrt.read(1), None
            except (OSError, RuntimeError):
                return rr, cc, 0, name

        with ThreadPoolExecutor(max_workers=4) as pool:
            for rr, cc, values, unread in pool.map(read_tile_grid, windows):
                cover[np.ix_(rr, cc)] = values
                if unread:
                    unread_tiles.append(unread)
    missing = int((selected & (cover == 0)).sum())
    return (cover == 10) & selected, transform, step, missing, int(selected.sum()), unread_tiles


def polygons(mask, transform):
    return [geometry for geometry, _ in shapes(mask.astype('uint8'), mask=mask,
                                                transform=transform, connectivity=4)]


def initial_samples(component_ids, count, rng):
    """Allocate across components, then sample from separate blocks of each component."""
    rows, cols = np.nonzero(component_ids)
    if not len(rows):
        return []
    ids = component_ids[rows, cols]
    order = np.argsort(ids, kind='stable')
    groups = np.split(order, np.flatnonzero(np.diff(ids[order])) + 1)
    groups.sort(key=len, reverse=True)
    points = []
    remaining = min(count, len(rows))
    for group_index, group in enumerate(groups[:remaining]):
        reserve = min(len(groups), count) - group_index - 1
        quota = min(len(group), max(1, round(count * len(group) / len(rows))),
                    remaining - reserve)
        for block in np.array_split(group, quota):
            index = rng.choice(block)
            points.append((int(rows[index]), int(cols[index])))
        remaining -= quota
    if remaining:
        unused = sorted(set(zip(rows.tolist(), cols.tolist())) - set(points))
        points.extend(rng.sample(unused, remaining))
    return points


def neighbourhood(center, mask, radius_m, pixel_height, pixel_width):
    row, col = center
    rows, cols = np.ogrid[:mask.shape[0], :mask.shape[1]]
    distance = ((rows - row) * pixel_height)**2 + ((cols - col) * pixel_width)**2
    return mask & (distance <= radius_m**2)


def refinement_samples(mask, center, count, rng):
    rows, cols = np.nonzero(mask)
    quadrants = (rows >= center[0]).astype(int) * 2 + (cols >= center[1])
    points = []
    for quadrant in range(4):
        candidates = [(int(rows[i]), int(cols[i])) for i in np.flatnonzero(quadrants == quadrant)
                      if (rows[i], cols[i]) != center]
        points.extend(rng.sample(candidates, min(count // 4, len(candidates))))
    return points


def assessed_hazard(mask, evaluated, pixel_height, pixel_width):
    """Assign each nearby forest pixel to its nearest evaluated sample, including gaps."""
    rows, cols = np.nonzero(mask)
    nearest = np.full(len(rows), np.inf)
    hazardous = np.zeros(len(rows), dtype=bool)
    for (row, col), danger in evaluated:
        distances = ((rows - row) * pixel_height)**2 + ((cols - col) * pixel_width)**2
        closer = distances < nearest
        hazardous[closer] = danger
        nearest[closer] = distances[closer]
    result = np.zeros_like(mask)
    result[rows, cols] = hazardous
    return result
