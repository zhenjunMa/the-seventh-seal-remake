"""Rebuild HD map foreground cutouts from each map's 2x HD background.

Original map foreground props (``objects/*_frame_000.png``) are mostly direct
cutouts of the map background used for Y-sorted character occlusion. Upscaling
those small transparent cutouts independently introduces dark premultiplied
edge fringes and blurry texture mismatches against the 2x HD background.

This tool identifies verified background-cutout objects across all maps,
rebuilds their 2x RGB directly from the map's 2x HD background with a clean
2x silhouette mask and 4px RGB gutter, updates ``assets/hd/manifest.json``
atomically, and prunes newly unreferenced ``assets/hd/dedup/*.webp`` files.
"""

import argparse
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import sys
import threading

import numpy as np
from PIL import Image

_TOOLS_DIR = str(Path(__file__).resolve().parent)
if _TOOLS_DIR not in sys.path:
    sys.path.insert(0, _TOOLS_DIR)

from incremental import write_bytes, write_json


RUNTIME = Path(__file__).resolve().parents[1]
WEB = RUNTIME / 'web'
MAPS_DIR = WEB / 'data/maps'
CATALOG_PATH = WEB / 'assets/image_catalog.json'
HD_DIR = WEB / 'assets/hd'
HD_MANIFEST_PATH = HD_DIR / 'manifest.json'

OBJECT_KEY_RE = re.compile(r'^(/assets/maps/[^/]+/objects/.+)_frame_(\d+)\.png$')
RELEASED_HD_FILE_RE = re.compile(r'^dedup/[a-f0-9]{64}\.webp$')


class CatalogReader:
    """Thread-safe reader for original 1x images stored in image_catalog.json."""

    def __init__(self, catalog):
        self.catalog = catalog
        self.pages = catalog['pages']
        self.images = catalog['images']
        self._lock = threading.Lock()
        self._cache = {}

    def _open_page(self, page_idx):
        with self._lock:
            cached = self._cache.get(page_idx)
            if cached is not None:
                return cached
        path = WEB / self.pages[page_idx]['path'].lstrip('/')
        with Image.open(path) as opened:
            image = opened.convert('RGBA')
        with self._lock:
            if len(self._cache) >= 24:
                self._cache.clear()
            self._cache[page_idx] = image
        return image

    def load(self, key):
        info = self.images.get(key)
        if not info or not info.get('regions'):
            return None
        out = Image.new('RGBA', (info['width'], info['height']), (0, 0, 0, 0))
        for rx, ry, rw, rh, page_idx, px, py in info['regions']:
            page = self._open_page(page_idx)
            out.paste(page.crop((px, py, px + rw, py + rh)), (rx, ry))
        return out


def load_hd_background(bg_entry):
    """Assemble a map's 2x HD background from map_tiles or single dedup file."""
    scale = bg_entry['scale']
    width, height = bg_entry['width'] * scale, bg_entry['height'] * scale
    if 'tiles' in bg_entry:
        tiles = bg_entry['tiles']
        tile_size = tiles['size']
        ext = tiles.get('ext', 'webp')
        folder = HD_DIR / 'map_tiles' / f"{tiles['sourceSha256']}-{tile_size}"
        out = Image.new('RGB', (width, height), (0, 0, 0))
        for y in range(0, bg_entry['height'], tile_size):
            for x in range(0, bg_entry['width'], tile_size):
                tile_path = folder / f'{x}-{y}.{ext}'
                with Image.open(tile_path) as opened:
                    out.paste(opened.convert('RGB'), (x * scale, y * scale))
        return np.asarray(out, dtype=np.uint8)
    file_ref = bg_entry.get('file')
    if not isinstance(file_ref, str) or not RELEASED_HD_FILE_RE.fullmatch(file_ref):
        return None
    with Image.open(HD_DIR / file_ref) as opened:
        image = opened.convert('RGB')
    if image.size != (width, height):
        return None
    return np.asarray(image, dtype=np.uint8)


