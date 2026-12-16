"""从原版字节与已核实的结构配方还原运行数据；不写入自定义配置。

配方节点只保存结构、共享常量及原文件的范围引用。生成的 JSON 保持既有
路径与字节格式，游戏和开发检查继续使用同一数据合同。
"""
from collections import OrderedDict
from functools import cached_property
from pathlib import Path, PurePosixPath
import argparse
import gzip
import hashlib
import json
import mmap
import os
import re
import tempfile

from media_definitions import OriginalFiles, alternate_font_manifest, checksum
from export_map_ambience import MAP_AMBIENCE_FILE, read_map_ambience

SCHEMA = 'seventh-seal-data-recipes'
RUNTIME = Path(__file__).resolve().parents[1]
AUTHORING = {'runtime_content.json', 'content_checklist.json', 'battle_result.json'}
MEDIA_DOCUMENTS = {'audio.json', 'startup_menu.json', 'startup_media.json', 'story_media.json'}


def player_save(name):
    return bool(re.fullmatch(r'(?:savegame\d+\.dat|game\.sav)', PurePosixPath(name.replace('\\', '/')).name, re.I))


def authored(name):
    path = PurePosixPath(name)
    return name in AUTHORING or path.parts[0] in {'config', 'events', 'source'}


def frozen_document(name):
    # This manifest is parsed from the selected installation on each build.
    return not authored(name) and name != MAP_AMBIENCE_FILE and not alternate_font_manifest(name)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8')


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def document_bytes(value, formatting):
    options = dict(ensure_ascii=False, indent=formatting['indent'])
    if formatting['compact']:
        options['separators'] = (',', ':')
    text = json.dumps(value, **options) + ('\n' if formatting['newline'] else '')
    if formatting['crlf']:
        text = text.replace('\n', '\r\n')
    return text.encode('utf-8')


def atomic_write(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.read_bytes() == raw:
        return False
    descriptor, temporary = tempfile.mkstemp(prefix='.' + path.name + '-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as stream:
            stream.write(raw)
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)
    return True


class OriginalBytes:
    """Bounded read-only mappings; large DGP sources are never copied wholesale."""
    def __init__(self, capacity=32):
        self.capacity = capacity
        self.maps = OrderedDict()

    def get(self, path):
        if path in self.maps:
            self.maps.move_to_end(path)
            return self.maps[path]
        if not path.stat().st_size:
            return b''
        with path.open('rb') as stream:
            value = mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ)
        self.maps[path] = value
        if len(self.maps) > self.capacity:
            _, previous = self.maps.popitem(last=False)
            previous.close()
        return value

    def close(self):
        for value in self.maps.values():
            value.close()
        self.maps.clear()

    def __del__(self):
        self.close()


