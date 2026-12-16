"""从原版安装目录和仓库固定定义生成游戏素材。

先从原版与结构配方还原运行数据，再生成媒体与素材清单。
自定义调参、接入声明及历史证据保持原值。
内置 Noto 位图字库直接复制。
"""
from collections import defaultdict
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
import argparse
import hashlib
import io
import importlib.util
import inspect
import json
import os
import shutil
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

from media_definitions import MediaDefinitions, OriginalFiles, checksum, url
from media_fingerprints import SourceFingerprints, source_key, write_reference
from image_atlas import build_image_catalog, independent, publish_runtime_indexes

RUNTIME = Path(__file__).resolve().parents[1]


def digest(value):
    return hashlib.sha256(value).hexdigest()


class MediaBuilder:
    def __init__(self, runtime, original_dir, *, force=False, images_only=False, ignore_fingerprint=False,
                 generated=None, media_documents=None, media_formats=None, fingerprints=None):
        self.runtime = Path(runtime)
        self.web = self.runtime / 'web'
        self.fingerprints = fingerprints or SourceFingerprints(OriginalFiles(original_dir), self.runtime / 'tools/media_inputs.json')
        self.original = self.fingerprints.original
        self.media_formats = media_formats or {}
        self.plan = MediaDefinitions(self.runtime, generated=generated, media_documents=media_documents,
                                     fingerprints=self.fingerprints, ignore_fingerprint=ignore_fingerprint)
        self.force = force
        self.images_only = images_only
        self.ignore_fingerprint = ignore_fingerprint
        self.cache = self.runtime / '.cache/media'
        self.state_path = self.cache / 'state.json'
        self.source_hashes = {}
        self.source_paths = {}
        self.missing = {}
        self.variants = {}
        self.outputs = {}
        self.logical = {}
        self.aliases = {}
        self.active = set()
        self.variant_assets = {}
        self.stats = dict(exported=0, reused=0, deduplicated=0, atlas_pages=0, image_pages=0)
        self.ffmpeg = shutil.which('ffmpeg')
        self.ffprobe = shutil.which('ffprobe')

    def local(self, name):
        path = (self.web / name.lstrip('/')).resolve()
        if not path.is_relative_to((self.web / 'assets').resolve()):
            raise ValueError('素材输出超出 assets：' + name)
        if path == (self.web / 'assets').resolve():
            raise ValueError('素材输出必须是文件：' + name)
        return path

    def selected(self):
        return sorted(name for name in self.plan.required if not self.images_only or name.endswith('.png'))

    def preflight(self):
        problems = []
        for name, module in [('Pillow', 'PIL'), *([] if self.images_only else [('NumPy', 'numpy')])]:
            if importlib.util.find_spec(module) is None:
                problems.append('缺少 Python 依赖：'+name+'；请安装 runtime/requirements.txt')
        unknown = self.plan.missing_recipes()
        if unknown:
            problems.extend('缺少素材提取配方：' + name for name in unknown)
        names = {'GAME.exe'}
        for name in self.selected():
            row = self.plan.recipes.get(name, {})
            if row.get('source'):
                names.add(row['source'])
            names.update(row.get('backgrounds', []))
        problems.extend(self.fingerprints.check(
            ignore=self.ignore_fingerprint,
            allow_missing_media='data/audio.json' in self.media_formats,
            allow_loading_subset='data/prologue_presentation.json' in self.media_formats,
        ))
        expected = {key.casefold(): value for key, value in self.plan.inputs.items()}
        for name in sorted(names):
            try:
                path = self.original.path(name)
            except FileNotFoundError:
                # A supported alternative location must match the retained
                # content digest. Similar names are never substituted.
                wanted = self.fingerprints.expected.get(name.casefold()) or expected.get(name.casefold())
                candidates = [p for p in self.original.files.values() if p.name.casefold() == Path(name).name.casefold()]
                matches = [p for p in candidates if wanted and checksum(p) == wanted]
                if len(matches) == 1:
                    path = matches[0]
                else:
                    self.missing[name] = '原版目录未提供该文件'
                    continue
            actual = self.fingerprints.file_hash(path)
            wanted = expected.get(name.casefold())
            if wanted and actual != wanted:
                self.variants[name] = dict(definition_sha256=wanted, actual_sha256=actual)
            self.source_paths[name] = path
            self.source_hashes[name] = actual
        for name, row in self.plan.recipes.items():
            if name not in self.selected_set:
                continue
            if row['kind'] == 'builtin':
                path = self.runtime / 'builtin' / row['file']
                if not path.is_file() or checksum(path) != self.plan.expected.get(name):
                    problems.append('内置字库缺失或指纹不符：' + str(path))
        problems.extend('原版缺少文件：' + name for name in self.missing)
        if not self.images_only:
            for name, tool in [('ffmpeg', self.ffmpeg), ('ffprobe', self.ffprobe), ('node', shutil.which('node'))]:
                if not tool:
                    problems.append('缺少外部工具：' + name)
        return problems

    @property
    def selected_set(self):
        if not hasattr(self, '_selected_set'):
            self._selected_set = set(self.selected())
        return self._selected_set

    def source(self, name):
        return self.source_paths[name]

    @lru_cache(maxsize=3)
    def dgp(self, source):
        from source.dgp import DGP
        return DGP(self.source(source))

    @lru_cache(maxsize=48)
    def frame(self, source, index, channel):
        from PIL import Image, ImageChops, ImageOps
        graphics = self.dgp(source)
        if index >= graphics.frame_count:
            return Image.new('RGBA', (graphics.width, graphics.height))
        if channel == 'main':
            return graphics.decode(index)
        if channel == 'shadow':
            return (graphics.decode_shadow(index) if graphics.shadow_blobs
                    else Image.new('RGBA', (graphics.width, graphics.height)))
        if channel == 'intrinsic':
            from export_combat_presentation import indexed_contribution
            return (indexed_contribution(graphics, index)[0] if graphics.indexed_auxiliary
                    else Image.new('RGBA', (graphics.width, graphics.height)))
        block = next(row for row in graphics.optional_blocks if row['kind'] == 'per_frame_mask')
        offset = block['offset'] + graphics.width * graphics.height * index
        mask = Image.frombytes('L', (graphics.width, graphics.height), graphics.data[offset:offset+graphics.width*graphics.height])
        if channel == 'mask':
            return mask
        if channel == 'inverse-mask':
            image = graphics.decode(index)
            image.putalpha(ImageChops.multiply(image.getchannel('A'), ImageOps.invert(mask)))
            return image
        raise ValueError('未知 DGP 图层：' + channel)

    def sheet(self, row):
        from PIL import Image
        graphics = self.dgp(row['source'])
        crop = row.get('crop')
        width, height = (crop['width'], crop['height']) if crop else (graphics.width, graphics.height)
        image = Image.new('RGBA', (width * row['count'], height * row['directions']))
        for direction in range(row['directions']):
            for frame in range(row['count']):
                physical = row['first'] + direction * row['count'] + frame
                cell = self.frame(row['source'], physical, row['channel'])
                if crop:
                    cell = cell.crop((crop['x'], crop['y'], crop['x']+width, crop['y']+height))
                image.paste(cell, (frame * width, direction * height))
        return image

    def mnu_image(self, row):
        from PIL import Image, ImageChops, ImageOps
        from export_operation_menu import decode_rows
        raw = self.source(row['source']).read_bytes()
        offset = row['offset']
        width, height, size, mask_size, alpha_size = struct.unpack_from('<5I', raw, offset)
        start = offset + 20
        mask = raw[start+size*2:start+size*2+mask_size]
        alpha = raw[start+size*2+mask_size:start+size*2+mask_size+alpha_size]
        if row['channel'] in ('mask', 'alpha'):
            return Image.frombytes('L', (width, height), mask if row['channel'] == 'mask' else alpha)
        image = decode_rows(raw[start:start+size], width, height)[0]
        if row['channel'] == 'render' and alpha:
            image.putalpha(ImageChops.multiply(image.getchannel('A'), ImageOps.invert(Image.frombytes('L', image.size, alpha))))
        return image

    @lru_cache(maxsize=4)
    def menu_offsets(self, source):
        raw = self.source(source).read_bytes()
        count, width, height = (struct.unpack_from('<I', raw, offset)[0] for offset in (52, 78, 82))
        cursor = 1138 + 473 * count + width * height
        result = []
        while cursor < len(raw):
            frames = struct.unpack_from('<I', raw, cursor+20)[0]
            cursor += 61
            for _ in range(frames):
                result.append(cursor)
                _, _, size, mask, alpha = struct.unpack_from('<5I', raw, cursor)
                cursor += 20 + size * 2 + mask + alpha
        if cursor != len(raw):
            raise ValueError('MNU 图片边界错误：' + source)
        return result

    @lru_cache(maxsize=2)
    def pak(self, source):
        from PIL import Image
        from export_startup_menu import sprite
        raw = self.source(source).read_bytes()
        key = Path(source).stem.lower()
        from export_native_services import NAMED_PACK_COUNTS
        if key == 'menuback' or key in {name.casefold() for name in NAMED_PACK_COUNTS}:
            if len(raw) < 5 or raw[0] != 1:
                raise ValueError('命名 BMP 素材包头无效：' + source)
            count = struct.unpack_from('<I', raw, 1)[0]
            if count <= 0 or len(raw) < 5 + count * 72:
                raise ValueError('命名 BMP 素材包索引无效：' + source)
            result = []
            for index in range(count):
                offset, size = struct.unpack_from('<II', raw, 5+index*72)
                if offset < 5 + count * 72 or offset + size > len(raw) or raw[offset:offset+2] != b'BM':
                    raise ValueError(f'命名 BMP 素材包图片 {index} 越界：' + source)
                with Image.open(io.BytesIO(raw[offset:offset+size])) as opened:
                    result.append(opened.convert('RGBA'))
            return result
        single = key in ('menulbk', 'menulbx')
        if single:
            size = struct.unpack_from('<I', raw)[0]
            count, offsets, start = 1, [0], 4
        else:
            count, size = struct.unpack_from('<II', raw)
            offsets = list(struct.unpack_from('<' + str(count) + 'I', raw, 8))
            start = 8 + count * 4
        palette = start + size
        blend = palette + count * 512
        result = []
        for index, offset in enumerate(offsets):
            end = offsets[index+1] if index+1 < count else size
            result.append(sprite(raw[start+offset:start+end], raw[palette+index*512:palette+(index+1)*512],
                                 raw[blend+index*1024:blend+(index+1)*1024])[0])
        return result

    def image(self, name):
        from PIL import Image
        from incremental import write_bytes
        name = url(name)
        signature = self.resource_signature(name)
        expected = self.plan.expected.get(name)
        path = self.local(name)
        packed = self.plan.documents['data/battle_packs.json']['images'].get(name)
        shared = packed is not None and len({region[4] for region in packed['regions']}) > 1
        if shared:
            path = self.cache / 'battle_sources' / (expected + '.png')
        previous = self.state.get(name)
        wanted = expected or (previous.get('sha256') if previous and previous['signature'] == signature else None)
        if not self.force and not self.variant_assets[name] and wanted and path.is_file() and checksum(path) == wanted:
            with Image.open(path) as opened:
                image = opened.convert('RGBA')
            actual = wanted
            self.stats['reused'] += 1
        else:
            if name in self.active:
                raise ValueError('素材配方存在循环：' + name)
            self.active.add(name)
            try:
                image = self.decode(self.plan.recipes[name])
                stream = io.BytesIO()
                image.save(stream, format='PNG')
                actual = digest(stream.getvalue())
                if expected and actual != expected:
                    raise ValueError(f'素材与固定描述不一致：{name}，预期 {expected}，实际 {actual}')
                if shared:
                    write_bytes(path, stream.getvalue())
                image = image.convert('RGBA')
                self.stats['exported'] += 1
            finally:
                self.active.remove(name)
        self.logical[name] = actual
        self.state[name] = dict(signature=signature, sha256=actual)
        return image

    @lru_cache(maxsize=1)
    def atlas_image(self, name):
        return self.image(name)

    def stage(self, row):
        from PIL import Image, ImageChops
        composition = row['composition']
        layers = {layer['id']: layer for layer in row['layers']}
        preview = Image.new('RGBA', (640, 480), 'black')
        for part in ('sky', 'ground'):
            placement = composition[part]
            frames = layers[placement['layer_id']]['frames']
            frame = frames[placement.get('initial_frame', placement.get('frame', 0))]
            image = self.image(frame['path'])
            x, y, w, h = placement['source_rect']
            preview.alpha_composite(image.crop((x, y, x+w, y+h)), tuple(placement['destination_rect'][:2]))
        for placement in sorted(composition.get('scene_objects', []), key=lambda value: (value.get('sort_category', 0), value.get('sort_y', 0))):
            frame = layers[placement['layer_id']]['frames'][placement['frame']]
            image = self.image(frame['path'])
            at = tuple(placement['destination_rect'][:2])
            if row['legacy']:
                preview.paste(image, at, image)
            else:
                preview.alpha_composite(image, at)
                if frame.get('intrinsic'):
                    light = Image.new('RGBA', preview.size)
                    light.alpha_composite(self.image(frame['intrinsic']['path']), at)
                    preview = ImageChops.add(preview, light)
        return preview

    def decode(self, row):
        from PIL import Image
        kind = row['kind']
        if kind == 'dgp':
            return self.frame(row['source'], row['frame'], row['channel'])
        if kind == 'sheet':
            return self.sheet(row)
        if kind == 'shadow-grid':
            x, y, w, h = row['rect']
            image = Image.new('RGBA', (row['columns']*w, ((row['count']+row['columns']-1)//row['columns'])*h))
            for frame in range(row['count']):
                image.paste(self.frame(row['source'], frame, 'shadow').crop((x, y, x+w, y+h)),
                            ((frame % row['columns'])*w, (frame // row['columns'])*h))
            return image
        if kind == 'mnu-index':
            return self.mnu_image(dict(row, offset=self.menu_offsets(row['source'])[row['index']], channel='render'))
        if kind == 'mnu-image':
            return self.mnu_image(row)
        if kind == 'plane':
            raw = self.source(row['source']).read_bytes()
            plane = raw[row['offset']:row['offset']+row['width']*row['height']]
            if row.get('raw_sha256') and digest(plane) != row['raw_sha256']:
                raise ValueError('菜单感应平面与固定描述不一致：'+row['source'])
            return Image.frombytes('L', (row['width'], row['height']), plane)
        if kind == 'pak':
            result = self.pak(row['source'])[row['frame']]
            if row.get('transparent_color') == 0:
                result = result.copy()
                pixels = result.load()
                for y in range(result.height):
                    for x in range(result.width):
                        if pixels[x, y][:3] == (0, 0, 0):
                            pixels[x, y] = (0, 0, 0, 0)
            return result
        if kind == 'bitmap':
            with Image.open(self.source(row['source'])) as opened:
                return opened.convert('RGBA')
        if kind == 'pe-cursor':
            from export_native_services import decode_pe_cursor
            return decode_pe_cursor(self.source(row['source']).read_bytes(), row,
                                    row['width'], row['height'], row['hotspot'])
        if kind == 'map':
            from route_export_maps import RouteMapBackground
            from export_maps import compose_background
            background = RouteMapBackground(self.source(row['source']))
            return compose_background(background, [self.dgp(name) for name in row['backgrounds']])[0]
        if kind == 'crop':
            return self.image(row['image']).crop(tuple(row['rect']))
        if kind == 'compose':
            image = self.image(row['base'])
            for name, x, y in row['overlays']:
                image.alpha_composite(self.image(name), (x, y))
            return image.crop(tuple(row['crop'])) if row['crop'] else image
        if kind == 'stage':
            return self.stage(row)
        raise ValueError('未知素材配方：' + kind)

    def run(self, args):
        result = subprocess.run(args, capture_output=True)
        if result.returncode:
            raise RuntimeError(result.stderr.decode('utf-8', 'replace')[-4000:])
        return result.stdout

    def transcode(self, name, row, path):
        from incremental import write_bytes
        source = self.source(row['source'])
        print('转换媒体：'+row['source'], flush=True)
        if row['kind'] == 'audio' and path.suffix == '.mp3':
            raw = source.read_bytes()
            if not (raw.startswith(b'ID3') or raw[:1] == b'\xff'):
                raise ValueError('预期 MPEG 音频：' + row['source'])
            write_bytes(path, raw)
            return
        temporary = path.with_name(path.stem + '.' + uuid4().hex + path.suffix)
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            if row['kind'] == 'audio':
                self.run([self.ffmpeg, '-v', 'error', '-nostdin', '-y', '-i', str(source), '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', str(temporary)])
                def pcm(file):
                    return self.run([self.ffmpeg, '-v', 'error', '-nostdin', '-i', str(file), '-map', '0:a:0', '-f', 'md5', '-'])
                if pcm(source) != pcm(temporary):
                    raise ValueError('音频转码改变了 PCM：' + row['source'])
            else:
                info = json.loads(self.run([self.ffprobe, '-v', 'error', '-show_streams', '-of', 'json', str(source)]))
                audio = any(stream['codec_type'] == 'audio' for stream in info['streams'])
                args = [self.ffmpeg, '-v', 'error', '-nostdin', '-y', '-i', str(source), '-map', '0:v:0', '-c:v', 'libx264',
                        '-preset', 'slow', '-crf', '12', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-fps_mode', 'passthrough']
                args += ['-map', '0:a:0', '-af', 'volume='+str(row['encode_gain']), '-c:a', 'aac', '-b:a', '384k'] if audio else ['-an']
                self.run([*args, '-movflags', '+faststart', str(temporary)])
                from export_story_media import verify_video
                verify_video(self.ffmpeg, self.ffprobe, source, temporary, playback_gain=1/row['encode_gain'])
            write_bytes(path, temporary.read_bytes())
        finally:
            temporary.unlink(missing_ok=True)

    def export_changed_audio(self, row, path):
        from export_story_media import export_sound
        from incremental import write_bytes

        source = self.source(row['source'])
        try:
            with TemporaryDirectory() as directory:
                output, report = export_sound(self.ffmpeg, self.ffprobe, source, Path(directory) / 'audio')
                if output.suffix != path.suffix:
                    raise ValueError('音频格式在构建期间发生变化')
                payload = output.read_bytes()
        except (AssertionError, subprocess.CalledProcessError) as error:
            raise ValueError('无法导出原版音频：' + row['source']) from error
        write_bytes(path, payload)
        stream = report['output_probe']['streams'][0]
        return dict(
            mime=report['mime'], bytes=len(payload),
            audio=dict(codec=stream['codec_name'], sample_rate=int(stream['sample_rate']),
                       channels=int(stream['channels']), duration_seconds=float(stream['duration'])),
            source=dict(sha256=self.source_hashes[row['source']], bytes=source.stat().st_size,
                        header_hex=report['validation']['source_header_hex']),
            export=dict(decoded_audio_unchanged=True, decoded_pcm_sha256=report['validation']['full_decoded_pcm_sha256']),
        )

    def render_media_definitions(self):
        from data_recipes import document_bytes

        for path, rows in self.plan.audio_updates.items():
            metadata = self.state[path]['audio']
            for row in rows:
                row.update(mime=metadata['mime'], sha256=self.outputs[path])
                row['source'].update(metadata['source'])
                if 'referenced_by' in row:
                    audio = metadata['audio']
                    row.update(bytes=metadata['bytes'], sample_rate=audio['sample_rate'], channels=audio['channels'])
                else:
                    row.update(audio=metadata['audio'], export=metadata['export'])
        documents = {}
        for name, format_ in self.media_formats.items():
            raw = document_bytes(self.plan.documents[name], format_)
            documents[name] = raw
            self.plan.definition_hashes[name] = digest(raw)
        return documents

    @lru_cache(maxsize=None)
    def resource_signature(self, name):
        row = self.plan.recipes[name]
        sources = [row['source']] if row.get('source') else []
        sources.extend(row.get('backgrounds', []))
        dependencies = []
        if row['kind'] == 'crop':
            dependencies.append(row['image'])
        elif row['kind'] == 'compose':
            dependencies.extend([row['base'], *[entry[0] for entry in row['overlays']]])
        elif row['kind'] == 'stage':
            for layer in row['layers']:
                for frame in layer['frames']:
                    dependencies.append(frame['path'])
                    if frame.get('intrinsic'):
                        dependencies.append(frame['intrinsic']['path'])
        inputs = {source: self.source_hashes.get(source) for source in sources}
        inputs.update({url(child): self.resource_signature(url(child)) for child in dependencies})
        changed = self.fingerprints.report['changed']
        self.variant_assets[name] = (any(source in self.variants or source_key(source) in changed for source in sources)
                                    or any(self.variant_assets[url(child)] for child in dependencies))
        version = self.media_recipe_version if row['kind'] in ('audio', 'video') else self.recipe_version
        return digest(json.dumps([version, row, inputs], sort_keys=True).encode())

    def build_one(self, name):
        from incremental import write_bytes
        if name in self.outputs:
            return
        if name in self.active:
            raise ValueError('素材配方存在循环：' + name)
        row = self.plan.recipes[name]
        if row.get('source') in self.missing:
            return
        path = self.local(name)
        signature = self.resource_signature(name)
        previous = self.state.get(name)
        audio = None
        expected = self.plan.expected.get(name) if row['kind'] not in ('audio', 'video') else None
        must_decode = self.variant_assets[name]
        if not self.force and not must_decode and expected and path.is_file() and checksum(path) == expected:
            self.outputs[name] = expected
            self.aliases[expected] = path
            self.state[name] = dict(signature=signature, sha256=expected)
            self.stats['reused'] += 1
            return
        if (not self.force and previous and previous['signature'] == signature
                and (not row.get('inspect_audio') or 'audio' in previous)
                and path.is_file() and checksum(path) == previous['sha256']):
            self.outputs[name] = previous['sha256']
            self.aliases[previous['sha256']] = path
            self.stats['reused'] += 1
            return
        if expected and expected in self.aliases and not must_decode:
            write_bytes(path, self.aliases[expected].read_bytes())
            actual = expected
            self.stats['deduplicated'] += 1
        else:
            self.active.add(name)
            try:
                if row['kind'] == 'builtin':
                    raw = (self.runtime / 'builtin' / row['file']).read_bytes()
                    write_bytes(path, raw)
                elif row['kind'] == 'copy':
                    raw = self.source(row['source']).read_bytes()
                    if digest(raw) != expected:
                        raise ValueError('原声文件与导出清单不一致：' + row['source'])
                    write_bytes(path, raw)
                elif row.get('inspect_audio'):
                    audio = self.export_changed_audio(row, path)
                elif row['kind'] in ('audio', 'video'):
                    self.transcode(name, row, path)
                else:
                    image = self.decode(row)
                    stream = io.BytesIO()
                    image.save(stream, format='PNG')
                    raw = stream.getvalue()
                    if expected and digest(raw) != expected:
                        raise ValueError(f'素材与固定描述不一致：{name}，预期 {expected}，实际 {digest(raw)}')
                    write_bytes(path, raw)
                actual = checksum(path)
                self.stats['exported'] += 1
            finally:
                self.active.remove(name)
        self.outputs[name] = actual
        self.aliases[actual] = path
        self.state[name] = dict(signature=signature, sha256=actual)
        if audio is not None:
            self.state[name]['audio'] = audio

    def battle_pages(self):
        from PIL import Image
        from incremental import write_bytes
        data = self.plan.documents['data/battle_packs.json']
        locations = defaultdict(dict)
        for name, image in data['images'].items():
            for region in image['regions']:
                locations[region[4]].setdefault(name, []).append(region)
        check_variants = bool(self.variants or self.fingerprints.report['changed'])
        for index, page in enumerate(data['pages']):
            path = self.local(page['path'])
            page_images = locations[index]
            if path.is_file() and checksum(path) == page['sha256'] and not self.force:
                if check_variants:
                    # A valid page proves its pixels, but a changed input still
                    # needs to reproduce the fixed PNG once per source signature.
                    for name in page_images:
                        signature = self.resource_signature(name)
                        if not self.variant_assets[name]:
                            continue
                        verified = dict(signature=signature, sha256=self.plan.expected[name])
                        if self.state.get(name) != verified:
                            self.atlas_image(name)
                self.outputs[page['path']] = page['sha256']
                continue
            atlas = Image.new('RGBA', (page['width'], page['height']))
            for name, regions in page_images.items():
                image = self.atlas_image(name)
                for ox, oy, w, h, _, x, y in regions:
                    atlas.paste(image.crop((ox, oy, ox+w, oy+h)), (x, y))
            encoded = io.BytesIO()
            atlas.save(encoded, format='PNG', compress_level=6)
            raw = encoded.getvalue()
            if digest(raw) != page['sha256']:
                raise ValueError('战斗图集不能按固定坐标恢复：' + page['path'])
            write_bytes(path, raw)
            self.outputs[page['path']] = page['sha256']
            self.stats['atlas_pages'] += 1
            if (index+1) % 32 == 0:
                print(f'战斗图集 {index+1}/{len(data["pages"])}', flush=True)

    def build(self):
        import PIL
        from incremental import build_lock, local_modules, write_bytes, write_json
        from PIL import Image
        # Some frozen source sheets exceed Pillow's heuristic area limit. Their
        # dimensions and exact PNG digests are supplied by the fixed manifest.
        previous_limit = Image.MAX_IMAGE_PIXELS
        Image.MAX_IMAGE_PIXELS = None
        self.cache.mkdir(parents=True, exist_ok=True)
        modules = local_modules(Path(__file__), self.runtime)
        encoders = {name: self.run([tool, '-version']).decode('utf-8', 'replace').splitlines()[0]
                    for name, tool in [('ffmpeg', self.ffmpeg), ('ffprobe', self.ffprobe)] if tool} if not self.images_only else {}
        self.recipe_version = digest(json.dumps([PIL.__version__,
            {str(p.relative_to(self.runtime)): checksum(p) for p in sorted(modules)}], sort_keys=True).encode())
        self.media_recipe_version = digest(json.dumps([encoders, inspect.getsource(type(self).transcode),
            checksum(Path(__file__).with_name('export_story_media.py'))], sort_keys=True).encode())
        report = dict(schema='seventh-seal-media-build', version=1, scope='images' if self.images_only else 'game',
                      started_utc=datetime.now(timezone.utc).isoformat(), passed=False,
                      missing_original_files=sorted(self.missing), source_variants=self.variants,
                      unavailable_audio=sorted(self.plan.unavailable_audio), unavailable_video=sorted(self.plan.unavailable_video),
                      fingerprint=self.fingerprints.report, definitions_unchanged=False)
        directory = self.runtime / 'evidence/builds' / (datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-media-'+uuid4().hex[:8])
        with build_lock(self.cache):
            self.state = json.loads(self.state_path.read_text('utf-8')) if self.state_path.is_file() else {}
            try:
                selected = self.selected()
                # Group by original input to reuse source parsing and sparse
                # frame decoding across the different frozen presentation banks.
                selected.sort(key=lambda name: (self.plan.recipes[name].get('source', ''), name))
                for index, name in enumerate(selected):
                    row = self.plan.recipes[name]
                    if not name.endswith('.png') or independent(row):
                        self.build_one(name)
                    if (index+1) % 1024 == 0:
                        write_json(self.state_path, self.state, compact=True)
                        print(f'素材 {index+1}/{len(selected)} {self.stats}', flush=True)
                self.battle_pages()
                self.fingerprints.verify_unchanged()
                for name, expected in self.plan.definition_hashes.items():
                    if name not in self.media_formats and checksum(self.web / name) != expected:
                        raise ValueError('构建期间游戏定义发生变化：' + name)
                media_documents = self.render_media_definitions()
                catalog = build_image_catalog(self)
                resolved = set(self.outputs) | set(catalog['images'])
                publish_runtime_indexes(self, catalog)
                for name, raw in media_documents.items():
                    write_bytes(self.web / name, raw)
                report.update(passed=True, definitions_unchanged=True, counts=self.stats,
                              files=len(self.outputs), missing_assets=sorted(name for name in self.selected() if name not in resolved),
                              report=str(directory / 'run.json'))
                manifest = dict(schema='seventh-seal-media-manifest', version=1, recipe=self.recipe_version,
                                scope=report['scope'], definitions=self.plan.definition_hashes, media_recipe=self.media_recipe_version,
                                sources=self.source_hashes, files=self.outputs,
                                images={name: row['sha256'] for name, row in catalog['images'].items()},
                                source_variants=self.variants,
                                fingerprint=self.fingerprints.report, source_inventory=self.fingerprints.files,
                                missing=report['missing_assets'], complete=not self.images_only and not report['missing_assets'])
                write_json(self.web / 'assets/media_manifest.json', manifest, compact=True)
                return report
            except BaseException as error:
                report['error'] = str(error)
                raise
            finally:
                write_json(self.state_path, self.state, compact=True)
                report['finished_utc'] = datetime.now(timezone.utc).isoformat()
                write_json(directory / 'run.json', report)
                for cached in (self.dgp, self.frame, self.menu_offsets, self.pak, self.atlas_image, self.resource_signature):
                    cached.cache_clear()
                Image.MAX_IMAGE_PIXELS = previous_limit


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--original-dir', type=Path, required=True, help='原版安装目录；只读')
    parser.add_argument('--target', nargs='+', default=['media'], choices=['data', 'media', 'game'])
    parser.add_argument('--dry-run', action='store_true', help='只检查并列出导出计划，不写入文件')
    parser.add_argument('--force', action='store_true', help='重新提取素材；保留固定规则与调参')
    parser.add_argument('--ignore-fingerprint', action='store_true', help='允许来源文件指纹／清单差异；必需文件和导出结果仍须通过校验')
    parser.add_argument('--write-reference', action='store_true', help='维护：从可信原版安装重写 tools/media_inputs.json，然后退出')
    parser.add_argument('--images-only', action='store_true', help='仅检查／构建图片和现有战斗图集，不计完整首次构建')
    parser.add_argument('--serve', action='store_true', help='完整素材构建成功后启动正式游戏服务')
    parser.add_argument('--port', type=int, default=8767)
    parser.add_argument('--save-dir', type=Path, help='独立存档目录，默认使用正式玩家目录')
    args = parser.parse_args(argv)
    run = not args.dry_run
    if args.write_reference and (args.dry_run or args.serve or args.force or args.images_only or args.ignore_fingerprint):
        parser.error('--write-reference 只维护基准，不能与构建／放行选项同用')
    if args.serve and (args.dry_run or args.images_only or args.target == ['data']):
        parser.error('--serve 需要完整素材导出，不能和 --dry-run、--images-only 或 --target data 同用')
    try:
        if args.write_reference:
            result = write_reference(OriginalFiles(args.original_dir), RUNTIME / 'tools/media_inputs.json')
            print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
            return 0
        from data_recipes import DataRecipes, MEDIA_DOCUMENTS
        # Fingerprints are checked before any output is installed, even when
        # only rebuilding JSON. Config/ is never a recipe output.
        build_media = args.target != ['data'] and not args.images_only
        inputs = SourceFingerprints(OriginalFiles(args.original_dir), RUNTIME / 'tools/media_inputs.json')
        problems = inputs.check(ignore=args.ignore_fingerprint, allow_missing_media=build_media,
                                allow_loading_subset=args.target != ['data'])
        if problems:
            print(json.dumps(dict(problems=problems, fingerprint=inputs.report), ensure_ascii=False, indent=2))
            return 1
        runtime_documents = set(MEDIA_DOCUMENTS) if build_media else set()
        if args.target != ['data']:
            runtime_documents.add('prologue_presentation.json')
        deferred = runtime_documents | {'story/index.json'} if build_media else runtime_documents
        generated = DataRecipes(RUNTIME, args.original_dir, ignore_fingerprint=args.ignore_fingerprint,
                                media_audio=build_media, audio_reference=inputs.expected)
        data_report = generated.build(run=run, defer=deferred)
        print(json.dumps(dict(data=data_report), ensure_ascii=False, indent=2), flush=True)
        if args.target == ['data']:
            return 0
        media_documents = {'data/' + name: raw for name, raw in generated.documents(runtime_documents)}
        media_formats = {name: generated.manifest['documents'][name.removeprefix('data/')]['format']
                         for name in media_documents}
        if run:
            # Files are now materialized. Release the shared reconstruction
            # graph before media decoding and let the planner read the files.
            generated = None
            if build_media:
                node = shutil.which('node')
                if not node:
                    raise ValueError('缺少外部工具：node')
                compiled = subprocess.run([node, str(RUNTIME / 'tools/export_story_packages.mjs')])
                if compiled.returncode:
                    return compiled.returncode
        builder = MediaBuilder(RUNTIME, args.original_dir, force=args.force, images_only=args.images_only,
                               ignore_fingerprint=args.ignore_fingerprint, generated=generated, media_documents=media_documents,
                               media_formats=media_formats, fingerprints=inputs)
        problems = builder.preflight()
        print(json.dumps(dict(assets=len(builder.selected()), original_files=len(builder.source_hashes),
                              missing_original_files=builder.missing, fingerprint=builder.fingerprints.report,
                              unavailable_video=sorted(builder.plan.unavailable_video),
                              problems=problems), ensure_ascii=False, indent=2), flush=True)
        if args.ignore_fingerprint and not builder.fingerprints.report['matched']:
            print('已按 --ignore-fingerprint 放行来源差异；缺失必需文件和不匹配的导出结果仍会失败', flush=True)
        if problems:
            return 1
        if run:
            from export_game_font import publish_font
            publish_font()
            report = builder.build()
            print(json.dumps({key: report[key] for key in ('passed','scope','files','counts','definitions_unchanged','report')}, ensure_ascii=False, indent=2), flush=True)
            del builder
            if not args.images_only:
                from incremental import write_json
                validation = Path(report['report']).with_name('validation.json')
                checked = subprocess.run([shutil.which('node'), str(RUNTIME / 'tools/verify_phaser.mjs'),
                                          '--assets', '--report', str(validation)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                validation.with_suffix('.log').write_bytes(checked.stdout)
                report['runtime_validation'] = dict(passed=checked.returncode == 0, report=str(validation))
                report['passed'] = report['passed'] and checked.returncode == 0
                write_json(Path(report['report']), report)
                if checked.returncode:
                    print(checked.stdout.decode('utf-8', 'replace'), file=sys.stderr)
                    return checked.returncode
                print('正式运行代码与完整媒体检查通过：'+str(validation), flush=True)
            if args.serve:
                command = [sys.executable, '-B', str(RUNTIME / 'serve.py'), '--port', str(args.port)]
                if args.save_dir:
                    command += ['--save-dir', str(args.save_dir)]
                os.execv(sys.executable, command)
        return 0
    except (ValueError, OSError, ImportError, RuntimeError) as error:
        print('素材构建失败：' + str(error), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
