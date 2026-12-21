"""Local runtime with fixed save slots; static mounts exclude original files."""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from datetime import datetime, timezone
from urllib.parse import urlsplit, unquote
import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from native_save import decode_native_save, encode_native_save, native_save_summary

MOUNTS = {'/': ROOT / 'web'}
ITEMS_FILE = ROOT / 'web/data/items.json'
SAVE_FILES = {**{f'{index:02}': f'SaveGame{index}.Dat' for index in range(20)}, 'quick': 'Game.SAV'}
MAX_SAVE_BYTES = 8_000_000
MAX_CONFIG_BYTES = 65_536


def pick_directory_dialog(initial_dir):
    start = Path(initial_dir)
    if not start.is_dir():
        start = start.parent if start.parent.is_dir() else Path.home()
    if sys.platform == 'darwin':
        script = (
            'on run argv\n'
            '  set defaultFolder to POSIX file (item 1 of argv)\n'
            '  return POSIX path of (choose folder with prompt "选择存档位置" default location defaultFolder)\n'
            'end run'
        )
        result = subprocess.run(['osascript', '-e', script, '--', str(start)], capture_output=True, text=True)
        if result.returncode != 0:
            if '-128' in result.stderr or 'User canceled' in result.stderr:
                return None
            raise RuntimeError('无法打开文件夹选择窗口')
        selected = result.stdout.strip()
        return Path(selected) if selected else None
    if sys.platform == 'win32':
        script = (
            'Add-Type -AssemblyName System.Windows.Forms; '
            '$d = New-Object System.Windows.Forms.FolderBrowserDialog; '
            '$d.Description = "选择存档位置"; '
            '$d.SelectedPath = $env:SEVENTH_SEAL_SAVE_DIR; '
            'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { '
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '
            'Write-Output $d.SelectedPath }'
        )
        env = {**os.environ, 'SEVENTH_SEAL_SAVE_DIR': str(start)}
        result = subprocess.run(['powershell', '-NoProfile', '-STA', '-Command', script],
                                capture_output=True, text=True, encoding='utf-8', env=env)
        if result.returncode != 0:
            raise RuntimeError('无法打开文件夹选择窗口')
        selected = result.stdout.strip()
        return Path(selected) if selected else None
    try:
        result = subprocess.run(['zenity', '--file-selection', '--directory', '--title=选择存档位置',
                                 f'--filename={start}/'], capture_output=True, text=True)
    except FileNotFoundError:
        raise NotImplementedError('当前环境不支持系统文件夹选择窗口')
    if result.returncode != 0:
        return None
    selected = result.stdout.strip()
    return Path(selected) if selected else None


def normalize_save_slot(slot):
    slot = '00' if slot == 'manual' else slot
    return slot if slot in SAVE_FILES else None


def read_save_bytes(path):
    if path.is_symlink():
        raise ValueError('存档路径无效')
    raw = path.read_bytes()
    if len(raw) > MAX_SAVE_BYTES:
        raise ValueError('存档文件超过当前版本上限')
    return raw


def read_save_file(path):
    value = decode_native_save(read_save_bytes(path))
    value['saved_at_source'] = 'save' if value['saved_at'] else 'file'
    value['saved_at'] = value['saved_at'] or datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
    return value


def read_save_summary(path, cache=None):
    if path.is_symlink():
        raise ValueError('存档路径无效')
    stat = path.stat()
    fingerprint = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    previous = cache.get(path) if cache is not None else None
    if previous is not None and previous[0] == fingerprint:
        return previous[1]
    value = native_save_summary(read_save_bytes(path))
    value['saved_at_source'] = 'save' if value['saved_at'] else 'file'
    value['saved_at'] = value['saved_at'] or datetime.fromtimestamp(stat.st_mtime, timezone.utc).isoformat()
    if cache is not None:
        cache[path] = (fingerprint, value)
    return value


