"""Generate pre-rendered minimap WebP thumbnails and coordinate index for all maps.

Classifies maps into:
- Modular isometric dungeons (REBIRTH, SILENCE, WING, JUDGELIGH, YEARN, RUINOUSLY, HELLWAY):
  stitched into transparent-background floor WebPs with cross-floor/external exit labels.
- Towns, interiors, and standalone outdoor maps:
  individual WebP thumbnails with next-map names labeled on every enterable doorway/exit.
"""
import argparse
from collections import defaultdict, deque
import glob
import json
import math
from pathlib import Path
import re
import struct

from PIL import Image, ImageDraw, ImageFilter

RUNTIME_ROOT = Path(__file__).resolve().parent.parent
WEB_ROOT = RUNTIME_ROOT / 'web'
MAPS_DIR = WEB_ROOT / 'data' / 'maps'
IMAGE_CATALOG_PATH = WEB_ROOT / 'assets' / 'image_catalog.json'
CHAPTER_RESOURCES_PATH = WEB_ROOT / 'data' / 'chapter_map_resources.json'
CHAPTER_STORY_PATH = WEB_ROOT / 'data' / 'chapter_story.json'
RUNTIME_CONTENT_PATH = WEB_ROOT / 'data' / 'runtime_content.json'
OUT_DIR = WEB_ROOT / 'content' / 'minimaps'

ISO_SX = 840
ISO_SY = 420
DUNGEON_PREFIXES = (
    'REBIRTH-',
    'SILENCE-',
    'WING-',
    'JUDGELIGH-',
    'YEARN-',
    'RUINOUSLY-',
    'HELLWAY-',
)

REBIRTH_SPECIAL_MARKERS = {
    ('REBIRTH-B01', 'exit', 'REBIRTH-A02'): ('传送 → 上层', 'warp'),
    ('REBIRTH-C03', 'exit', 'REBIRTH-D03'): ('传送 → 深层', 'warp'),
    ('REBIRTH-D03', 'exit', 'REBIRTH-C03'): ('传送 → 上层', 'warp'),
    ('REBIRTH-J01', 'exit', 'REBIRTH-M07'): ('折返传送', 'warp'),
    ('REBIRTH-A02', 'trigger', 2): ('第七试炼', 'portal'),
    ('REBIRTH-A03', 'trigger', 2): ('水之试炼', 'portal'),
    ('REBIRTH-A04', 'trigger', 2): ('火之试炼', 'portal'),
    ('REBIRTH-B02', 'trigger', 2): ('风之试炼', 'portal'),
    ('REBIRTH-B03', 'trigger', 2): ('地之试炼', 'portal'),
    ('REBIRTH-C01', 'trigger', 2): ('月之试炼', 'portal'),
    ('REBIRTH-D01', 'trigger', 2): ('日之试炼', 'portal'),
    ('REBIRTH-S01', 'trigger', 5): ('离开遗迹', 'exit'),
}


def load_bg_loader():
    catalog = json.loads(IMAGE_CATALOG_PATH.read_text(encoding='utf-8'))
    pages = catalog['pages']
    images = catalog['images']
    page_cache = {}

    def load_bg(map_id):
        key = f'/assets/maps/{map_id.lower()}/background.png'
        info = images.get(key)
        if not info:
            return None
        im = Image.new('RGBA', (info['width'], info['height']), (0, 0, 0, 255))
        for x, y, w, h, pi, px, py in info['regions']:
            if pi not in page_cache:
                # Keep cache bounded so memory stays low across 562 maps
                if len(page_cache) > 48:
                    page_cache.clear()
                page_cache[pi] = Image.open(WEB_ROOT / pages[pi]['path'].lstrip('/')).convert('RGBA')
            im.paste(page_cache[pi].crop((px, py, px + w, py + h)), (x, y))
        return im

    return load_bg


def merged_exits(map_data, cmr):
    mid = map_data['id']
    extra = cmr.get('exits_by_map', {}).get(mid, [])
    extra_ids = {e['id'] for e in extra}
    return [e for e in map_data.get('exits', []) if e['id'] not in extra_ids] + extra


