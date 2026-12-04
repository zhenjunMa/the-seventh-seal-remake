"""Publish the checked-in Noto glyph atlases alongside their runtime manifest."""
import hashlib
import json
from pathlib import Path

from incremental import write_bytes

RUNTIME = Path(__file__).resolve().parents[1]


def copy_builtin_fonts(group):
    web = RUNTIME / 'web'
    fonts = json.loads((web / 'data' / f'{group}_fonts.json').read_bytes())
    for key, row in fonts['fonts'].items():
        relative = f'fonts/{group}/{key}.png'
        source = RUNTIME / 'builtin' / relative
        raw = source.read_bytes()
        if row['image'].lstrip('/') != f'assets/{relative}' or hashlib.sha256(raw).hexdigest() != row['sha256']:
            raise ValueError(f'内置字库与清单不符：{source}')
        write_bytes(web / 'assets' / relative, raw)
    return fonts
