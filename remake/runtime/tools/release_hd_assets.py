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


RELEASED_HD_FILE = re.compile(r'^dedup/[a-f0-9]{64}\.webp$')
RELEASED_ANIMATION_PAGE = re.compile(r'^[a-f0-9]{64}\.webp$')


def tile_paths(row, ext='png'):
    tiles = row['tiles']
    digest, size = tiles['sourceSha256'], tiles['size']
    if not re.fullmatch(r'[a-f0-9]{64}', digest) or size != 1024 // row['scale']:
        raise ValueError(f'高清地图切片索引无效：{tiles}')
    folder = Path('map_tiles') / f'{digest}-{size}'
    for y in range(0, row['height'], size):
        for x in range(0, row['width'], size):
            yield folder / f'{x}-{y}.{ext}'


def is_released_hd(static, animations):
    static_flags = []
    for row in static['images'].values():
        if 'tiles' in row:
            static_flags.append(row['tiles'].get('ext') == 'webp')
        else:
            file_ref = row.get('file')
            static_flags.append(isinstance(file_ref, str) and bool(RELEASED_HD_FILE.fullmatch(file_ref)))
    anim_pages = list(animations.get('pages', ()))
    anim_flags = [bool(RELEASED_ANIMATION_PAGE.fullmatch(name)) for name in anim_pages]
    all_flags = static_flags + anim_flags
    if all(all_flags):
        return True
    if any(all_flags):
        raise ValueError('高清素材清单混用了原生 PNG 和发布态 WebP，无法安全打包，请保持同一套素材来源。')
    return False


def copy_released_hd_assets(source, target, static, animations):
    files = set()
    for key, row in static['images'].items():
        if 'tiles' in row:
            for tile in tile_paths(row, ext='webp'):
                files.add(tile)
        else:
            file_ref = row.get('file')
            if not isinstance(file_ref, str) or not RELEASED_HD_FILE.fullmatch(file_ref):
                raise ValueError(f'发布态高清素材路径无效：{key} -> {file_ref}')
            files.add(Path(file_ref))

    pages = animations.get('pages', {})
    for page_name in pages:
        if not RELEASED_ANIMATION_PAGE.fullmatch(page_name):
            raise ValueError(f'发布态高清动画页无效：{page_name}')
        files.add(Path('animations') / page_name)
    for key, row in animations['images'].items():
        for frame in row['frames'].values():
            for tile in frame:
                if tile[4] not in pages:
                    raise ValueError(f'发布态高清动画引用了未登记纹理页：{key} -> {tile[4]}')

    missing = [rel for rel in sorted(files) if not (source / rel).is_file()]
    if missing:
        raise ValueError(f'发布态高清素材缺失 {len(missing)} 份文件，例如：{missing[0].as_posix()}')

    print(f'高清素材 WebP：检测到已编码发布素材，直接复用 {len(files)} 份文件。', flush=True)
    for rel in sorted(files):
        publish_image(source / rel, target / rel)
    static.pop('fonts', None)
    write_json(target / 'manifest.json', static, compact=True)
    write_json(target / 'animations/manifest.json', animations, compact=True)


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
    if is_released_hd(static, animations):
        copy_released_hd_assets(source, target, static, animations)
        return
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
    """Encode original PNG texture packs to lossless WebP, or reuse existing WebP packs."""
    loaded = {name: json.loads((source / name).read_bytes()) for name in catalogs}
    requests = {}
    for data in loaded.values():
        for page in data['pages']:
            if page:
                requests[Path(page['path'].removeprefix('/assets/'))] = ()
    if requests and all(rel.suffix.lower() == '.webp' for rel in requests):
        missing = [rel for rel in sorted(requests) if not (source / rel).is_file()]
        if missing:
            raise ValueError(f'发布态原版图集缺失 {len(missing)} 份文件，例如：{missing[0].as_posix()}')
        print(f'原版图集无损 WebP：检测到已编码发布图集，直接复用 {len(requests)} 份文件。', flush=True)
        for rel in sorted(requests):
            publish_image(source / rel, target / rel)
        for name, data in loaded.items():
            write_json(target / name, data, compact=True)
        return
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