def classify_cutout(orig_arr, bg_arr, draw_x, draw_y):
    """Return ('exact'|'shifted'|'skip', reason) after verifying 1x cutout match."""
    h, w = orig_arr.shape[:2]
    bg_h, bg_w = bg_arr.shape[:2]
    alpha = orig_arr[..., 3]
    mask = alpha > 0
    if not mask.any():
        return 'skip', 'empty'
    if ((alpha > 0) & (alpha < 255)).any():
        return 'skip', 'semi_alpha'

    # Every opaque pixel must lie within background bounds at the draw position.
    x0, y0 = max(0, draw_x), max(0, draw_y)
    x1, y1 = min(bg_w, draw_x + w), min(bg_h, draw_y + h)
    if x1 <= x0 or y1 <= y0:
        return 'skip', 'oob'
    in_mask = mask[y0 - draw_y:y1 - draw_y, x0 - draw_x:x1 - draw_x]
    if int(in_mask.sum()) != int(mask.sum()):
        return 'skip', 'oob'

    sub_o = orig_arr[y0 - draw_y:y1 - draw_y, x0 - draw_x:x1 - draw_x, :3]
    sub_bg = bg_arr[y0:y1, x0:x1, :3]
    diff = np.abs(sub_o - sub_bg)
    mean_diff = float(diff[in_mask].mean())
    pct_gt16 = float((diff.max(axis=-1)[in_mask] > 16).mean())
    if mean_diff < 1.5 and pct_gt16 < 0.001:
        return 'exact', f'diff={mean_diff:.3f}'

    # Check small +-2px integer shifts (original DAT half-step rounding like m17020/006).
    for oy in range(-2, 3):
        for ox in range(-2, 3):
            if ox == 0 and oy == 0:
                continue
            nx0, ny0 = max(0, draw_x + ox), max(0, draw_y + oy)
            nx1, ny1 = min(bg_w, draw_x + ox + w), min(bg_h, draw_y + oy + h)
            if nx1 <= nx0 or ny1 <= ny0:
                continue
            sm = mask[ny0 - (draw_y + oy):ny1 - (draw_y + oy), nx0 - (draw_x + ox):nx1 - (draw_x + ox)]
            if int(sm.sum()) != int(mask.sum()):
                continue
            so = orig_arr[ny0 - (draw_y + oy):ny1 - (draw_y + oy), nx0 - (draw_x + ox):nx1 - (draw_x + ox), :3]
            sb = bg_arr[ny0:ny1, nx0:nx1, :3]
            sd = np.abs(so - sb)
            if float(sd[sm].mean()) < 0.05 and not (sd.max(axis=-1)[sm] > 16).any():
                return 'shifted', f'shift=({ox},{oy})'

    return 'skip', f'distinct(diff={mean_diff:.2f},gt16={pct_gt16:.3f})'


_WRITE_LOCK = threading.Lock()


def write_dedup_bytes(path, data):
    """Thread-safe content-addressed write (safe on Windows when two maps share a hash)."""
    path = Path(path)
    with _WRITE_LOCK:
        if path.is_file() and path.stat().st_size == len(data):
            return False
        return write_bytes(path, data)


def dilate_mask(mask, radius):
    """Fast separable square dilation of a 2D boolean array by ``radius`` pixels."""
    if radius <= 0:
        return mask
    h, w = mask.shape
    padded_x = np.pad(mask, ((0, 0), (radius, radius)), mode='constant', constant_values=False)
    horiz = np.zeros_like(mask)
    for dx in range(2 * radius + 1):
        horiz |= padded_x[:, dx:dx + w]
    padded_y = np.pad(horiz, ((radius, radius), (0, 0)), mode='constant', constant_values=False)
    out = np.zeros_like(mask)
    for dy in range(2 * radius + 1):
        out |= padded_y[dy:dy + h, :]
    return out


