"""Encode the installed HD pack into a separate WebP release tree."""

from concurrent.futures import ProcessPoolExecutor
from hashlib import file_digest, sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import shutil

from PIL import Image, features

from export_battle_packs import inventory
from export_hd_animations import SKIP_FX_LAYER
from incremental import write_bytes, write_json


def read_manifest(path):
    data = json.loads(path.read_bytes())
    if data.get('version') != 1:
        raise ValueError(f'不支持的高清素材清单版本：{path}')
    return data


def local_image(key):
    path = Path(key.removeprefix('/assets/'))
    if not key.startswith('/assets/') or '..' in path.parts or path.suffix != '.png':
        raise ValueError(f'高清素材路径无效：{key}')
    return path


def tile_paths(row):
    tiles = row['tiles']
    digest, size = tiles['sourceSha256'], tiles['size']
    if not re.fullmatch(r'[a-f0-9]{64}', digest) or size != 1024 // row['scale']:
        raise ValueError(f'高清地图切片索引无效：{tiles}')
    folder = Path('map_tiles') / f'{digest}-{size}'
    for y in range(0, row['height'], size):
        for x in range(0, row['width'], size):
            yield folder / f'{x}-{y}.png'


def animation_jobs(data, skip):
    retained, removed = {}, set()
    for key in list(data['images']):
        row = data['images'][key]
        omit = skip(key)
        for frame in row['frames'].values():
            for _, _, width, height, page, x, y in frame:
                if omit:
                    removed.add(page)
                else:
                    retained.setdefault(page, set()).add((x, y, width * 2, height * 2))
        if omit:
            del data['images'][key]
    return {Path('animations') / page: tuple(sorted(regions)) if page in removed else ()
            for page, regions in retained.items()}


def encode_webp(job):
    source, cached, lossless, regions = job
    if not cached.is_file():
        with Image.open(source) as opened:
            image = opened.convert('RGBA')
        if regions:
            # Atlas pages can contain both skipped effects and retained artwork.
            # Copy each retained tile together with its one-pixel sampling gutter.
            kept = Image.new('RGBA', image.size)
            for x, y, w, h in regions:
                left, top = max(0, x - 1), max(0, y - 1)
                bounds = (left, top, min(image.width, x + w + 1), min(image.height, y + h + 1))
                kept.paste(image.crop(bounds), (left, top))
            image = kept
        output = BytesIO()
        image.save(output, 'WEBP', lossless=lossless, quality=80 if lossless else 90,
                   alpha_quality=100, exact=True, method=4)
        write_bytes(cached, output.getvalue())
    with cached.open('rb') as stream:
        return cached, file_digest(stream, 'sha256').hexdigest()


def encode_files(source, requests, cache, *, label='高清素材 WebP', force_lossless=False):
    webp = features.version('webp')
    if not webp:
        raise ValueError('打包用的 Pillow 缺少 WebP 编码支持。')
    cache /= f'webp-{Image.__version__}-{webp}-a100-exact-m4-gutter1'
    fingerprints, keys, jobs = {}, {}, {}
    for path, regions in requests.items():
        original = source / path
        stat = original.stat()
        identity = stat.st_dev, stat.st_ino
        if identity not in fingerprints:
            with original.open('rb') as stream:
                fingerprints[identity] = file_digest(stream, 'sha256').hexdigest()
        digest = fingerprints[identity]
        if regions:
            digest = sha256((digest + repr(regions)).encode()).hexdigest()
        lossless = force_lossless or any(tag in path.stem for tag in ('_mask', '_indexed'))
        preset = 'lossless' if lossless else 'q90'
        cached = cache / preset / digest[:2] / f'{digest}.webp'
        keys[path] = cached
        jobs.setdefault(cached, (original, cached, lossless, regions))

    count = len(jobs)
    misses = sum(not file.is_file() for file in jobs)
    print(f'{label}：{count} 份唯一输入，{misses} 份需编码。', flush=True)
    outputs = {}
    with ProcessPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as pool:
        for done, (cached, digest) in enumerate(pool.map(encode_webp, jobs.values(), chunksize=4), 1):
            outputs[cached] = digest
            if misses and (done % 250 == 0 or done == count):
                print(f'{label}：{done}/{count}', flush=True)
    return {path: (key, outputs[key]) for path, key in keys.items()}


def publish_image(cached, target):
    if target.is_file():
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(cached, target)
    except OSError:
        shutil.copyfile(cached, target)


def build_hd_assets(source, target, cache):
    static = read_manifest(source / 'manifest.json')
    animations = read_manifest(source / 'animations/manifest.json')
    if not static['images'] or not animations['images'] or animations.get('scale') != 2:
        raise ValueError('高清素材清单不完整，请先按 README 安装静态和动画高清素材。')
    excluded = {row['path'] for row in inventory(['--plan'])['assets']
                if row['group'].startswith('effect-') and not row['group'].startswith('effect-status-')}

    def skip(key):
        return key in excluded or SKIP_FX_LAYER.search(key)

    page_jobs = animation_jobs(animations, skip)
    static['images'] = {key: row for key, row in static['images'].items() if not skip(key)}
    tiles = {tile for row in static['images'].values() if 'tiles' in row for tile in tile_paths(row)}
    paths = {local_image(key) for key, row in static['images'].items() if 'tiles' not in row}
    files = encode_files(source, {**page_jobs, **dict.fromkeys(sorted(paths | tiles), ())}, cache)

    def dedup(key):
        cached, digest = files[local_image(key)]
        name = f'dedup/{digest}.webp'
        publish_image(cached, target / name)
        return name

    for path in sorted(tiles):
        publish_image(files[path][0], target / path.with_suffix('.webp'))
    for key, row in static['images'].items():
        if 'tiles' in row:
            row['tiles']['ext'] = 'webp'
            row['file'] = None
        else:
            row['file'] = dedup(key)
    static.pop('fonts', None)

    names = {}
    for path in page_jobs:
        cached, digest = files[path]
        name = f'{digest}.webp'
        names[path.name] = name
        publish_image(cached, target / 'animations' / name)
    animations['pages'] = {name: animations['pages'][old] for old, name in names.items()}
    for row in animations['images'].values():
        for frame in row['frames'].values():
            for tile in frame:
                tile[4] = names[tile[4]]
    write_json(target / 'manifest.json', static, compact=True)
    write_json(target / 'animations/manifest.json', animations, compact=True)


def build_original_packs(source, target, catalogs, cache):
    """Encode original PNG texture packs to lossless WebP and rewrite catalog metadata."""
    loaded = {name: json.loads((source / name).read_bytes()) for name in catalogs}
    requests = {}
    for data in loaded.values():
        for page in data['pages']:
            if page:
                requests[Path(page['path'].removeprefix('/assets/'))] = ()
    files = encode_files(source, requests, cache, label='原版图集无损 WebP', force_lossless=True)
    published = {}
    for rel, (cached, digest) in files.items():
        new_rel = rel.with_name(f'{digest[:24]}.webp')
        publish_image(cached, target / new_rel)
        published[rel] = (f'/assets/{new_rel.as_posix()}', digest, cached.stat().st_size)
    for name, data in loaded.items():
        for page in data['pages']:
            if page:
                rel = Path(page['path'].removeprefix('/assets/'))
                page['path'], page['sha256'], page['bytes'] = published[rel]
        write_json(target / name, data, compact=True)