class RuntimeHandler(SimpleHTTPRequestHandler):
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.webp': 'image/webp'}
    protocol_version = 'HTTP/1.1'

    def send_head(self):
        if urlsplit(self.path).path != '/data/items.runtime.json':
            return super().send_head()
        try:
            raw, etag = self.server.runtime_items()
        except FileNotFoundError:
            self.send_error(404, explain='请先构建运行数据')
            return None
        except (OSError, ValueError):
            self.send_error(500, explain='无法读取道具数据')
            return None
        if self.headers.get('If-None-Match') == etag:
            self.send_response(304)
            self.send_header('ETag', etag)
            self.end_headers()
            return None
        self.send_response(200)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.send_header('ETag', etag)
        self.end_headers()
        return io.BytesIO(raw)

    def json_response(self, status, value):
        raw = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def binary_response(self, raw):
        self.send_response(200)
        self.send_header('Content-Type', 'application/octet-stream')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def save_slot(self):
        path = urlsplit(self.path).path
        if path == '/api/saves':
            return ''
        return path[len('/api/saves/'):] if path.startswith('/api/saves/') else None

    def local_request(self):
        port = self.server.server_port
        hosts = {f'127.0.0.1:{port}', f'localhost:{port}'}
        origin = self.headers.get('Origin')
        return (self.headers.get('Host') in hosts
                and self.headers.get('Sec-Fetch-Site') != 'cross-site'
                and (origin is None or origin in {f'http://{host}' for host in hosts}))

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/api/save-location':
            if not self.local_request():
                return self.json_response(403, {'error': '存档接口仅供本地游戏访问'})
            with self.server.save_lock:
                return self.json_response(200, self.server.save_location_info())
        slot = self.save_slot()
        if slot is None:
            if path.startswith('/assets/video/') and path.endswith('.mp4'):
                match = re.fullmatch(r'bytes=([0-9]{0,20})-([0-9]{0,20})', self.headers.get('Range', ''))
                if (match and any(match.groups())
                        and 'If-Modified-Since' not in self.headers and 'If-None-Match' not in self.headers):
                    return self.send_video_range(*match.groups())
            return super().do_GET()
        if not self.local_request():
            return self.json_response(403, {'error': '存档接口仅供本地游戏访问'})
        if slot == '':
            slots = []
            with self.server.save_lock:
                for key in SAVE_FILES:
                    row = {'slot': key, 'summary': None, 'error': None}
                    try:
                        row['summary'] = read_save_summary(self.server.save_dir / SAVE_FILES[key], self.server.save_summary_cache)
                    except FileNotFoundError:
                        pass
                    except (ValueError, UnicodeError):
                        row['error'] = '存档文件损坏，当前进度已保留'
                    except OSError:
                        row['error'] = '无法读取 remake/saves 中的存档'
                    slots.append(row)
            return self.json_response(200, {'slots': slots})
        slot = normalize_save_slot(slot)
        if slot is None:
            return self.json_response(404, {'error': '存档槽不存在'})
        try:
            with self.server.save_lock:
                value = read_save_file(self.server.save_dir / SAVE_FILES[slot])
        except FileNotFoundError:
            return self.json_response(404, {'error': '此存档槽尚未保存进度'})
        except (ValueError, UnicodeError):
            return self.json_response(422, {'error': '存档文件损坏，当前进度已保留'})
        except OSError:
            return self.json_response(500, {'error': '无法读取 remake/saves 中的存档'})
        self.json_response(200, value)

    def send_video_range(self, first, last):
        try:
            stream = open(self.translate_path(self.path), 'rb')
        except OSError:
            return super().do_GET()
        with stream:
            stat = os.fstat(stream.fileno())
            modified = self.date_time_string(stat.st_mtime)
            if self.headers.get('If-Range', modified) != modified:
                return super().do_GET()
            size = stat.st_size
            if first:
                start = int(first)
                end = min(int(last), size - 1) if last else size - 1
            else:
                start, end = max(0, size - int(last)), size - 1
            if start > end:
                self.send_response(416)
                self.send_header('Content-Range', f'bytes */{size}')
                self.send_header('Content-Length', '0')
                self.end_headers()
                return

            remaining = end - start + 1
            stream.seek(start)
            self.send_response(206)
            self.send_header('Content-Type', 'video/mp4')
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
            self.send_header('Content-Length', str(remaining))
            self.send_header('Last-Modified', modified)
            self.end_headers()
            try:
                while remaining:
                    chunk = stream.read(min(remaining, 64 * 1024))
                    if not chunk:
                        self.close_connection = True
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

    def do_PUT(self):
        # Reject unread request bodies by closing this HTTP/1.1 connection.
        self.close_connection = True
        if not self.local_request():
            return self.json_response(403, {'error': '存档接口仅供本地游戏访问'})
        if urlsplit(self.path).path == '/api/save-location':
            try:
                length = int(self.headers.get('Content-Length', '0'))
            except ValueError:
                length = 0
            if self.headers.get('Transfer-Encoding') or not 0 < length <= MAX_CONFIG_BYTES:
                return self.json_response(413, {'error': '请求大小无效'})
            raw = self.rfile.read(length)
            try:
                if len(raw) != length:
                    raise ValueError('请求数据不完整')
                body = json.loads(raw)
                if not isinstance(body, dict) or 'path' not in body:
                    raise ValueError('存档位置格式无效')
                info = self.server.set_custom_save_dir(body['path'])
            except (ValueError, UnicodeError) as error:
                return self.json_response(422, {'error': str(error)})
            except OSError:
                return self.json_response(500, {'error': '无法访问或创建所选存档目录'})
            return self.json_response(200, info)
        slot = normalize_save_slot(self.save_slot())
        if slot is None:
            return self.json_response(404, {'error': '存档槽不存在'})
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if self.headers.get('Transfer-Encoding') or not 0 < length <= MAX_SAVE_BYTES:
            return self.json_response(413, {'error': '存档文件大小无效或超过当前版本上限'})
        raw = self.rfile.read(length)
        try:
            if len(raw) != length:
                raise ValueError('存档数据不完整')
            raw = encode_native_save(json.loads(raw), saved_at=datetime.now(timezone.utc))
        except (ValueError, UnicodeError) as error:
            return self.json_response(422, {'error': str(error)})
        temporary = None
        try:
            with self.server.save_lock:
                self.server.save_dir.mkdir(parents=True, exist_ok=True)
                path = self.server.save_dir / SAVE_FILES[slot]
                existing = path
                if self.headers.get('If-None-Match') == '*' and (existing.exists() or existing.is_symlink()):
                    return self.json_response(412, {'error': '此存档槽已有文件，保留现有进度'})
                expected = self.headers.get('If-Match')
                if expected is not None:
                    try:
                        current_sha = hashlib.sha256(read_save_bytes(existing)).hexdigest()
                    except (ValueError, UnicodeError, OSError):
                        return self.json_response(412, {'error': '此存档槽已发生变化，请重新选择后确认覆盖'})
                    if expected != f'"{current_sha}"':
                        return self.json_response(412, {'error': '此存档槽已发生变化，请重新选择后确认覆盖'})
                if path.is_symlink():
                    raise OSError('Invalid save path')
                with tempfile.NamedTemporaryFile(dir=self.server.save_dir, suffix='.tmp', delete=False) as stream:
                    temporary = Path(stream.name)
                    stream.write(raw)
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, path)
                summary = read_save_summary(path, self.server.save_summary_cache)
        except OSError:
            return self.json_response(500, {'error': '无法写入 remake/saves，原存档已保留'})
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        reported = str(self.server.save_dir / SAVE_FILES[slot]) if self.server.custom_save_dir is not None else f'remake/saves/{SAVE_FILES[slot]}'
        self.json_response(200, {'slot': slot, 'path': reported, 'summary': summary})

    def do_POST(self):
        self.close_connection = True
        if not self.local_request():
            return self.json_response(403, {'error': '存档接口仅供本地游戏访问'})
        action = urlsplit(self.path).path
        if action == '/api/save-location/pick':
            with self.server.save_lock:
                current_dir = self.server.save_dir
            try:
                selected = pick_directory_dialog(current_dir)
                if selected is None:
                    with self.server.save_lock:
                        return self.json_response(200, {'cancelled': True, **self.server.save_location_info()})
                info = self.server.set_custom_save_dir(str(selected))
            except NotImplementedError as error:
                return self.json_response(501, {'error': str(error)})
            except ValueError as error:
                return self.json_response(422, {'error': str(error)})
            except (OSError, RuntimeError) as error:
                return self.json_response(500, {'error': str(error) or '无法打开文件夹选择窗口'})
            return self.json_response(200, {'cancelled': False, **info})
        if action not in ('/api/saves/decode', '/api/saves/encode'):
            return self.json_response(404, {'error': '存档操作不存在'})
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if self.headers.get('Transfer-Encoding') or not 0 < length <= MAX_SAVE_BYTES:
            return self.json_response(413, {'error': '存档文件大小无效或超过当前版本上限'})
        raw = self.rfile.read(length)
        try:
            if len(raw) != length:
                raise ValueError('存档数据不完整')
            if action == '/api/saves/decode':
                value = decode_native_save(raw)
            else:
                value = encode_native_save(json.loads(raw), saved_at=datetime.now(timezone.utc))
        except (ValueError, UnicodeError) as error:
            return self.json_response(422, {'error': str(error)})
        if action == '/api/saves/decode':
            return self.json_response(200, value)
        self.binary_response(value)

    def translate_path(self, path):
        decoded = unquote(urlsplit(path).path)
        prefix = '/'
        root = MOUNTS[prefix].resolve()
        parts = decoded[len(prefix):].split('/')
        if any(part in ('.', '..') or '\\' in part or ':' in part for part in parts):
            return str(ROOT / '__denied__')
        target = root.joinpath(*parts).resolve()
        if not target.is_relative_to(root):
            return str(ROOT / '__denied__')
        return str(target)
    def list_directory(self, path):
        self.send_error(404, 'Directory listing disabled')
    def end_headers(self):
        req_path = urlsplit(self.path).path
        if (re.fullmatch(r'/assets/battle_packs/[a-f0-9]{24}\.(?:png|webp)', req_path)
                or re.fullmatch(r'/assets/hd/(?:animations|dedup)/[a-f0-9]{64}\.(?:png|webp)', req_path)
                or re.fullmatch(r'/assets/battle_definitions/[a-f0-9]{64}\.json', req_path)):
            self.send_header('Cache-Control', 'public, max-age=31536000, immutable')
        else:
            self.send_header('Cache-Control', 'no-cache')
        self.send_header('X-Content-Type-Options', 'nosniff')
        super().end_headers()

