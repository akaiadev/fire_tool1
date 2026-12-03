const MAP_LIMIT = 85.051128;
const TILE_SIZE = 256;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

class AssessmentMap {
  constructor(element, onClick) {
    this.element = element;
    this.canvas = element.querySelector("canvas");
    this.context = this.canvas.getContext("2d");
    this.tiles = element.querySelector("#tiles");
    this.tileCache = new Map();
    this.zoom = 8;
    this.center = this.project(55.65, 37.4);
    this.onClick = onClick;
    this.selection = null;
    this.point = null;
    this.features = [];
    this.refinements = [];
    this.color = () => "#aaa";
    this.drag = null;
    this.areaMode = false;
    this.forestZones = [];
    this.hazardZones = [];
    this.outline = [];
    this.samples = [];
    this.drawing = false;
    this.onRectangle = null;
    new ResizeObserver(() => this.draw()).observe(element);
    element.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button,a") || !event.isPrimary || event.button !== 0) return;
      this.drag = {x: event.clientX, y: event.clientY, center: this.center, moved: false};
      if (this.drawing && !this.outline.length) this.outline.push(this.position(event));
      element.setPointerCapture(event.pointerId);
    });
    element.addEventListener("pointermove", (event) => {
      if (!event.isPrimary) return;
      if (!this.drag) {
        this.onHover?.(this.position(event));
        return;
      }
      const dx = event.clientX - this.drag.x;
      const dy = event.clientY - this.drag.y;
      if (Math.hypot(dx, dy) > 5) this.drag.moved = true;
      if (this.drag.moved) {
        if (this.drawing) {
          const last = this.drag.lastPoint || [this.drag.x, this.drag.y];
          if (Math.hypot(event.clientX - last[0], event.clientY - last[1]) >= 5
              && this.outline.length < 499) {
            this.outline.push(this.position(event));
            this.drag.lastPoint = [event.clientX, event.clientY];
          }
        } else if (this.areaMode) {
          const rect = element.getBoundingClientRect();
          const start = this.unproject(this.drag.center[0] + this.drag.x - rect.left - element.clientWidth / 2,
                                       this.drag.center[1] + this.drag.y - rect.top - element.clientHeight / 2);
          const finish = this.unproject(this.drag.center[0] + event.clientX - rect.left - element.clientWidth / 2,
                                        this.drag.center[1] + event.clientY - rect.top - element.clientHeight / 2);
          this.selection = [Math.min(start[0], finish[0]), Math.min(start[1], finish[1]),
                            Math.max(start[0], finish[0]), Math.max(start[1], finish[1])];
        } else this.setCenter(this.drag.center[0] - dx, this.drag.center[1] - dy);
        this.draw();
      }
    });
    element.addEventListener("pointerup", (event) => {
      if (!this.drag || !event.isPrimary) return;
      const moved = this.drag.moved;
      this.drag = null;
      if (this.drawing) {
        if (this.outline.length < 500) this.outline.push(this.position(event));
        this.draw();
        return;
      }
      if (moved) {
        if (this.areaMode && this.selection && this.onRectangle) this.onRectangle(this.selection);
        return;
      }
      const rect = element.getBoundingClientRect();
      this.onClick(this.unproject(this.center[0] + event.clientX - rect.left - element.clientWidth / 2,
                                  this.center[1] + event.clientY - rect.top - element.clientHeight / 2));
    });
    element.addEventListener("pointercancel", () => { this.drag = null; });
    element.addEventListener("wheel", (event) => {
      event.preventDefault();
      if (this.lastScroll && performance.now() - this.lastScroll < 120) return;
      this.lastScroll = performance.now();
      this.changeZoom(event.deltaY < 0 ? 1 : -1);
    }, {passive: false});
    element.parentElement.querySelector("#zoom-plus").onclick = () => this.changeZoom(1);
    element.parentElement.querySelector("#zoom-minus").onclick = () => this.changeZoom(-1);
  }

  position(event) {
    const rect = this.element.getBoundingClientRect();
    return this.unproject(this.center[0] + event.clientX - rect.left - this.element.clientWidth / 2,
                          this.center[1] + event.clientY - rect.top - this.element.clientHeight / 2);
  }

  get scale() { return TILE_SIZE * 2 ** this.zoom; }

  setCenter(x, y) {
    this.center = [clamp(x, 0, this.scale), clamp(y, 0, this.scale)];
  }

  project(lat, lon) {
    const sine = Math.sin(clamp(lat, -MAP_LIMIT, MAP_LIMIT) * Math.PI / 180);
    return [(lon + 180) / 360 * this.scale,
            (.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * this.scale];
  }

  unproject(x, y) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / this.scale))) * 180 / Math.PI;
    const lon = x / this.scale * 360 - 180;
    return [clamp(lat, -MAP_LIMIT, MAP_LIMIT), clamp(lon, -180, 179.999999)];
  }

  changeZoom(amount) {
    const previous = this.scale;
    this.zoom = clamp(this.zoom + amount, 2, 17);
    this.center = this.center.map((value) => value * this.scale / previous);
    this.draw();
  }

  showPoint(lat, lon) {
    this.point = [lat, lon];
    const [x, y] = this.project(lat, lon);
    if (Math.abs(x - this.center[0]) > this.element.clientWidth / 2 - 25 ||
        Math.abs(y - this.center[1]) > this.element.clientHeight / 2 - 25) this.setCenter(x, y);
    this.draw();
  }

  showArea(bounds, fit = false) {
    const [south, west, north, east] = bounds;
    this.selection = bounds;
    if (fit) this.zoom = 17;
    this.point = null;
    while (this.zoom > 2) {
      const first = this.project(north, west);
      const last = this.project(south, east);
      if (last[0] - first[0] <= this.element.clientWidth - 35 &&
          last[1] - first[1] <= this.element.clientHeight - 35) break;
      this.zoom -= 1;
    }
    const first = this.project(north, west);
    const last = this.project(south, east);
    this.setCenter((first[0] + last[0]) / 2, (first[1] + last[1]) / 2);
    this.draw();
  }

  drawTiles(left, top, width, height) {
    const count = 2 ** this.zoom;
    const visible = new Set();
    for (let x = Math.max(0, Math.floor(left / TILE_SIZE)); x < count && x * TILE_SIZE < left + width; x++) {
      for (let y = Math.max(0, Math.floor(top / TILE_SIZE)); y < count && y * TILE_SIZE < top + height; y++) {
        const key = `${this.zoom}/${x}/${y}`;
        visible.add(key);
        if (!this.tileCache.has(key)) {
          const image = new Image(TILE_SIZE, TILE_SIZE);
          image.alt = "";
          image.crossOrigin = "anonymous";
          image.onerror = () => { image.hidden = true; };
          image.src = `https://tile.openstreetmap.org/${key}.png`;
          this.tiles.append(image);
          this.tileCache.set(key, image);
        }
        const image = this.tileCache.get(key);
        image.style.left = `${Math.round(x * TILE_SIZE - left)}px`;
        image.style.top = `${Math.round(y * TILE_SIZE - top)}px`;
      }
    }
    for (const [key, image] of this.tileCache) {
      if (visible.has(key)) continue;
      image.remove();
      this.tileCache.delete(key);
    }
  }

  draw(exportScale) {
    const width = this.element.clientWidth;
    const height = this.element.clientHeight;
    if (!width || !height) return;
    const density = exportScale || Math.min(2, devicePixelRatio);
    const left = this.center[0] - width / 2;
    const top = this.center[1] - height / 2;
    this.drawTiles(left, top, width, height);
    this.canvas.width = Math.round(width * density);
    this.canvas.height = Math.round(height * density);
    this.canvas.style.width = `${width}px`;
    this.canvas.style.height = `${height}px`;
    const ctx = this.context;
    ctx.setTransform(density, 0, 0, density, 0, 0);
    const screen = (lat, lon) => {
      const [x, y] = this.project(lat, lon);
      return [x - left, y - top];
    };
    // Coordinate grid stays available without background tiles.
    const spacing = this.zoom < 5 ? 20 : this.zoom < 8 ? 2 : this.zoom < 11 ? .5 : this.zoom < 14 ? .05 : .005;
    const [south, west] = this.unproject(left, top + height);
    const [north, east] = this.unproject(left + width, top);
    ctx.strokeStyle = "#425c492f";
    ctx.fillStyle = "#334e3f";
    ctx.font = "11px system-ui";
    for (let lon = Math.ceil(west / spacing) * spacing; lon <= east; lon += spacing) {
      const [x] = screen(0, lon);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke();
      ctx.fillText(`${+lon.toFixed(3)}°`, x + 3, 12);
    }
    for (let lat = Math.ceil(south / spacing) * spacing; lat <= north; lat += spacing) {
      const [, y] = screen(lat, 0);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke();
      ctx.fillText(`${+lat.toFixed(3)}°`, 5, y - 3);
    }
    const rectangle = (s, w, n, e, fill, stroke) => {
      const [x, y] = screen(n, w);
      const [xx, yy] = screen(s, e);
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(x, y, xx - x, yy - y); }
      ctx.strokeStyle = stroke;
      ctx.strokeRect(x, y, xx - x, yy - y);
    };
    for (const feature of this.features) {
      const [sw, , ne] = feature.geometry.coordinates[0];
      rectangle(sw[1], sw[0], ne[1], ne[0], this.color(feature.properties) + "b8", "#fff8");
    }
    const drawPolygon = (rings, fill, stroke) => {
      ctx.beginPath();
      for (const ring of rings) {
        ring.forEach(([lon, lat], index) => {
          const point = screen(lat, lon);
          if (index) ctx.lineTo(...point);
          else ctx.moveTo(...point);
        });
        ctx.closePath();
      }
      ctx.fillStyle = fill;
      ctx.fill("evenodd");
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    };
    for (const zone of this.forestZones) drawPolygon(zone.coordinates, "#24964d35", "#176238");
    for (const zone of this.hazardZones) drawPolygon(zone.coordinates, "#e23f4650", "#a52020");
    if (this.outline.length) {
      drawPolygon([this.outline.map(([lat, lon]) => [lon, lat])], "#3775ba25", "#275991");
    }
    for (const sample of this.samples) {
      const [x, y] = screen(sample.lat, sample.lon);
      ctx.beginPath(); ctx.arc(x, y, sample.refined ? 3 : 5, 0, Math.PI * 2);
      ctx.fillStyle = this.color(sample);
      ctx.fill();
      ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5; ctx.stroke();
    }
    for (const point of this.refinements) {
      const [x, y] = screen(point.lat, point.lon);
      ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2);
      ctx.fillStyle = point.land_cover.code === 10 ? "#a52020" : "#ffffff";
      ctx.fill();
      ctx.strokeStyle = "#632525"; ctx.lineWidth = 1; ctx.stroke();
    }
    if (this.selection) {
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      rectangle(...this.selection, null, "#243f35");
      ctx.setLineDash([]);
    }
    if (this.point) {
      const [x, y] = screen(...this.point);
      ctx.beginPath(); ctx.arc(x, y, 7, 0, Math.PI * 2);
      ctx.fillStyle = "#254938"; ctx.fill();
      ctx.strokeStyle = "white"; ctx.lineWidth = 2; ctx.stroke();
    }
  }
}
