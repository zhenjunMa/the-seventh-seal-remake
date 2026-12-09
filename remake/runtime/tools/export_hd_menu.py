"""从原版图集生成缺少的 2× 静态高清素材。"""
import argparse
from contextlib import nullcontext
from functools import lru_cache
from hashlib import sha256
import io
import json
import re
from pathlib import Path

from PIL import Image

from export_hd_animations import CACHE, MODEL, SCALE, WEB, canonical, read, upscaler
from incremental import build_lock, save_png, write_bytes, write_json

OUT = WEB / 'assets/hd'
MENU = '/assets/menu/'
BATTLE_RESULT = '/assets/battle_result/'
MAP_TILE_PIXELS = 1024
MAP_BACKGROUND = re.compile(r'/assets/maps/[a-z\d_-]+/background\.png', re.IGNORECASE)


def read_pack(path):
    if not path.exists():
        return {'version': 1, 'images': {}}
    pack = json.loads(path.read_text(encoding='utf-8'))
    if pack.get('version') != 1 or not isinstance(pack.get('images'), dict):
        raise ValueError(f'高清素材清单无效：{path}')
    pack.pop('fonts', None)
    return pack


def static_images():
    dialogue = read('data/dialogue_ui.json')['resources']
    for resource in dialogue.values():
        yield from (frame['image'] for frame in resource['frames'])
    for area in read('data/world_map_ui.json')['areas']:
        yield area['background']
        yield from (row[state] for row in area['destinations'] for state in ('normal', 'active', 'selected'))
    prologue = read('data/prologue_presentation.json')
    yield from (frame['image'] for frame in prologue['resources']['wait']['frames'])
    loading = prologue['loading']
    yield from (frame['image'] for frame in loading['backgrounds'])
    yield loading['frame']
    yield loading['fill']
    for name, asset in read('data/startup_menu.json')['assets'].items():
        if not name.startswith('menuspecial') or name in ('menuspecial00', 'menuspecial01', 'menuspecial30'):
            yield from (frame['path'] for frame in asset['frames'])

    map_effects = read('data/map_effects.json')['maps']
    chapter_objects = read('data/chapter_map_resources.json')['object_animations']
    placed, animated = set(), set()
    for path in sorted((WEB / 'data/maps').glob('*.json')):
        scene = read(path.relative_to(WEB).as_posix())
        background = scene['background']
        yield background['image'] if isinstance(background, dict) else background
        map_id = scene['id']
        moving = {obj['index'] for obj in map_effects.get(map_id, {}).get('objects', [])}
        moving.update(obj['object_index_zero_based'] for obj in chapter_objects.get(map_id, []))
        for obj in scene.get('objects', []):
            target = animated if obj['index'] in moving or obj.get('frame') != 0 else placed
            target.add(canonical(obj['image']))
    yield from sorted(placed - animated)

    stages = ['data/forest_stage.json', 'data/skill_test_stage.json', *(path.relative_to(WEB).as_posix()
               for path in sorted((WEB / 'data/stages').glob('stage*.json')))]
    for path in stages:
        for layer in read(path)['layers']:
            if not layer.get('animation') and layer['id'] != 'FSBLACK' and len(layer['frames']) == 1:
                frame = layer['frames'][0]
                yield frame['path']
                if frame.get('intrinsic'):
                    yield frame['intrinsic']['path']
    yield from battle_hud_images()
    yield from native_service_images()


def battle_hud_images():
    hud = read('data/battle_ui.json')
    for menu in hud['menus']:
        if menu['id'] == 'fight_char':
            continue
        yield menu['images'][0]['image']
        for widget in menu['widgets']:
            name = widget['name'].lower()
            if menu['id'] == 'fight_stat' and name in ('hp_bar', 'mp_bar'):
                yield widget['normal_images'][0]
            if menu['id'] in ('fight001', 'fight002') and re.fullmatch(r'list[1-6]', name):
                yield widget['active_images'][0]
            if menu['id'] == 'fight001' and name in ('001', '002', '003'):
                yield (widget['selected_images'] or widget['active_images'])[-1]

    animated = ('fight_mark', 'fight_cursor1', 'fight_cursor2', 'hit', 'magic_ball1', 'name_ball',
                'other_ball', 'magic_ball1_num', 'board_bright', 'fight_var_text', 'fight_var_textb', 'fight_miss_text')
    single = ('time_bar', 'time_glass', 'fight_board_mask', 'fight_board_disable')
    for name in (*animated, *single, 'fight_role_name', *(f'h{i}' for i in range(10))):
        frames = hud['assets'][name]['frames']
        if name in single:
            frames = frames[:1]
        elif name == 'fight_role_name':
            frames = frames[:2]
        for frame in frames:
            yield frame.get('inverse_mask_image', frame['image']) if name == 'time_glass' else frame['image']
            if frame.get('indexed_image'):
                yield frame['indexed_image']