def build_cutout_webp(orig_image, bg_hd_rgb, draw_x, draw_y, scale=2, gutter=4):
    """Crop RGB from 2x HD background, apply smooth 2x alpha and RGB gutter, encode WebP."""
    fw, fh = orig_image.size
    w2, h2 = fw * scale, fh * scale
    bg_h, bg_w = bg_hd_rgb.shape[:2]

    orig_alpha = orig_image.split()[3]
    alpha_2x_img = orig_alpha.resize((w2, h2), Image.Resampling.BILINEAR)
    alpha_2x = np.asarray(alpha_2x_img, dtype=np.uint8)

    # Keep background RGB inside the mask plus a 4px safety gutter so WebP YUV
    # macroblocks and WebGL linear filtering never bleed black into contour edges.
    keep_rgb = dilate_mask(alpha_2x > 0, gutter)

    out = np.zeros((h2, w2, 4), dtype=np.uint8)
    sx0, sy0 = max(0, draw_x * scale), max(0, draw_y * scale)
    sx1, sy1 = min(bg_w, draw_x * scale + w2), min(bg_h, draw_y * scale + h2)
    tx0, ty0 = sx0 - draw_x * scale, sy0 - draw_y * scale
    tx1, ty1 = tx0 + (sx1 - sx0), ty0 + (sy1 - sy0)
    if sx1 > sx0 and sy1 > sy0:
        out[ty0:ty1, tx0:tx1, :3] = bg_hd_rgb[sy0:sy1, sx0:sx1, :3]
    out[~keep_rgb, :3] = 0
    out[..., 3] = alpha_2x

    buf = BytesIO()
    Image.fromarray(out, 'RGBA').save(
        buf, 'WEBP', lossless=False, quality=90, alpha_quality=100, exact=True, method=4
    )
    data = buf.getvalue()
    return data, sha256(data).hexdigest()


def collect_map_groups(catalog, hd_images, only_maps=None):
    """Group uniquely placed, single-frame HD map object candidates by map background."""
    stems = defaultdict(set)
    for key in catalog['images']:
        match = OBJECT_KEY_RE.match(key)
        if match:
            stems[match.group(1)].add(int(match.group(2)))

    placements = defaultdict(set)
    for map_path in sorted(MAPS_DIR.glob('*.json')):
        data = json.loads(map_path.read_bytes())
        bg_key = data.get('background', {}).get('image')
        for obj in data.get('objects', ()):
            key = obj.get('image')
            if key:
                placements[key].add((bg_key, obj['draw_x'], obj['draw_y']))

    groups = defaultdict(list)
    skipped = defaultdict(int)
    for map_path in sorted(MAPS_DIR.glob('*.json')):
        if only_maps and map_path.stem.lower() not in only_maps:
            continue
        data = json.loads(map_path.read_bytes())
        bg_key = data.get('background', {}).get('image')
        bg_entry = hd_images.get(bg_key) if bg_key else None
        if not bg_entry or bg_entry.get('scale') != 2 or 'rect' in bg_entry:
            continue
        seen = set()
        for obj in data.get('objects', ()):
            key = obj.get('image')
            if not key or key in seen:
                continue
            seen.add(key)
            entry = hd_images.get(key)
            if not entry or entry.get('scale') != 2 or 'rect' in entry:
                continue
            file_ref = entry.get('file')
            if not isinstance(file_ref, str) or not RELEASED_HD_FILE_RE.fullmatch(file_ref):
                continue
            match = OBJECT_KEY_RE.match(key)
            if not match or int(match.group(2)) != 0 or len(stems[match.group(1)]) > 1:
                skipped['multiframe'] += 1
                continue
            if len(placements[key]) != 1:
                skipped['multiplace'] += 1
                continue
            groups[bg_key].append((key, obj['draw_x'], obj['draw_y'], entry))
    return groups, skipped