def cluster_cells(cells):
    """Split exit cells into spatially connected doorway clusters (pixel centroids)."""
    if not cells:
        return []
    pts = [(c['x'], c['y']) for c in cells]
    remaining = set(pts)
    clusters = []
    while remaining:
        start = next(iter(remaining))
        q = deque([start])
        remaining.remove(start)
        group = [start]
        while q:
            ux, uy = q.popleft()
            neighbors = [p for p in remaining if abs(p[0] - ux) <= 2 and abs(p[1] - uy) <= 2]
            for nb in neighbors:
                remaining.remove(nb)
                group.append(nb)
                q.append(nb)
        cx = sum(x + 0.5 for x, _ in group) / len(group) * 16
        cy = sum(y + 0.5 for _, y in group) / len(group) * 16
        clusters.append((cx, cy))
    return clusters


def dedupe_markers(markers, merge_dist=140.0):
    """Merge duplicate markers with the same label & target that are right next to each other."""
    merged = []
    for m in markers:
        found = None
        for existing in merged:
            if (
                existing['label'] == m['label']
                and existing.get('target_map') == m.get('target_map')
                and math.hypot(existing['x'] - m['x'], existing['y'] - m['y']) <= merge_dist
            ):
                found = existing
                break
        if found:
            n = found['_count']
            found['x'] = round((found['x'] * n + m['x']) / (n + 1), 1)
            found['y'] = round((found['y'] * n + m['y']) / (n + 1), 1)
            found['_count'] = n + 1
        else:
            merged.append({**m, '_count': 1})
    for m in merged:
        m.pop('_count', None)
    return merged


def tlk_choice_targets(record):
    """Extract choice branch target record IDs from a native TLK record."""
    targets = []
    if record.get('kind') != 0 or record.get('style') != 1:
        return targets
    raw_hex = record.get('raw_hex')
    if raw_hex:
        raw = bytes.fromhex(raw_hex)
        if len(raw) == 0x66F:
            for idx in range(3):
                off = 0x537 + idx * 104
                target = struct.unpack_from('<I', raw, off + 100)[0]
                if target > 0:
                    targets.append(target)
    elif isinstance(record.get('choices'), list):
        for c in record['choices']:
            target = c.get('recordId') or c.get('record_id') or 0
            if isinstance(target, int) and target > 0:
                targets.append(target)
    return targets


def story_world_map_triggers(story_map):
    """Find StoryFlow triggers whose TLK chain opens the world map (mutation_type==9, mutation_index==0)."""
    results = []
    recs = {r['id']: r for r in story_map.get('records', [])}
    for desc in story_map.get('descriptors', []):
        if desc.get('state_raw') != 2 or not desc.get('cells'):
            continue
        visited = set()
        stack = [desc.get('field_26_raw')]
        opens_world_map = False
        while stack:
            rid = stack.pop()
            if not rid or rid in visited or rid not in recs:
                continue
            visited.add(rid)
            r = recs[rid]
            if r.get('mutation_type') == 9 and r.get('mutation_index') == 0:
                opens_world_map = True
                break
            if r.get('kind') != 2:
                for nxt in (r.get('next'), r.get('if_true'), r.get('if_false')):
                    if isinstance(nxt, int) and nxt > 0:
                        stack.append(nxt)
                for nxt in tlk_choice_targets(r):
                    stack.append(nxt)
        if opens_world_map:
            for cx, cy in cluster_cells(desc['cells']):
                results.append((desc.get('id'), cx, cy))
    return results


def story_trigger_transfers(mid, story_map, all_maps):
    """Find StoryFlow triggers whose TLK chain contains a kind==2 map transfer."""
    results = []
    recs = {r['id']: r for r in story_map.get('records', [])}
    for desc in story_map.get('descriptors', []):
        if desc.get('state_raw') != 2 or not desc.get('cells'):
            continue
        visited = set()
        stack = [desc.get('field_26_raw')]
        targets = []
        while stack:
            rid = stack.pop()
            if not rid or rid in visited or rid not in recs:
                continue
            visited.add(rid)
            r = recs[rid]
            if r.get('kind') == 2 and r.get('text_raw'):
                m = re.match(r'^([A-Za-z0-9_-]+)\.dat$', r['text_raw'].strip(), re.I)
                if m:
                    tid = m.group(1).upper()
                    if tid in all_maps and tid != mid and tid not in targets:
                        targets.append(tid)
            else:
                for nxt in (r.get('if_true'), r.get('if_false')):
                    if isinstance(nxt, int):
                        stack.append(nxt)
        if targets:
            for cx, cy in cluster_cells(desc['cells']):
                tid = targets[0]
                results.append((cx, cy, tid))
    return results


