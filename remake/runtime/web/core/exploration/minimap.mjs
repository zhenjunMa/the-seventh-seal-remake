// Pure minimap projection and label layout helpers. No DOM or saved state.

export function resolveMinimapSnapshot({index, location}) {
  if (!index || !location?.map_id) return null;
  const regionId = index.maps?.[location.map_id];
  const region = regionId && index.regions?.[regionId];
  const room = region?.rooms?.[location.map_id];
  if (!region || !room) return null;
  return {
    regionId,
    kind: region.kind ?? 'single',
    title: region.title,
    image: region.image,
    imageWidth: region.image_width,
    imageHeight: region.image_height,
    worldWidth: region.world_width,
    worldHeight: region.world_height,
    roomCount: Object.keys(region.rooms).length,
    currentRoom: room,
    player: {
      x: room.x + location.x,
      y: room.y + location.y,
      direction: location.direction ?? 2,
    },
    markers: region.markers ?? [],
  };
}

export function fitMinimapRect(worldWidth, worldHeight, boxWidth, boxHeight, padding = 14) {
  const availW = Math.max(1, boxWidth - padding * 2);
  const availH = Math.max(1, boxHeight - padding * 2);
  const scale = Math.min(availW / worldWidth, availH / worldHeight);
  const drawWidth = worldWidth * scale;
  const drawHeight = worldHeight * scale;
  return {
    scale,
    offsetX: (boxWidth - drawWidth) / 2,
    offsetY: (boxHeight - drawHeight) / 2,
    drawWidth,
    drawHeight,
  };
}

function rectsOverlap(a, b, gap = 3) {
  return !(
    a.x + a.w + gap <= b.x ||
    b.x + b.w + gap <= a.x ||
    a.y + a.h + gap <= b.y ||
    b.y + b.h + gap <= a.y
  );
}

export function layoutMinimapLabels(markers, {
  scale,
  offsetX,
  offsetY,
  boxWidth,
  boxHeight,
  measureWidth = text => text.length * 11,
  labelHeight = 18,
  padX = 6,
  margin = 6,
}) {
  const placed = [];
  const items = markers.map(marker => {
    const ax = offsetX + marker.x * scale;
    const ay = offsetY + marker.y * scale;
    const w = Math.ceil(measureWidth(marker.label)) + padX * 2;
    const h = labelHeight;
    return {marker, ax, ay, w, h};
  });

  // Place top-to-bottom so vertical nudging stays tidy.
  items.sort((a, b) => a.ay - b.ay || a.ax - b.ax);

  const clamp = (x, y, w, h) => ({
    x: Math.max(margin, Math.min(boxWidth - margin - w, x)),
    y: Math.max(margin, Math.min(boxHeight - margin - h, y)),
    w,
    h,
  });

  for (const item of items) {
    const candidates = [
      clamp(item.ax - item.w / 2, item.ay - item.h - 10, item.w, item.h),
      clamp(item.ax - item.w / 2, item.ay + 10, item.w, item.h),
      clamp(item.ax + 10, item.ay - item.h / 2, item.w, item.h),
      clamp(item.ax - item.w - 10, item.ay - item.h / 2, item.w, item.h),
      clamp(item.ax - item.w / 2, item.ay - item.h - 26, item.w, item.h),
      clamp(item.ax - item.w / 2, item.ay + 26, item.w, item.h),
    ];
    let box = candidates.find(c => placed.every(other => !rectsOverlap(c, other.box)));
    if (!box) {
      box = candidates[0];
      for (let step = 0; step < 6 && placed.some(other => rectsOverlap(box, other.box)); step++) {
        box = clamp(box.x, box.y + (step % 2 === 0 ? 1 : -1) * (item.h + 4) * Math.ceil((step + 1) / 2), item.w, item.h);
      }
    }
    placed.push({...item, box});
  }
  return placed;
}