def process_map(bg_key, items, reader, bg_entry, dry_run):
    bg_orig = reader.load(bg_key)
    if bg_orig is None:
        return [], {'missing_orig_bg': len(items)}, 0, 0
    bg_orig_arr = np.asarray(bg_orig, dtype=np.float32)

    qualified = []
    counts = defaultdict(int)
    for key, draw_x, draw_y, entry in items:
        orig_img = reader.load(key)
        if orig_img is None:
            counts['missing_orig_obj'] += 1
            continue
        orig_arr = np.asarray(orig_img, dtype=np.float32)
        kind, _ = classify_cutout(orig_arr, bg_orig_arr, draw_x, draw_y)
        counts[kind] += 1
        if kind in ('exact', 'shifted'):
            qualified.append((key, draw_x, draw_y, orig_img, entry))

    if not qualified:
        return [], counts, 0, 0

    bg_hd_rgb = load_hd_background(bg_entry)
    if bg_hd_rgb is None:
        counts['missing_hd_bg'] += len(qualified)
        return [], counts, 0, 0

    updates = []
    old_bytes = 0
    new_bytes = 0
    for key, draw_x, draw_y, orig_img, entry in qualified:
        old_path = HD_DIR / entry['file']
        if old_path.is_file():
            old_bytes += old_path.stat().st_size
        data, digest = build_cutout_webp(orig_img, bg_hd_rgb, draw_x, draw_y, scale=2, gutter=4)
        new_bytes += len(data)
        new_ref = f'dedup/{digest}.webp'
        if not dry_run:
            write_dedup_bytes(HD_DIR / new_ref, data)
        updates.append((key, new_ref))
    return updates, counts, old_bytes, new_bytes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--map', action='append', dest='maps',
                        help='只处理指定地图 ID（可重复传入，例如 --map m17020）')
    parser.add_argument('--dry-run', action='store_true', help='仅统计不写盘')
    parser.add_argument('--workers', type=int, default=min(8, os.cpu_count() or 4), help='并发线程数')
    args = parser.parse_args()

    only_maps = {name.lower() for name in args.maps} if args.maps else None
    catalog = json.loads(CATALOG_PATH.read_bytes())
    manifest = json.loads(HD_MANIFEST_PATH.read_bytes())
    if manifest.get('version') != 1:
        raise SystemExit(f'不支持的高清清单版本：{manifest.get("version")}')
    hd_images = manifest['images']

    groups, skipped = collect_map_groups(catalog, hd_images, only_maps=only_maps)
    print(f'待检地图：{len(groups)} 张，候选对象：{sum(len(v) for v in groups.values())} 份（预过滤：{dict(skipped)}）', flush=True)

    reader = CatalogReader(catalog)
    totals = defaultdict(int)
    all_updates = []
    total_old = 0
    total_new = 0

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [
            pool.submit(process_map, bg_key, items, reader, hd_images[bg_key], args.dry_run)
            for bg_key, items in sorted(groups.items())
        ]
        for done, future in enumerate(as_completed(futures), 1):
            updates, counts, ob, nb = future.result()
            all_updates.extend(updates)
            total_old += ob
            total_new += nb
            for k, v in counts.items():
                totals[k] += v
            if done % 100 == 0 or done == len(futures):
                print(f'进度：{done}/{len(futures)} 张地图，已重切 {len(all_updates)} 份', flush=True)

    print(f'分类统计：{dict(totals)}', flush=True)
    print(f'重切物件总计：{len(all_updates)} 份，体积变化：{total_old / 1048576:.2f} MB -> {total_new / 1048576:.2f} MB', flush=True)

    if args.dry_run:
        print('dry-run 模式，未修改任何文件。')
        return

    changed = 0
    for key, new_ref in all_updates:
        if hd_images[key].get('file') != new_ref:
            hd_images[key]['file'] = new_ref
            changed += 1
    write_json(HD_MANIFEST_PATH, manifest, compact=True)

    # Prune only dedup files no longer referenced by ANY entry in manifest.json.
    referenced = {
        entry['file'] for entry in hd_images.values()
        if isinstance(entry.get('file'), str) and RELEASED_HD_FILE_RE.fullmatch(entry['file'])
    }
    pruned = 0
    pruned_bytes = 0
    dedup_dir = HD_DIR / 'dedup'
    for path in dedup_dir.glob('*.webp'):
        rel = f'dedup/{path.name}'
        if rel not in referenced:
            pruned_bytes += path.stat().st_size
            path.unlink()
            pruned += 1

    print(f'清单更新：{changed} 条记录；清理无引用旧 dedup 文件：{pruned} 份（释放 {pruned_bytes / 1048576:.2f} MB）')


if __name__ == '__main__':
    main()