class RuntimeServer(ThreadingHTTPServer):
    # ES module graphs and map atlases request many files concurrently.
    request_queue_size = 128

    def __init__(self, *args, save_dir=None, save_config=None, **kwargs):
        self.default_save_dir = (Path(save_dir) if save_dir is not None else ROOT.parent / 'saves').resolve()
        if save_config is not None:
            self.save_config_path = Path(save_config)
        elif save_dir is None:
            self.save_config_path = ROOT / '.cache/save_location.json'
        else:
            self.save_config_path = self.default_save_dir / '.save_location.json'
        self.custom_save_dir = self._load_custom_save_dir()
        self.save_lock = threading.Lock()
        self.save_summary_cache = {}
        self.runtime_items_lock = threading.Lock()
        self.runtime_items_cache = None
        super().__init__(*args, **kwargs)

    @property
    def save_dir(self):
        return self.custom_save_dir if self.custom_save_dir is not None else self.default_save_dir

    def _load_custom_save_dir(self):
        try:
            data = json.loads(self.save_config_path.read_text(encoding='utf-8'))
        except (OSError, ValueError, UnicodeError):
            return None
        raw = data.get('save_dir') if isinstance(data, dict) else None
        if not isinstance(raw, str) or not raw.strip():
            return None
        candidate = Path(raw.strip()).expanduser()
        if not candidate.is_absolute() or not candidate.is_dir():
            return None
        resolved = candidate.resolve()
        return None if resolved == self.default_save_dir else resolved

    def save_location_info(self):
        return {
            'path': str(self.save_dir),
            'default_path': str(self.default_save_dir),
            'custom_path': str(self.custom_save_dir) if self.custom_save_dir is not None else None,
            'is_default': self.custom_save_dir is None,
        }

    def set_custom_save_dir(self, value):
        with self.save_lock:
            if value is None or (isinstance(value, str) and not value.strip()):
                self.custom_save_dir = None
                self.save_config_path.unlink(missing_ok=True)
                self.save_summary_cache.clear()
                return self.save_location_info()
            if not isinstance(value, str):
                raise ValueError('存档位置格式无效')
            candidate = Path(value.strip()).expanduser()
            if not candidate.is_absolute():
                raise ValueError('存档位置必须是完整路径')
            if candidate.exists() and not candidate.is_dir():
                raise ValueError('所选路径不是文件夹')
            candidate.mkdir(parents=True, exist_ok=True)
            resolved = candidate.resolve()
            if resolved == self.default_save_dir:
                self.custom_save_dir = None
                self.save_config_path.unlink(missing_ok=True)
            else:
                self.save_config_path.parent.mkdir(parents=True, exist_ok=True)
                temporary = None
                try:
                    with tempfile.NamedTemporaryFile(dir=self.save_config_path.parent, suffix='.tmp', delete=False, mode='w', encoding='utf-8') as stream:
                        temporary = Path(stream.name)
                        json.dump({'save_dir': str(resolved)}, stream, ensure_ascii=False)
                        stream.flush()
                        os.fsync(stream.fileno())
                    os.replace(temporary, self.save_config_path)
                    temporary = None
                finally:
                    if temporary is not None:
                        temporary.unlink(missing_ok=True)
                self.custom_save_dir = resolved
            self.save_summary_cache.clear()
            return self.save_location_info()

    def runtime_items(self):
        with self.runtime_items_lock, ITEMS_FILE.open('rb') as stream:
            stat = os.fstat(stream.fileno())
            fingerprint = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            cached = self.runtime_items_cache
            if cached is not None and cached[0] == fingerprint:
                return cached[1]
            data = json.load(stream)
            if not isinstance(data, dict) or not isinstance(data.get('catalog', {}), dict):
                raise ValueError('道具数据格式无效')
            # The full catalog remains the source for exporters and migrations.
            catalog = data.get('catalog', {})
            for key in ('equipment_admission', 'item_capability_admission'):
                catalog.pop(key, None)
            raw = json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            response = (raw, f'"{hashlib.sha256(raw).hexdigest()}"')
            self.runtime_items_cache = (fingerprint, response)
            return response


def stop_on_stdin_close(server):
    sys.stdin.buffer.read()
    server.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8767)
    parser.add_argument('--save-dir', type=Path, help='独立验收存档目录；默认使用 remake/saves')
    parser.add_argument('--save-config', type=Path, help='自定义存档位置配置文件')
    parser.add_argument('--exit-on-stdin-close', action='store_true', help='启动器关闭输入管道时停止服务')
    args = parser.parse_args()
    server = RuntimeServer(('127.0.0.1', args.port), RuntimeHandler, save_dir=args.save_dir, save_config=args.save_config)
    try:
        server.runtime_items()
    except (OSError, ValueError):
        # The runtime endpoint reports missing or invalid data when requested.
        pass
    if args.exit_on_stdin_close:
        threading.Thread(target=stop_on_stdin_close, args=(server,), daemon=True).start()
    print(f'Seventh Seal runtime: http://127.0.0.1:{server.server_port}/', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
