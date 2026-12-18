"""Build and verify the ordinary and HD atlases for the game interface."""

import argparse
from hashlib import sha256
from html.parser import HTMLParser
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
# 纯 DOM 外围面板（如任务指引）使用 CSS 系统字体栈，不经过 Noto 位图字库渲染。
NON_NOTO_MODULES = {
    WEB / 'quest_guide_view.mjs',
    WEB / 'core/ui/quest_guide.mjs',
}
HTML_NOTO_IDS = {'startupReleaseNotice'}
REGEX_PREV_KEYWORDS = {
    'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'instanceof', 'new', 'yield', 'await', 'else',
}


class _HtmlNotoTextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.depth = 0
        self.chunks = []

    def handle_starttag(self, tag, attrs):
        if self.depth > 0:
            self.depth += 1
            return
        attr_map = dict(attrs)
        if 'data-help-ink' in attr_map or attr_map.get('id') in HTML_NOTO_IDS:
            self.depth = 1

    def handle_endtag(self, tag):
        if self.depth > 0:
            self.depth -= 1

    def handle_data(self, data):
        if self.depth > 0:
            self.chunks.append(data)


def extract_html_noto_text(source):
    parser = _HtmlNotoTextExtractor()
    parser.feed(source)
    return ''.join(parser.chunks)


def strip_js_comments(source):
    """Strip // and /* */ comments from JS source while preserving strings, templates, and regexes."""
    out = []
    i = 0
    n = len(source)
    # Stack tracks nested template literal `${...}` brace depths.
    template_brace_depths = []
    last_sig = ''
    last_word = ''

    def can_start_regex():
        if not last_sig:
            return True
        if last_sig in '([{:;,=!&|?+-*%^~<>':
            return True
        return last_word in REGEX_PREV_KEYWORDS

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ''

        # Inside a template literal resuming after `}`
        if ch == '}' and template_brace_depths:
            template_brace_depths[-1] -= 1
            if template_brace_depths[-1] == 0:
                template_brace_depths.pop()
                out.append('}')
                i += 1
                while i < n:
                    tc = source[i]
                    if tc == '\\' and i + 1 < n:
                        out.append(source[i:i + 2])
                        i += 2
                    elif tc == '`':
                        out.append(tc)
                        i += 1
                        last_sig = '`'
                        last_word = ''
                        break
                    elif tc == '$' and i + 1 < n and source[i + 1] == '{':
                        out.append('${')
                        template_brace_depths.append(1)
                        i += 2
                        last_sig = '{'
                        last_word = ''
                        break
                    else:
                        out.append(tc)
                        i += 1
                continue

        if ch == '{' and template_brace_depths:
            template_brace_depths[-1] += 1

        # Line comment
        if ch == '/' and nxt == '/':
            i += 2
            while i < n and source[i] != '\n':
                i += 1
            continue

        # Block comment
        if ch == '/' and nxt == '*':
            i += 2
            while i < n - 1 and not (source[i] == '*' and source[i + 1] == '/'):
                i += 1
            i = min(i + 2, n)
            out.append(' ')
            continue

        # Single / double quoted string
        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            i += 1
            while i < n:
                sc = source[i]
                if sc == '\\' and i + 1 < n:
                    out.append(source[i:i + 2])
                    i += 2
                elif sc == quote:
                    out.append(sc)
                    i += 1
                    break
                else:
                    out.append(sc)
                    i += 1
            last_sig = quote
            last_word = ''
            continue

        # Template literal
        if ch == '`':
            out.append(ch)
            i += 1
            while i < n:
                tc = source[i]
                if tc == '\\' and i + 1 < n:
                    out.append(source[i:i + 2])
                    i += 2
                elif tc == '`':
                    out.append(tc)
                    i += 1
                    last_sig = '`'
                    last_word = ''
                    break
                elif tc == '$' and i + 1 < n and source[i + 1] == '{':
                    out.append('${')
                    template_brace_depths.append(1)
                    i += 2
                    last_sig = '{'
                    last_word = ''
                    break
                else:
                    out.append(tc)
                    i += 1
            continue

        # Regex literal
        if ch == '/' and can_start_regex():
            out.append(ch)
            i += 1
            in_class = False
            while i < n:
                rc = source[i]
                if rc == '\\' and i + 1 < n:
                    out.append(source[i:i + 2])
                    i += 2
                elif rc == '[':
                    in_class = True
                    out.append(rc)
                    i += 1
                elif rc == ']':
                    in_class = False
                    out.append(rc)
                    i += 1
                elif rc == '/' and not in_class:
                    out.append(rc)
                    i += 1
                    break
                elif rc == '\n':
                    out.append(rc)
                    i += 1
                    break
                else:
                    out.append(rc)
                    i += 1
            last_sig = '/'
            last_word = ''
            continue

        out.append(ch)
        if ch.isalnum() or ch in ('_', '$'):
            if last_sig == 'word':
                last_word += ch
            else:
                last_sig = 'word'
                last_word = ch
        elif not ch.isspace():
            last_sig = ch
            last_word = ''
        i += 1

    return ''.join(out)


def required_glyphs():
    characters = set(string.printable[:95]) | {'　', '—', '…', '┼'}
    index_html = WEB / 'index.html'
    if index_html.is_file():
        characters.update(INK.findall(extract_html_noto_text(index_html.read_text(encoding='utf-8'))))

    js_paths = [
        *WEB.glob('*.mjs'),
        *(WEB / 'controllers').glob('*.mjs'),
        *(WEB / 'core').rglob('*.mjs'),
    ]
    for path in js_paths:
        if path.is_file() and path not in NON_NOTO_MODULES:
            characters.update(INK.findall(strip_js_comments(path.read_text(encoding='utf-8'))))

    json_paths = [*(WEB / 'content').rglob('*.json')]
    json_paths += list((WEB / 'data/story').rglob('*.json'))
    json_paths += list((WEB / 'data/maps').glob('*.json'))
    json_paths += [WEB / 'data' / f'{name}.json' for name in (
        'items', 'party_skills', 'runtime_content', 'world_map', 'forest_rewards', 'forest_combat',
        'operation_menu', 'operation_techniques', 'battle_ui', 'opening_program', 'dialogue_ui',
    )]
    for path in json_paths:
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