def native_service_images():
    services = read('data/native_services.json')
    controls = {'boss_main': r'0[1-4]', 'boss_buy_01': r'0[1-4]|list\d+|up|dn',
                'boss_buy_02': r'0[1-6]|list\d+|up|dn', 'boss_buy_03a': r'OK|CANCEL'}
    for menu in services['menus']:
        name = menu['id']
        if name == 'boss_buy_03':
            continue
        yield menu['images'][0]['image']
        pattern = r'0[1-3]' if name.startswith('boss_text_') else controls.get(name)
        for widget in menu['widgets']:
            if pattern and re.fullmatch(pattern, widget['name'], re.I):
                for state in ('normal_images', 'active_images', 'selected_images'):
                    if widget[state] and (state != 'selected_images' or widget['name'].lower().startswith('list')):
                        yield widget[state][-1]
    for service in services['special'].values():
        for rows in service.values():
            for row in rows if isinstance(rows, list) else [rows]:
                if isinstance(row, dict) and row.get('image'):
                    yield row['image']


def result_images():
    for asset in read('data/battle_result.json')['assets'].values():
        for frame in asset['frames']:
            yield frame.get('render_image', frame['image'])
            if frame.get('indexed_image'):
                yield frame['indexed_image']


def valid_image(path, original, entry):
    if not entry or any(entry.get(key) != original[key] for key in ('width', 'height')):
        return False
    if entry.get('sourceSha256', original['sha256']) != original['sha256']:
        return False
    scale = entry.get('scale')
    if scale not in (2, 3, 4):
        return False
    width, height = original['width'], original['height']
    rect = entry.get('rect')
    if rect is not None:
        if not isinstance(rect, list) or len(rect) != 4 or any(type(value) is not int for value in rect):
            return False
        x, y, w, h = rect
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > width or y + h > height:
            return False
        width, height = w, h
    return valid_png(path, (width * scale, height * scale))


def valid_png(path, size):
    try:
        with Image.open(path) as image:
            if image.format != 'PNG' or image.size != size:
                return False
            image.verify()
    except (OSError, SyntaxError):
        return False
    return True


def repack_maps(out, pack, originals):
    changed = 0
    verified = set()
    for name, entry in pack['images'].items():
        if not MAP_BACKGROUND.fullmatch(name) or entry.get('rect') is not None:
            continue
        original = originals.get(name)
        source = out / name.removeprefix('/assets/')
        if (not original or entry.get('scale') not in (2, 3, 4)
                or max(original['width'], original['height']) * entry['scale'] <= 2048
                or not valid_image(source, original, entry)):
            continue
        width, height, scale = (entry[key] for key in ('width', 'height', 'scale'))
        digest = sha256(source.read_bytes()).hexdigest()
        size = MAP_TILE_PIXELS // scale
        coordinates = [(x, y, min(size, width-x), min(size, height-y))
                       for y in range(0, height, size) for x in range(0, width, size)]
        tiles = dict(sourceSha256=digest, size=size)
        folder = out / 'map_tiles' / f'{digest}-{size}'
        missing = [(x, y, w, h) for x, y, w, h in coordinates
                   if folder not in verified and not valid_png(folder / f'{x}-{y}.png', (w*scale, h*scale))]
        if missing:
            with Image.open(source) as image:
                image = image.convert('RGBA')
                for x, y, w, h in missing:
                    page = image.crop((x*scale, y*scale, (x+w)*scale, (y+h)*scale))
                    target = folder / f'{x}-{y}.png'
                    save_png(page, target)
                    if not valid_png(target, page.size):
                        raise ValueError(f'高清地图分页无效：{target}')
        verified.add(folder)
        if missing or entry.get('tiles') != tiles:
            entry['tiles'] = tiles
            changed += 1
    return changed


def image_signature(row):
    return row['sha256'], row['width'], row['height']