class DataRecipes:
    def __init__(self, runtime, original_dir, *, ignore_fingerprint=False, media_audio=False,
                 audio_reference=None):
        self.runtime = Path(runtime).resolve()
        self.directory = self.runtime / 'tools/data_recipes'
        self.original = OriginalFiles(original_dir)
        self.ignore_fingerprint = ignore_fingerprint
        self.manifest = json.loads((self.directory / 'index.json').read_text('utf-8'))
        if self.manifest.get('schema') != SCHEMA or self.manifest.get('version') != 1:
            raise ValueError('运行数据配方版本无效')
        self.nodes = []
        compression = self.manifest.get('compression')
        if compression not in (None, 'gzip'):
            raise ValueError('运行数据配方压缩格式无效')
        for name, expected in self.manifest['pools'].items():
            if not name.isdigit():
                raise ValueError('运行数据配方分片名称无效')
            raw = (self.directory / (name + ('.json.gz' if compression else '.json'))).read_bytes()
            if digest(raw) != expected:
                raise ValueError('运行数据配方分片指纹不符：' + name)
            self.nodes.extend(json.loads(gzip.decompress(raw) if compression else raw))
        self.sources = self.manifest['sources']
        self.paths = {}
        self.values = {}
        self.source_cache = OriginalBytes()
        for name in self.manifest['documents']:
            self.output(name)
            if not frozen_document(name):
                raise ValueError('运行数据不可从固定配方生成：' + name)
        self.audio_headers = {}
        self.audio_source_hashes = {}
        self.replaceable_headers = set()
        self.optional_audio_sources = set()
        self.audio_header_unavailable = False
        audio = self.manifest['documents'].get('audio.json')
        audio_reference = audio_reference or {}
        if (ignore_fingerprint or media_audio or audio_reference) and audio:
            clip_headers = set()
            definition = dict(self.nodes[audio['root'][0]][1])
            for _, reference in self.nodes[definition['clips'][0]][1]:
                clip = dict(self.nodes[reference[0]][1])
                source = dict(self.nodes[clip['source'][0]][1])
                header_ref = source.get('header_hex')
                if not isinstance(header_ref, list):
                    continue
                index = header_ref[0]
                node = self.nodes[index]
                if node[0] != 'source' or node[2:5] != [0, 16, 'hex'] or not node[1].casefold().endswith('.wav'):
                    continue
                if node[1].startswith('sound/'):
                    clip_headers.add(index)
                # These are fixed provenance headers, not game content. Recover
                # only a RIFF header whose bytes match the retained range SHA.
                header = b'RIFF' + (source['bytes'] - 8).to_bytes(4, 'little') + b'WAVEfmt '
                if (ignore_fingerprint or node[1] in audio_reference) and digest(header) == node[5]:
                    self.audio_headers[index] = header
            if media_audio or audio_reference:
                # Use the installation reference only for files whose recipe
                # ranges are all clip headers. Keep other source pins intact.
                required = {node[1] for i, node in enumerate(self.nodes)
                            if node[0] == 'source' and i not in clip_headers}
                clip_sources = {self.nodes[i][1] for i in clip_headers} - required
                self.audio_source_hashes = {name: audio_reference[name] for name in clip_sources
                                            if name in audio_reference}
                if media_audio:
                    self.replaceable_headers = clip_headers
                    self.optional_audio_sources = clip_sources

    def output(self, name):
        path = PurePosixPath(name)
        if path.is_absolute() or '..' in path.parts or path.suffix != '.json' or authored(name):
            raise ValueError('运行数据配方不得覆盖源码或自定义配置：' + name)
        target = (self.runtime / 'web/data' / name).resolve()
        if not target.is_relative_to((self.runtime / 'web/data').resolve()):
            raise ValueError('运行数据输出超出 data：' + name)
        return target

    def preflight(self):
        problems = []
        for name, expected in self.sources.items():
            if player_save(name):
                problems.append('运行数据配方不得依赖玩家存档：' + name)
                continue
            try:
                path = self.original.path(name)
                expected = self.audio_source_hashes.get(name, expected)
                if not self.ignore_fingerprint and checksum(path) != expected:
                    raise ValueError('原版内容与运行数据配方不一致：' + name)
                self.paths[name] = path
            except (ValueError, OSError) as error:
                if not isinstance(error, FileNotFoundError) or name not in self.optional_audio_sources:
                    problems.append(str(error))
        return problems

    def source_bytes(self, name):
        return self.source_cache.get(self.paths[name])

    def value(self, reference):
        if not isinstance(reference, list):
            return reference
        if len(reference) != 1 or type(reference[0]) is not int:
            raise ValueError('运行数据节点引用无效')
        index = reference[0]
        if index in self.values:
            return self.values[index]
        if not 0 <= index < len(self.nodes):
            raise ValueError('运行数据节点引用越界')
        node = self.nodes[index]
        kind = node[0]
        if kind == 'string':
            value = node[1]
        elif kind == 'source':
            _, name, offset, length, codec, expected = node
            if type(offset) is not int or type(length) is not int or offset < 0 or length < 0:
                raise ValueError('运行数据原版范围无效')
            raw = self.source_bytes(name)[offset:offset + length] if name in self.paths else b''
            complete = len(raw) == length
            if not complete or digest(raw) != expected:
                header = self.audio_headers.get(index)
                if complete and header is not None and raw[:4] == b'RIFF' and raw[8:12] == b'WAVE':
                    raw = header
                elif index in self.replaceable_headers and (name not in self.paths or self.ignore_fingerprint):
                    self.audio_header_unavailable = True
                    raw = b''
                else:
                    raise ValueError(f'运行数据原版范围不匹配：{name}+{offset}')
            value = raw.hex() if codec == 'hex' else raw.decode(codec, 'strict')
        elif kind in {'object', 'array'}:
            children = node[1]
            references = (v for _, v in children) if kind == 'object' else iter(children)
            if any(isinstance(v, list) and (len(v) != 1 or type(v[0]) is not int or not 0 <= v[0] < index)
                   for v in references):
                raise ValueError('运行数据节点必须只引用此前节点')
            value = ({key: self.value(child) for key, child in children} if kind == 'object'
                     else [self.value(child) for child in children])
        else:
            raise ValueError('运行数据节点类型无效：' + str(kind))
        self.values[index] = value
        return value

    def documents(self, names=None):
        for name, row in self.manifest['documents'].items():
            if names is not None and name not in names:
                continue
            raw = document_bytes(self.value(row['root']), row['format'])
            if digest(raw) != row['sha256'] and not (name == 'audio.json' and self.audio_header_unavailable):
                raise ValueError('重建后的运行数据与已核实定义不同：' + name)
            yield name, raw
        if (names is None or MAP_AMBIENCE_FILE in names) and self.map_ambience is not None:
            yield MAP_AMBIENCE_FILE, self.map_ambience

    @cached_property
    def map_ambience(self):
        audio = self.manifest['documents'].get('audio.json')
        maps = self.value(audio['root']).get('maps') if audio else None
        if maps:
            manifest = read_map_ambience(self.original, maps)
            return (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
        return None

    def build(self, *, run=False, defer=()):
        problems = self.preflight()
        if problems:
            raise ValueError('；'.join(problems))
        # Complete validation precedes installation, including failures in the
        # last document. Staging never touches player saves or config/.
        stats = dict(files=len(self.manifest['documents']) + (self.map_ambience is not None), bytes=0, written=0, reused=0)
        if not run:
            return dict(passed=True, run=False, **stats)
        cache = self.runtime / '.cache'
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='data-build-', dir=cache) as temporary:
            stage = Path(temporary)
            pending = []
            for name, raw in self.documents():
                stats['bytes'] += len(raw)
                if name in defer:
                    continue
                target = self.output(name)
                if target.is_file() and checksum(target) == digest(raw):
                    stats['reused'] += 1
                    continue
                staged = stage / name
                staged.parent.mkdir(parents=True, exist_ok=True)
                staged.write_bytes(raw)
                pending.append((staged, target))
            # Source files can be replaced by another process during a build.
            if self.preflight():
                raise ValueError('重建期间原版文件发生变化，未安装运行数据')
            for staged, target in pending:
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(staged, target)
            stats['written'] = len(pending)
        return dict(passed=True, run=True, **stats)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--original-dir', type=Path, required=True)
    parser.add_argument('--run', action='store_true')
    parser.add_argument('--ignore-fingerprint', action='store_true', help='忽略来源整文件指纹；范围字节及完整运行数据仍须通过校验')
    args = parser.parse_args(argv)
    try:
        result = DataRecipes(RUNTIME, args.original_dir, ignore_fingerprint=args.ignore_fingerprint).build(run=args.run)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, KeyError) as error:
        parser.exit(1, '运行数据提取失败：' + str(error) + '\n')


if __name__ == '__main__':
    raise SystemExit(main())
