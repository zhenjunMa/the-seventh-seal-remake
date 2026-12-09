"""Build and verify the ordinary and HD atlases for the game interface."""

import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import string

from PIL import Image, ImageFont

from incremental import write_bytes, write_json

RUNTIME = Path(__file__).resolve().parents[1]
WEB = RUNTIME / 'web'
BUILTIN = RUNTIME / 'builtin/fonts'
MANIFEST = BUILTIN / 'noto.json'
FONT_SHA256 = '2a2eae2628df83556c54018c41e20fa532c1b862c5256ae8b3f23feb918d12ca'
SIZE = 20
ATLAS_WIDTH = 2048
INK = re.compile(r'[\u00a1-\u04ff\u2000-\u32ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]')


def required_glyphs():
    characters = set(string.printable[:95]) | {'　', '—', '…', '┼'}
    paths = [WEB / 'index.html', *WEB.glob('*.mjs'), *(WEB / 'controllers').glob('*.mjs'),
             *(WEB / 'core').rglob('*.mjs'), *(WEB / 'content').rglob('*.json')]
    paths += list((WEB / 'data/story').rglob('*.json'))
    paths += list((WEB / 'data/maps').glob('*.json'))
    paths += [WEB / 'data' / f'{name}.json' for name in (
        'items', 'party_skills', 'runtime_content', 'world_map', 'forest_rewards', 'forest_combat',
        'operation_menu', 'operation_techniques', 'battle_ui', 'opening_program', 'dialogue_ui',
    )]
    for path in paths:
        if path.is_file():
            characters.update(INK.findall(path.read_text(encoding='utf-8')))
    skills = WEB / 'data/party_skills.json'
    if skills.is_file():
        roles = json.loads(skills.read_text(encoding='utf-8'))['roles']
        for role in roles.values():
            for index in set(role['learned_indices']) | set(role.get('exposed_indices', [])):
                row = role['skills'][index]
                data = bytes.fromhex(row['fixed_raw_hex'])[0x3b:0x3b+200].split(b'\0', 1)[0]
                characters.update(char for char in data.decode('gbk') if char.isprintable())
    return characters


def rasterize(font_path, characters, scale):
    font = ImageFont.truetype(str(font_path), SIZE * scale, layout_engine=ImageFont.Layout.BASIC)
    mask, _ = font.getmask2('\U0010ffff', mode='L', anchor='ls')
    missing = (mask.size, bytes(mask))
    glyphs = {}
    tiles = []
    for char in sorted(characters):
        mask, (left, top) = font.getmask2(char, mode='L', anchor='ls')
        pixels = bytes(mask)
        if (mask.size, pixels) == missing:
            raise ValueError(f'Noto Serif CJK SC 不包含字形：{char!r}')
        advance = round(font.getlength(char) / scale, 3)
        glyphs[char] = [0, 0, 0, 0, 0, 0, advance]
        if not mask.size[0] or not mask.size[1]:
            continue
        image = Image.frombytes('L', mask.size, pixels)
        bounds = image.getbbox()
        if bounds:
            tiles.append((char, image.crop(bounds), left + bounds[0], top + bounds[1]))
    width = ATLAS_WIDTH * scale
    x = y = 1
    row_height = 0
    placements = []
    for char, image, left, top in sorted(tiles, key=lambda tile: -tile[1].height):
        if x + image.width >= width:
            x = 1
            y += row_height + 2
            row_height = 0
        glyphs[char][:6] = [x, y, image.width, image.height, left, top]
        placements.append((image, (x, y)))
        row_height = max(row_height, image.height)
        x += image.width + 2
    height = y + row_height + 1
    if height > width:
        raise ValueError(f'字形超出图集尺寸：{width} × {height}')
    alpha = Image.new('L', (width, height))
    for image, position in placements:
        alpha.paste(image, position)
    atlas = Image.new('RGBA', alpha.size, (255, 255, 255, 0))
    atlas.putalpha(alpha)
    output = BytesIO()
    if scale == 1:
        atlas.save(output, format='PNG', optimize=True)
    else:
        atlas.save(output, format='WEBP', lossless=True, method=6)
    data = output.getvalue()
    filename = 'noto.png' if scale == 1 else 'noto-2x.webp'
    return filename, data, {
        'image': '/assets/fonts/' + filename, 'scale': scale, 'width': width, 'height': height,
        'sha256': sha256(data).hexdigest(), 'glyphs': glyphs,
    }


def publish_font(characters=None):
    definition = json.loads(MANIFEST.read_text(encoding='utf-8'))
    characters = required_glyphs() if characters is None else characters
    if [variant['scale'] for variant in definition['atlases']] != [1, 2]:
        raise ValueError('Noto 图集必须同时包含普通和高清版本')
    for variant in definition['atlases']:
        path = BUILTIN / Path(variant['image']).name
        data = path.read_bytes()
        if sha256(data).hexdigest() != variant['sha256']:
            raise ValueError(f'Noto 图集指纹错误：{path.name}')
        missing = characters - variant['glyphs'].keys()
        if missing:
            raise ValueError(f"{path.name} 缺少字形：{''.join(sorted(missing))}")
        write_bytes(WEB / variant['image'].lstrip('/'), data)
    write_bytes(WEB / 'data/game_font.json', MANIFEST.read_bytes())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--font', type=Path, help='重建图集用的 NotoSerifCJKsc-Regular.otf')
    args = parser.parse_args()
    characters = required_glyphs()
    if args.font:
        if sha256(args.font.read_bytes()).hexdigest() != FONT_SHA256:
            parser.error('Noto Serif CJK SC 字体轮廓的 SHA-256 不符')
        variants = [rasterize(args.font, characters, scale) for scale in (1, 2)]
        for name, data, _ in variants:
            write_bytes(BUILTIN / name, data)
        write_json(MANIFEST, dict(face='Noto Serif CJK SC', size=SIZE, sourceSha256=FONT_SHA256,
                                  atlases=[row for _, _, row in variants]), compact=True)
    publish_font(characters)
    print(f'普通和高清 Noto 图集已发布，覆盖 {len(characters)} 个字符')


if __name__ == '__main__':
    main()
