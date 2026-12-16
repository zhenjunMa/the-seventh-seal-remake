import {fitMinimapRect, layoutMinimapLabels} from './core/exploration/minimap.mjs';

const LOGICAL_WIDTH = 560;
const LOGICAL_HEIGHT = 416;

const MARKER_COLORS = {
  portal: {fill: '#7ae3ff', stroke: '#0b1c26'},
  warp: {fill: '#d8a2ff', stroke: '#200c2e'},
  exit: {fill: '#86f09f', stroke: '#0c2614'},
};

export class SceneMinimapView {
  constructor({root, onClose = () => {}}) {
    this.root = root;
    this.onClose = onClose;
    this.viewport = root.querySelector('.scene-minimap-viewport');
    this.canvas = root.querySelector('canvas');
    this.ctx = this.canvas.getContext('2d');
    this.openState = false;
    this.snapshot = null;
    this.imageCache = new Map();
    this.currentImage = null;
    this.raf = 0;

    this.root.addEventListener('pointerdown', event => {
      event.preventDefault();
      this.close();
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(root);
  }

  get isOpen() {
    return this.openState;
  }

  resize() {
    const rect = this.root.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const scale = Math.min(rect.width / 640, rect.height / 480);
    this.viewport.style.setProperty('--minimap-scale', String(scale));
    if (this.openState) this.syncCanvasBackingStore();
  }

  syncCanvasBackingStore() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = Number(this.viewport.style.getPropertyValue('--minimap-scale')) || 1;
    const ratio = Math.max(1, dpr * scale);
    const targetW = Math.round(LOGICAL_WIDTH * ratio);
    const targetH = Math.round(LOGICAL_HEIGHT * ratio);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  }

  loadImage(path) {
    let entry = this.imageCache.get(path);
    if (entry) return entry;
    const img = new Image();
    const promise = new Promise((resolve, reject) => {
      img.onload = () => {
        const done = () => resolve(img);
        if (typeof img.decode === 'function') img.decode().then(done, done);
        else done();
      };
      img.onerror = () => reject(new Error(`缩略图加载失败：${path}`));
    });
    img.src = path;
    entry = {img, promise, loaded: false};
    promise.then(() => { entry.loaded = true; }, () => { this.imageCache.delete(path); });
    this.imageCache.set(path, entry);
    return entry;
  }

  preload(path) {
    if (path) this.loadImage(path);
  }

  open(snapshot) {
    this.snapshot = snapshot;
    this.openState = true;
    this.root.hidden = false;
    this.resize();
    this.syncCanvasBackingStore();

    const entry = this.loadImage(snapshot.image);
    this.currentImage = entry.loaded ? entry.img : null;
    if (!entry.loaded) {
      entry.promise.then(img => {
        if (this.openState && this.snapshot?.image === snapshot.image) {
          this.currentImage = img;
        }
      }, () => {});
    }

    this.root.focus({preventScroll: true});
    this.startLoop();
  }

  close({notify = true} = {}) {
    if (!this.openState) return;
    this.openState = false;
    this.snapshot = null;
    this.currentImage = null;
    this.root.hidden = true;
    if (this.raf) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
    if (notify) this.onClose();
  }

  key(key, repeat = false) {
    if (!this.openState) return false;
    if (key === 'm' || key === 'Escape') {
      if (!repeat) this.close();
      return true;
    }
    return key !== 'Tab';
  }

  startLoop() {
    if (this.raf) cancelAnimationFrame(this.raf);
    const frame = now => {
      if (!this.openState) {
        this.raf = 0;
        return;
      }
      this.draw(now);
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  draw(now) {
    const {ctx, snapshot} = this;
    if (!snapshot) return;
    this.syncCanvasBackingStore();

    ctx.clearRect(0, 0, LOGICAL_WIDTH, LOGICAL_HEIGHT);

    const fit = fitMinimapRect(snapshot.worldWidth, snapshot.worldHeight, LOGICAL_WIDTH, LOGICAL_HEIGHT, 18);

    if (!this.currentImage) {
      ctx.save();
      ctx.font = '600 12px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.85)';
      ctx.strokeText('正在载入地图…', LOGICAL_WIDTH / 2, LOGICAL_HEIGHT / 2);
      ctx.fillStyle = '#e6eef7';
      ctx.fillText('正在载入地图…', LOGICAL_WIDTH / 2, LOGICAL_HEIGHT / 2);
      ctx.restore();
      return;
    }

    // Frameless thumbnail floating directly over dimmed game screen.
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.65)';
    ctx.shadowBlur = 16;
    ctx.drawImage(this.currentImage, fit.offsetX, fit.offsetY, fit.drawWidth, fit.drawHeight);
    ctx.restore();

    // Subtle highlight on current room inside multi-room stitched dungeons.
    if (snapshot.roomCount > 1 && snapshot.currentRoom) {
      const r = snapshot.currentRoom;
      const rx = fit.offsetX + (r.x + r.width / 2) * fit.scale;
      const ry = fit.offsetY + (r.y + r.height / 2) * fit.scale;
      const hw = 440 * fit.scale;
      const hh = 225 * fit.scale;
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 224, 102, 0.65)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(rx, ry - hh);
      ctx.lineTo(rx + hw, ry);
      ctx.lineTo(rx, ry + hh);
      ctx.lineTo(rx - hw, ry);
      ctx.closePath();
      ctx.stroke();
      ctx.restore();
    }

    // Draw exit / room / portal names directly on the map (no boxes or frames).
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
    const labels = layoutMinimapLabels(snapshot.markers, {
      scale: fit.scale,
      offsetX: fit.offsetX,
      offsetY: fit.offsetY,
      boxWidth: LOGICAL_WIDTH,
      boxHeight: LOGICAL_HEIGHT,
      measureWidth: text => ctx.measureText(text).width,
      labelHeight: 15,
      padX: 3,
      margin: 6,
    });

    for (const item of labels) {
      const palette = MARKER_COLORS[item.marker.kind] ?? MARKER_COLORS.portal;
      const {ax, ay, box} = item;
      const lx = box.x + box.w / 2;
      const ly = box.y + box.h / 2;

      ctx.save();
      // Only draw a subtle connector line when the label was pushed away from its anchor.
      if (Math.hypot(lx - ax, ly - ay) > 16) {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(lx, ly);
        ctx.stroke();
      }

      // Small crisp anchor diamond at the doorway/exit
      ctx.fillStyle = palette.fill;
      ctx.strokeStyle = palette.stroke;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(ax, ay - 3.6);
      ctx.lineTo(ax + 3.6, ay);
      ctx.lineTo(ax, ay + 3.6);
      ctx.lineTo(ax - 3.6, ay);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      // Room / next-map name written directly on the map with dark outline
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3.2;
      ctx.strokeStyle = 'rgba(6, 10, 16, 0.92)';
      ctx.strokeText(item.marker.label, lx, ly);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(item.marker.label, lx, ly);
      ctx.restore();
    }

    // Current scene name written directly at top of map (no frame/box)
    if (snapshot.title) {
      ctx.save();
      ctx.font = '700 13px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3.5;
      ctx.strokeStyle = 'rgba(6, 10, 16, 0.9)';
      const titleY = Math.max(4, fit.offsetY - 14);
      ctx.strokeText(snapshot.title, LOGICAL_WIDTH / 2, titleY);
      ctx.fillStyle = '#f5e2b5';
      ctx.fillText(snapshot.title, LOGICAL_WIDTH / 2, titleY);
      ctx.restore();
    }

    // Player bright yellow dot with gentle pulse halo
    const px = fit.offsetX + snapshot.player.x * fit.scale;
    const py = fit.offsetY + snapshot.player.y * fit.scale;
    const pulse = 0.5 + 0.5 * Math.sin(now / 260);

    ctx.save();
    ctx.beginPath();
    ctx.arc(px, py, 7.5 + pulse * 3.5, 0, Math.PI * 2);
    ctx.fillStyle = `rgba(255, 216, 77, ${0.2 + (1 - pulse) * 0.24})`;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(px, py, 4.6, 0, Math.PI * 2);
    ctx.fillStyle = '#ffd84d';
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#1b1404';
    ctx.stroke();
    ctx.restore();
  }

  dispose() {
    this.close({notify: false});
    this.resizeObserver.disconnect();
  }
}