def copy_variant(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        target.hardlink_to(source)
    except OSError:
        write_bytes(target, source.read_bytes())


def reusable_images(out, originals, entries, missing):
    wanted = {image_signature(row) for row in missing.values()}
    sources = {}
    for name, entry in entries.items():
        if name in originals and name not in missing:
            signature = image_signature(originals[name])
            path = out / name.removeprefix('/assets/')
            if signature in wanted and signature not in sources and valid_image(path, originals[name], entry):
                sources[signature] = path, entry
    return {name: sources[image_signature(row)] for name, row in missing.items() if image_signature(row) in sources}


def export(catalog, missing, out, enhance):
    @lru_cache(maxsize=8)
    def source_page(index):
        page = catalog['pages'][index]
        path = WEB / page['path'].lstrip('/')
        raw = path.read_bytes()
        if sha256(raw).hexdigest() != page['sha256']:
            raise ValueError(f'原版纹理页指纹不符：{path}')
        with Image.open(io.BytesIO(raw)) as image:
            return image.convert('RGBA')

    def original_image(original):
        source = Image.new('RGBA', (original['width'], original['height']))
        for x, y, w, h, index, px, py in original['regions']:
            source.paste(source_page(index).crop((px, py, px+w, py+h)), (x, y))
        return source

    generated = {}
    for number, (path, original) in enumerate(missing.items(), 1):
        width, height = original['width'], original['height']
        entry = dict(width=width, height=height, scale=SCALE, sourceSha256=original['sha256'])
        target = out / path.removeprefix('/assets/')
        signature = image_signature(original)
        static = not path.startswith((MENU, BATTLE_RESULT))
        if static and (previous := generated.get(signature)):
            copy_variant(previous, target)
        else:
            source = original_image(original)
            box = source.getchannel('A').getbbox()
            if path.startswith((MENU + 'standing_actors/', BATTLE_RESULT)) and box and box != (0, 0, width, height):
                left, top, right, bottom = box
                entry['rect'] = [left, top, right-left, bottom-top]
                source = source.crop(box)
            result = enhance(source) if box else Image.new('RGBA', (width*SCALE, height*SCALE))
            if path.startswith(BATTLE_RESULT):
                result.putalpha(source.getchannel('A').resize(result.size, Image.Resampling.BICUBIC))
            save_png(result, target)
            if static:
                generated[signature] = target
        if not valid_image(target, original, entry):
            raise ValueError(f'生成的高清图无效：{target}')
        if number % 25 == 0 or number == len(missing):
            print(f'已生成 {number}/{len(missing)} 张高清图', flush=True)
        yield path, entry


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--weights', type=Path, help=f'{MODEL}.pth 的本地路径')
    parser.add_argument('--out', type=Path, default=OUT)
    parser.add_argument('--cache', type=Path, default=CACHE)
    parser.add_argument('--plan', action='store_true', help='只核对缺少的图片数量')
    parser.add_argument('--reuse-only', action='store_true', help='只发布同源高清图，无需运行模型')
    parser.add_argument('--repack-maps', action='store_true', help='从已安装的高清大地图生成纹理页，无需模型')
    args = parser.parse_args()
    if args.repack_maps and (args.plan or args.reuse_only):
        parser.error('--repack-maps 请单独使用')

    with nullcontext() if args.plan else build_lock(args.out / '.build'):
        manifest = args.out / 'manifest.json'
        pack = read_pack(manifest)
        catalog = read('assets/image_catalog.json')
        originals = catalog['images']
        if args.repack_maps:
            changed = repack_maps(args.out, pack, originals)
            if changed:
                write_json(manifest, pack)
            print(f'已分页 {changed} 张高清大地图', flush=True)
            return
        paths = {path for path in originals if path.startswith(MENU) and path.endswith('.png')}
        paths.update(map(canonical, static_images()))
        paths.update(map(canonical, result_images()))
        missing = {path: originals[path] for path in sorted(paths) if originals[path]['regions']
                   and not valid_image(args.out / path.removeprefix('/assets/'), originals[path], pack['images'].get(path))}
        reusable = reusable_images(args.out, originals, pack['images'], missing)
        print(f'需补齐 {len(missing)} 张高清图，其中 {len(reusable)} 张可复用', flush=True)

        if args.plan:
            return

        for name, (source, entry) in reusable.items():
            copy_variant(source, args.out / name.removeprefix('/assets/'))
            pack['images'][name] = dict(entry, sourceSha256=missing.pop(name)['sha256'])
        if reusable:
            write_json(manifest, pack)
            print(f'已发布 {len(reusable)} 张同源高清图', flush=True)
        if args.reuse_only:
            return
        if missing and not (args.weights and args.weights.is_file()):
            parser.error('生成图片需要 --weights 指向本地模型文件')
        if missing:
            enhance = upscaler(args.weights, args.cache)
            for number, (path, entry) in enumerate(export(catalog, missing, args.out, enhance), 1):
                pack['images'][path] = entry
                if number % 50 == 0:
                    write_json(manifest, pack)
            write_json(manifest, pack)
            print(f'已发布 {len(missing)} 张高清图', flush=True)
        changed = repack_maps(args.out, pack, originals)
        if changed:
            write_json(manifest, pack)
            print(f'已分页 {changed} 张高清大地图', flush=True)


if __name__ == '__main__':
    main()