def build_all(only_group=None, index_only=False):
    all_maps = {}
    for p in sorted(glob.glob(str(MAPS_DIR / '*.json'))):
        d = json.loads(Path(p).read_text(encoding='utf-8'))
        all_maps[d['id']] = d

    cmr = json.loads(CHAPTER_RESOURCES_PATH.read_text(encoding='utf-8'))
    story = json.loads(CHAPTER_STORY_PATH.read_text(encoding='utf-8'))
    rc = json.loads(RUNTIME_CONTENT_PATH.read_text(encoding='utf-8'))
    load_bg = None if index_only else load_bg_loader()

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    # Clean old files when doing full rebuild
    if only_group == 'all' and not index_only:
        for old in OUT_DIR.glob('*.webp'):
            old.unlink()

    regions = {}
    map_to_region = {}
    stitched_map_ids = set()

    # 1. Build stitched modular isometric dungeon floors
    prefixes = ('REBIRTH-',) if only_group == 'rebirth' else DUNGEON_PREFIXES
    for pref in prefixes:
        d_maps = {k: v for k, v in all_maps.items() if k.startswith(pref)}
        adj = defaultdict(list)
        iso_pairs = set()
        for mid, d in d_maps.items():
            for e in merged_exits(d, cmr):
                v = e.get('target_map')
                if e.get('state') != 'ready' or v not in d_maps or not e.get('cells'):
                    continue
                cx = sum(c['x'] for c in e['cells']) / len(e['cells']) * 16
                cy = sum(c['y'] for c in e['cells']) / len(e['cells']) * 16
                ex_x, ex_y = e.get('entry', {}).get('x', 0), e.get('entry', {}).get('y', 0)
                dx, dy = cx - ex_x, cy - ex_y
                if 700 < abs(dx) < 920 and 300 < abs(dy) < 500:
                    gx = 1 if dx > 0 and dy < 0 else (-1 if dx < 0 and dy > 0 else 0)
                    gy = 1 if dx > 0 and dy > 0 else (-1 if dx < 0 and dy < 0 else 0)
                    adj[mid].append((v, gx, gy))
                    adj[v].append((mid, -gx, -gy))
                    iso_pairs.add((mid, v))

        seen = set()
        floor_idx = 0
        for start_id in sorted(d_maps):
            if start_id in seen:
                continue
            grid = {start_id: (0, 0)}
            q = deque([start_id])
            seen.add(start_id)
            while q:
                u = q.popleft()
                ux, uy = grid[u]
                for v, gx, gy in adj[u]:
                    if v not in grid:
                        grid[v] = (ux + gx, uy + gy)
                        seen.add(v)
                        q.append(v)

            floor_idx += 1
            slug = pref.rstrip('-').lower()
            region_id = f'dungeon_{slug}_{floor_idx}'
            base_name = d_maps[start_id].get('name') or pref.rstrip('-')

            raw_pos = {mid: ((gx + gy) * ISO_SX, (gy - gx) * ISO_SY) for mid, (gx, gy) in grid.items()}
            min_x = min(p[0] for p in raw_pos.values())
            min_y = min(p[1] for p in raw_pos.values())
            max_x = max(p[0] + d_maps[m]['movement']['width'] * 16 for m, p in raw_pos.items())
            max_y = max(p[1] + d_maps[m]['movement']['height'] * 16 for m, p in raw_pos.items())
            raw_w, raw_h = max_x - min_x, max_y - min_y

            scale = min(1400 / raw_w, 960 / raw_h, 0.55)
            out_w, out_h = max(1, round(raw_w * scale)), max(1, round(raw_h * scale))
            out_file = f'{region_id}.webp'
            if not index_only:
                # Transparent RGBA canvas so the stitched dungeon floats cleanly with zero border box!
                canvas = Image.new('RGBA', (out_w, out_h), (0, 0, 0, 0))

                for mid, (px, py) in sorted(raw_pos.items(), key=lambda kv: (kv[1][1], kv[1][0])):
                    bg = load_bg(mid)
                    if bg is None:
                        continue
                    tw, th = max(1, round(bg.width * scale)), max(1, round(bg.height * scale))
                    tile = bg.resize((tw, th), Image.Resampling.LANCZOS)
                    mask = Image.new('L', (tw, th), 0)
                    dr = ImageDraw.Draw(mask)
                    cx, cy = tw / 2, th / 2
                    hw, hh = ISO_SX * scale * 1.06, ISO_SY * scale * 1.12
                    dr.polygon([(cx, cy - hh), (cx + hw, cy), (cx, cy + hh), (cx - hw, cy)], fill=255)
                    mask = mask.filter(ImageFilter.GaussianBlur(radius=max(1, round(4 * scale))))
                    ox, oy = round((px - min_x) * scale), round((py - min_y) * scale)
                    canvas.paste(tile, (ox, oy), mask)

                canvas.save(OUT_DIR / out_file, 'WEBP', quality=82, method=4)

            rooms = {}
            markers = []
            for mid, (px, py) in raw_pos.items():
                d = d_maps[mid]
                rooms[mid] = {
                    'x': px - min_x,
                    'y': py - min_y,
                    'width': d['movement']['width'] * 16,
                    'height': d['movement']['height'] * 16,
                }
                map_to_region[mid] = region_id
                stitched_map_ids.add(mid)

                for e in merged_exits(d, cmr):
                    if e.get('state') != 'ready' or not e.get('cells'):
                        continue
                    t = e.get('target_map')
                    if e.get('kind') == 'world-map-event':
                        for cx, cy in cluster_cells(e['cells']):
                            markers.append({
                                'label': '世界地图',
                                'kind': 'exit',
                                'map_id': mid,
                                'x': round(px - min_x + cx, 1),
                                'y': round(py - min_y + cy, 1),
                            })
                        continue
                    if not t or t == mid:
                        continue
                    spec = REBIRTH_SPECIAL_MARKERS.get((mid, 'exit', t))
                    if spec:
                        for cx, cy in cluster_cells(e['cells']):
                            markers.append({
                                'label': spec[0],
                                'kind': spec[1],
                                'map_id': mid,
                                'target_map': t,
                                'x': round(px - min_x + cx, 1),
                                'y': round(py - min_y + cy, 1),
                            })
                    elif t not in grid or (mid, t) not in iso_pairs:
                        target_name = all_maps.get(t, {}).get('name') or t
                        same_dungeon = t.startswith(pref)
                        label = f'传送 → {target_name}' if same_dungeon and target_name == base_name else target_name
                        kind = 'warp' if same_dungeon else 'exit'
                        for cx, cy in cluster_cells(e['cells']):
                            markers.append({
                                'label': label,
                                'kind': kind,
                                'map_id': mid,
                                'target_map': t,
                                'x': round(px - min_x + cx, 1),
                                'y': round(py - min_y + cy, 1),
                            })

                story_map = story['maps'].get(mid, {})
                special_trigger_ids = set()
                for desc in story_map.get('descriptors', []):
                    spec = REBIRTH_SPECIAL_MARKERS.get((mid, 'trigger', desc.get('id')))
                    cells = desc.get('cells') or []
                    if spec and cells:
                        special_trigger_ids.add(desc.get('id'))
                        cx = sum(c['x'] + 0.5 for c in cells) / len(cells) * 16
                        cy = sum(c['y'] + 0.5 for c in cells) / len(cells) * 16
                        markers.append({
                            'label': spec[0],
                            'kind': spec[1],
                            'map_id': mid,
                            'x': round(px - min_x + cx, 1),
                            'y': round(py - min_y + cy, 1),
                        })

                for desc_id, cx, cy in story_world_map_triggers(story_map):
                    if desc_id in special_trigger_ids:
                        continue
                    markers.append({
                        'label': '世界地图',
                        'kind': 'exit',
                        'map_id': mid,
                        'x': round(px - min_x + cx, 1),
                        'y': round(py - min_y + cy, 1),
                    })

            regions[region_id] = {
                'id': region_id,
                'kind': 'dungeon',
                'title': base_name,
                'image': f'content/minimaps/{out_file}',
                'image_width': out_w,
                'image_height': out_h,
                'world_width': raw_w,
                'world_height': raw_h,
                'rooms': rooms,
                'markers': dedupe_markers(markers),
            }

    print(f'Built {len(regions)} stitched dungeon floors covering {len(stitched_map_ids)} maps')

    # 2. Build individual thumbnails for all remaining maps (towns, rooms, forests, standalone areas)
    if only_group != 'rebirth':
        single_count = 0
        for mid, d in sorted(all_maps.items()):
            if mid in stitched_map_ids:
                continue
            raw_w = d['movement']['width'] * 16
            raw_h = d['movement']['height'] * 16
            scale = min(1024 / raw_w, 768 / raw_h, 0.75)
            out_w, out_h = max(1, round(raw_w * scale)), max(1, round(raw_h * scale))

            region_id = f'map_{mid.lower()}'
            out_file = f'{region_id}.webp'
            if index_only:
                if not (OUT_DIR / out_file).exists():
                    continue
            else:
                bg = load_bg(mid)
                if bg is None:
                    continue
                thumb = bg.resize((out_w, out_h), Image.Resampling.LANCZOS)
                thumb.save(OUT_DIR / out_file, 'WEBP', quality=80, method=4)

            markers = []
            seen_trigger_targets = set()
            for e in merged_exits(d, cmr):
                if e.get('state') != 'ready' or not e.get('cells'):
                    continue
                if e.get('kind') == 'world-map-event':
                    for cx, cy in cluster_cells(e['cells']):
                        markers.append({
                            'label': '世界地图',
                            'kind': 'exit',
                            'map_id': mid,
                            'x': round(cx, 1),
                            'y': round(cy, 1),
                        })
                    continue
                t = e.get('target_map')
                if not t or t == mid:
                    continue
                target_name = all_maps.get(t, {}).get('name') or t
                for cx, cy in cluster_cells(e['cells']):
                    markers.append({
                        'label': target_name,
                        'kind': 'portal',
                        'map_id': mid,
                        'target_map': t,
                        'x': round(cx, 1),
                        'y': round(cy, 1),
                    })
                    seen_trigger_targets.add(t)

            # Routes (world-map exits registered in runtime_content)
            for route in rc.get('maps', {}).get(mid, {}).get('routes', []):
                desc = next(
                    (
                        row for row in cmr.get('trigger_regions', {}).get(mid, [])
                        if (route.get('descriptor_id') is None and row.get('field_26_raw') == route.get('record_id'))
                        or row.get('id') == route.get('descriptor_id')
                    ),
                    None,
                )
                if desc and desc.get('cells'):
                    for cx, cy in cluster_cells(desc['cells']):
                        markers.append({
                            'label': '世界地图',
                            'kind': 'exit',
                            'map_id': mid,
                            'x': round(cx, 1),
                            'y': round(cy, 1),
                        })

            # Conditional StoryFlow map transfers & world-map opening triggers
            story_map = story['maps'].get(mid, {})
            for _desc_id, cx, cy in story_world_map_triggers(story_map):
                markers.append({
                    'label': '世界地图',
                    'kind': 'exit',
                    'map_id': mid,
                    'x': round(cx, 1),
                    'y': round(cy, 1),
                })
            for cx, cy, tid in story_trigger_transfers(mid, story_map, all_maps):
                if tid in seen_trigger_targets:
                    continue
                target_name = all_maps.get(tid, {}).get('name') or tid
                markers.append({
                    'label': target_name,
                    'kind': 'portal',
                    'map_id': mid,
                    'target_map': tid,
                    'x': round(cx, 1),
                    'y': round(cy, 1),
                })

            regions[region_id] = {
                'id': region_id,
                'kind': 'single',
                'title': d.get('name') or mid,
                'image': f'content/minimaps/{out_file}',
                'image_width': out_w,
                'image_height': out_h,
                'world_width': raw_w,
                'world_height': raw_h,
                'rooms': {
                    mid: {'x': 0, 'y': 0, 'width': raw_w, 'height': raw_h},
                },
                'markers': dedupe_markers(markers),
            }
            map_to_region[mid] = region_id
            single_count += 1

        print(f'Built {single_count} individual town/room/outdoor thumbnails')

    index = {
        'schema': 'seventh-seal-minimap-index',
        'version': 1,
        'maps': map_to_region,
        'regions': regions,
    }
    (OUT_DIR / 'index.json').write_text(
        json.dumps(index, ensure_ascii=False, separators=(',', ':')),
        encoding='utf-8',
    )
    total_mb = sum(f.stat().st_size for f in OUT_DIR.glob('*.webp')) / (1024 * 1024)
    idx_kb = (OUT_DIR / 'index.json').stat().st_size / 1024
    print(f'Done! {len(map_to_region)} maps -> {len(regions)} regions, {total_mb:.2f} MB WebP + {idx_kb:.1f} KB index.json')


def main():
    parser = argparse.ArgumentParser(description='Export pre-generated minimap thumbnails.')
    parser.add_argument('--group', default='all', choices=['all', 'rebirth'])
    parser.add_argument('--index-only', action='store_true', help='Regenerate index.json without re-encoding WebP thumbnails.')
    args = parser.parse_args()
    build_all(only_group=args.group, index_only=args.index_only)


if __name__ == '__main__':
    main()
