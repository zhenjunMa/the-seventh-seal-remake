"""用现有运行数据、原版素材和高清素材组装 macOS arm64 / Windows x64 试玩包。"""

import argparse
import hashlib
from html import escape
from io import BytesIO
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys
import sysconfig
import tempfile
from urllib.request import urlopen
import zipfile

from PIL import Image

_TOOLS_DIR = str(Path(__file__).resolve().parent)
if _TOOLS_DIR not in sys.path:
    sys.path.insert(0, _TOOLS_DIR)

from export_game_font import publish_font
from release_hd_assets import build_hd_assets, build_original_packs


RUNTIME = Path(__file__).resolve().parents[1]
PROJECT = RUNTIME.parents[1]
WEB = RUNTIME / 'web'
LAUNCHER = RUNTIME / 'launcher'
ELECTRON_VERSION = '45.6.1'
ELECTRON_ZIP = f'electron-v{ELECTRON_VERSION}-darwin-arm64.zip'
ELECTRON_SHA256 = 'dc75a922132e76691ab5fbbbd35c57faf0f584752ceb047cdb1cd207b3711eec'
ELECTRON_WIN_ZIP = f'electron-v{ELECTRON_VERSION}-win32-x64.zip'
ELECTRON_WIN_SHA256 = 'e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d'
WIN_PYTHON_ZIP = 'python-3.12.9-embed-amd64.zip'
WIN_PYTHON_URL = f'https://www.python.org/ftp/python/3.12.9/{WIN_PYTHON_ZIP}'
WIN_PYTHON_SHA256 = '615861fb801e8b04c847598db4e1e46e4b046295017caa37cb5486dde72b5865'
WIN_PILLOW_WHL = 'pillow-12.3.0-cp312-cp312-win_amd64.whl'
WIN_PILLOW_URL = (
    'https://files.pythonhosted.org/packages/45/89/'
    'da2f7971a317f83d807fdd4065c0af40208e59e692cc43d315a71a0e96d1/' + WIN_PILLOW_WHL
)
WIN_PILLOW_SHA256 = 'a2b55dd6b2a4c4b7d87ffa56bdb33fdc5fdb9a462173861a7bc097f17d91cb09'
APP_NAME = '第七封印'
BUNDLE_ID = 'com.seventhseal.remake'
PYTHON_VERSION = '3.12'
RUNTIME_FILES = ('serve.py', 'native_save.py', 'tools/source/__init__.py',
                 'tools/source/save_format.py', 'tools/source/read_inventory.py')
CATALOGS = ('assets/image_catalog.json', 'assets/startup_image_catalog.json', 'assets/battle_index.json')
ICON_FILE = 'SeventhSealInstaller.icns'
WIN_ICON_FILE = 'SeventhSeal.ico'
DEFAULT_ICON = WEB / 'desktop-icon.png'
DEFAULT_VOLUME_SIZE = '1800m'
RELEASE_DOCS = ('版权说明.txt', '变更日志.txt')
INSTALLER = PROJECT / '第七封印简体中文版.exe'
INSTALLER_ICON_OFFSET = 39_088
INSTALLER_ICON_BYTES = 118_570
INSTALLER_ICON_SHA256 = 'a8425e7196f2185a9af7fd131988c02a522e8cd937f77369a2187aedd078d29d'


def find_command(*names, extra_paths=()):
    for name in names:
        found = shutil.which(name)
        if found:
            return found
    for candidate in extra_paths:
        path = Path(candidate)
        if path.is_file():
            return str(path)
    return None


def find_7z():
    extra = ()
    if sys.platform == 'win32':
        extra = (r'C:\Program Files\7-Zip\7z.exe', r'C:\Program Files (x86)\7-Zip\7z.exe')
    tool = find_command('7zz', '7z', extra_paths=extra)
    if not tool:
        raise ValueError('未找到 7z / 7zz 压缩工具，请先安装 7-Zip（macOS 可用 brew install 7zip）。')
    return tool


def verify_inputs(target='mac'):
    if target == 'mac':
        if (platform.system(), platform.machine()) != ('Darwin', 'arm64'):
            raise ValueError('打包 macOS 版本请在 Apple Silicon Mac 上运行。')
        if sys.version_info[:2] != (3, 12):
            raise ValueError('打包 macOS 版本请使用装有 Pillow 的 arm64 Python 3.12 环境。')
    else:
        if sys.version_info < (3, 11):
            raise ValueError('打包 Windows 版本需要 Python 3.11 及以上环境（并安装 Pillow）。')
        if not find_command('node') or not find_command('npm'):
            raise ValueError('打包 Windows 版本需要安装 Node.js（含 npm），用于写入 exe 图标和版本信息。')
    for name in RELEASE_DOCS:
        if not (PROJECT / name).is_file():
            raise ValueError(f'缺少发布文档 {name}。')
    for name in ('index.html', 'data/startup_media.json', 'data/startup_menu.json', 'data/items.json',
                 'data/opening_seed.json', 'vendor/phaser/phaser-3.90.0.min.js',
                 'assets/hd/manifest.json', 'assets/hd/animations/manifest.json', *CATALOGS):
        if not (WEB / name).is_file():
            raise ValueError(f'缺少运行文件 {name}，请先按 README 导出素材或从试玩包拷贝运行素材。')

    for name in CATALOGS:
        pages = json.loads((WEB / name).read_bytes())['pages']
        for page in pages:
            if page and not (WEB / page['path'].lstrip('/')).is_file():
                raise ValueError(f'{name} 引用的纹理页缺失：{page["path"]}，请重新导出素材。')

    minimap_index = WEB / 'content/minimaps/index.json'
    if minimap_index.is_file():
        regions = json.loads(minimap_index.read_bytes()).get('regions', {})
        for region in regions.values():
            image_rel = region.get('image')
            if image_rel and not (WEB / image_rel.lstrip('/')).is_file():
                raise ValueError(
                    f'小地图缩略图缺失：{image_rel}，请先运行 python remake/runtime/tools/export_minimaps.py。'
                )


def file_digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def cached_download(filename, url, expected_sha256):
    cache = RUNTIME / '.cache/release_runtimes'
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / filename
    if archive.is_file() and file_digest(archive) == expected_sha256:
        return archive

    print(f'下载 {filename} …', flush=True)
    with tempfile.TemporaryDirectory(dir=cache) as pending:
        downloaded = Path(pending) / filename
        with urlopen(url, timeout=180) as response, downloaded.open('wb') as output:
            shutil.copyfileobj(response, output)
        if file_digest(downloaded) != expected_sha256:
            raise ValueError(f'{filename} 校验失败。')
        downloaded.replace(archive)
    return archive


def electron_archive(target='mac'):
    if target == 'win':
        url = f'https://github.com/electron/electron/releases/download/v{ELECTRON_VERSION}/{ELECTRON_WIN_ZIP}'
        return cached_download(ELECTRON_WIN_ZIP, url, ELECTRON_WIN_SHA256)
    url = f'https://github.com/electron/electron/releases/download/v{ELECTRON_VERSION}/{ELECTRON_ZIP}'
    return cached_download(ELECTRON_ZIP, url, ELECTRON_SHA256)


def copy_python(target):
    base = Path(sys.base_prefix)
    filename = f'python{PYTHON_VERSION}'
    dylib = f'lib{filename}.dylib'
    executable = base / 'bin' / filename
    packages = Path(sysconfig.get_path('purelib'))
    pillow_info = next(packages.glob('pillow-*.dist-info'), None)
    if not (packages / 'PIL').is_dir() or pillow_info is None:
        raise ValueError('请在打包用的 Python 环境中安装 Pillow。')
    if not executable.is_file() or not (base / 'lib' / dylib).is_file():
        raise ValueError('请用可重定位的独立 Python 3.12，例如由 uv 管理的 Python。')

    libraries = subprocess.check_output(['otool', '-L', executable], text=True)
    if f'@executable_path/../lib/{dylib}' not in libraries:
        raise ValueError('当前 Python 依赖系统安装目录，请用 uv 管理的独立 Python 3.12。')

    (target / 'bin').mkdir(parents=True)
    (target / 'lib').mkdir()
    shutil.copy2(executable, target / 'bin' / filename)
    shutil.copy2(base / 'lib' / dylib, target / 'lib' / dylib)
    stdlib = target / 'lib' / filename
    clean = shutil.ignore_patterns('__pycache__', 'site-packages', 'test')
    shutil.copytree(base / 'lib' / filename, stdlib, ignore=clean)
    site = stdlib / 'site-packages'
    shutil.copytree(packages / 'PIL', site / 'PIL', ignore=clean)
    shutil.copytree(pillow_info, site / pillow_info.name)

    subprocess.run([target / 'bin' / filename, '-I', '-B', '-c',
                    'from io import BytesIO; from PIL import Image; Image.new("RGB", (1, 1)).save(BytesIO(), "PNG")'],
                   cwd=target, check=True, timeout=20)


def copy_windows_python(target):
    python_zip = cached_download(WIN_PYTHON_ZIP, WIN_PYTHON_URL, WIN_PYTHON_SHA256)
    pillow_whl = cached_download(WIN_PILLOW_WHL, WIN_PILLOW_URL, WIN_PILLOW_SHA256)
    target.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(python_zip) as archive:
        archive.extractall(target)
    pth = target / f'python{PYTHON_VERSION.replace(".", "")}._pth'
    if not pth.is_file():
        raise ValueError(f'Windows 嵌入式 Python 缺少路径文件：{pth.name}')
    lines = [line.strip() for line in pth.read_text(encoding='utf-8').splitlines()
             if line.strip() and not line.strip().startswith('#')]
    if 'Lib/site-packages' not in lines:
        lines.append('Lib/site-packages')
    pth.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    site = target / 'Lib/site-packages'
    site.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(pillow_whl) as archive:
        archive.extractall(site)


def copy_game(target, metadata, *, custom_titlebar=True):
    for name in RUNTIME_FILES:
        output = target / name
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(RUNTIME / name, output)

    def ignore(directory, names):
        omitted = {'.DS_Store', '__pycache__', '.cache', 'saves'}
        path = Path(directory)
        if path == WEB:
            omitted.update(('tests', 'phaser-preview.html', 'desktop-icon.png'))
        if path == WEB / 'assets/fonts':
            omitted.update({'menu', 'dialogue', 'prologue'})
        if path == WEB / 'assets':
            omitted.update(('hd', 'image_packs', 'battle_packs'))
        return [name for name in names if name in omitted or name.endswith('.lock')]

    web = target / 'web'
    shutil.copytree(WEB, web, ignore=ignore)
    shutil.copy2(LAUNCHER / 'release.css', web / 'release.css')
    index = web / 'index.html'
    html = index.read_text(encoding='utf-8')
    if '<html lang="zh-CN">' not in html or '</head>' not in html or '<body>' not in html:
        raise ValueError('游戏入口格式有变化，无法设置发布模式。')
    title = escape(metadata['windowTitle'])
    height = metadata['titleBarHeight'] if custom_titlebar else 0
    html = html.replace('<html lang="zh-CN">',
                        f'<html lang="zh-CN" data-release="1" style="--desktop-titlebar-height:{height}px">', 1)
    html = re.sub(r'<title>[^<]*</title>', lambda _: f'<title>{title}</title>', html, count=1)
    html = html.replace('</head>', '<link rel="stylesheet" href="release.css"></head>', 1)
    if custom_titlebar:
        html = html.replace('<body>', '<body>\n  <header class="desktop-titlebar">'
                            f'<img src="desktop-icon.png" alt=""><span>{title}</span></header>', 1)
    index.write_text(html, encoding='utf-8')


def read_installer_icon(installer):
    # 简体版安装程序图标组 103 的资源 1 是 256×256 的真彩 PNG。
    with installer.open('rb') as stream:
        stream.seek(INSTALLER_ICON_OFFSET)
        png = stream.read(INSTALLER_ICON_BYTES)
    if hashlib.sha256(png).hexdigest() != INSTALLER_ICON_SHA256:
        raise ValueError(f'图标资源与已确认的简体版安装程序不一致：{installer}')
    with Image.open(BytesIO(png)) as image:
        return image.convert('RGBA')


def load_app_icon(icon_path=None, installer=None):
    if icon_path is not None:
        if not icon_path.is_file():
            raise ValueError(f'找不到指定的应用图标：{icon_path}')
        with Image.open(icon_path) as image:
            return image.convert('RGBA')
    if DEFAULT_ICON.is_file():
        with Image.open(DEFAULT_ICON) as image:
            return image.convert('RGBA')
    if installer is not None and installer.is_file():
        return read_installer_icon(installer)
    raise ValueError(f'缺少应用图标：请将 desktop-icon.png 放在 {DEFAULT_ICON}，或通过 --icon 指定图标文件。')


def build_app_icon(resources, source):
    sizes = (32, 64, 128, 256, 512, 1024)
    images = {side: source.resize((side, side), Image.Resampling.LANCZOS) for side in sizes}
    images[512].save(resources / 'runtime/web/desktop-icon.png')
    images[1024].save(resources / ICON_FILE, append_images=list(images.values()))


def build_win_icon(resources, source):
    source.resize((512, 512), Image.Resampling.LANCZOS).save(resources / 'runtime/web/desktop-icon.png')
    source.save(resources / WIN_ICON_FILE, format='ICO',
                sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])


def build_win(output_dir, icon_path=None, installer=None):
    verify_inputs('win')
    icon = load_app_icon(icon_path, installer)
    archive = electron_archive('win')
    output_dir.mkdir(parents=True, exist_ok=True)
    result = output_dir / APP_NAME
    if result.exists() or result.is_symlink():
        if result.is_symlink() or not (result / f'{APP_NAME}.exe').is_file():
            raise ValueError(f'输出路径已有其他文件：{result}')

    with tempfile.TemporaryDirectory(prefix='.seventh-seal-win-', dir=output_dir) as work:
        working = Path(work)
        bundle = working / APP_NAME
        bundle.mkdir()
        with zipfile.ZipFile(archive) as zf:
            zf.extractall(bundle)
        (bundle / 'electron.exe').rename(bundle / f'{APP_NAME}.exe')
        resources = bundle / 'resources'
        (resources / 'default_app.asar').unlink(missing_ok=True)
        app = resources / 'app'
        app.mkdir()
        for name in ('package.json', 'main.js', 'preload.js'):
            shutil.copy2(LAUNCHER / name, app / name)
        metadata = json.loads((LAUNCHER / 'package.json').read_bytes())

        print('组装 Windows 独立 Python 和原版画质游戏文件 …', flush=True)
        copy_windows_python(resources / 'python')
        publish_font()
        copy_game(resources / 'runtime', metadata, custom_titlebar=False)
        release_cache = RUNTIME / '.cache/release_assets'
        build_original_packs(WEB / 'assets', resources / 'runtime/web/assets',
                             [name.removeprefix('assets/') for name in CATALOGS], release_cache)
        build_hd_assets(WEB / 'assets/hd', resources / 'runtime/web/assets/hd', release_cache)
        build_win_icon(resources, icon)
        patch_script = RUNTIME / 'tools/patch_win_exe.mjs'
        resedit_entry = RUNTIME / '.cache/release_tools/node_modules/resedit/dist/index.js'
        npm_cmd = find_command('npm')
        node_cmd = find_command('node')
        if not resedit_entry.is_file():
            subprocess.run([npm_cmd, 'install', '--no-fund', '--no-audit', '--prefix',
                            str(RUNTIME / '.cache/release_tools'), 'resedit'], check=True)
        subprocess.run([node_cmd, str(patch_script), str(bundle / f'{APP_NAME}.exe'),
                        str(resources / WIN_ICON_FILE), APP_NAME, metadata['version']], check=True)
        licenses = resources / 'licenses'
        licenses.mkdir()
        shutil.copy2(PROJECT / 'LICENSE', licenses / 'SeventhSeal-MIT.txt')
        shutil.copy2(RUNTIME / 'builtin/fonts/LICENSE.txt', licenses / 'Fonts-OFL.txt')
        for license_file in bundle.glob('LICENSE*'):
            shutil.move(license_file, licenses / license_file.name)
        for doc in RELEASE_DOCS:
            shutil.copy2(PROJECT / doc, bundle / doc)

        backup = working / 'previous'
        if result.exists():
            result.rename(backup)
        try:
            bundle.rename(result)
        except OSError:
            if backup.exists():
                backup.rename(result)
            raise

    print(f'打包完成：{result}')
    return result


def build(output_dir, icon_path=None, installer=None):
    verify_inputs('mac')
    icon = load_app_icon(icon_path, installer)
    archive = electron_archive()
    output_dir.mkdir(parents=True, exist_ok=True)
    result = output_dir / f'{APP_NAME}.app'
    if result.exists() or result.is_symlink():
        info = result / 'Contents/Info.plist'
        if result.is_symlink() or not info.is_file() or plistlib.loads(info.read_bytes()).get('CFBundleIdentifier') != BUNDLE_ID:
            raise ValueError(f'输出路径已有其他文件：{result}')

    with tempfile.TemporaryDirectory(prefix='.seventh-seal-', dir=output_dir) as work:
        working = Path(work)
        subprocess.run(['ditto', '-x', '-k', archive, working], check=True)
        bundle = working / 'Electron.app'
        contents = bundle / 'Contents'
        info = contents / 'Info.plist'
        bundle_info = plistlib.loads(info.read_bytes())
        metadata = json.loads((LAUNCHER / 'package.json').read_bytes())
        version = metadata['version']
        bundle_info.update(CFBundleIdentifier=BUNDLE_ID, CFBundleName=APP_NAME, CFBundleDisplayName=APP_NAME,
                           CFBundleIconFile=ICON_FILE,
                           CFBundleShortVersionString=version, CFBundleVersion=version)
        info.write_bytes(plistlib.dumps(bundle_info))
        resources = contents / 'Resources'
        (resources / 'default_app.asar').unlink(missing_ok=True)
        app = resources / 'app'
        app.mkdir()
        for name in ('package.json', 'main.js', 'preload.js'):
            shutil.copy2(LAUNCHER / name, app / name)

        print('复制独立 Python 和原版画质游戏文件 …', flush=True)
        copy_python(resources / 'python')
        publish_font()
        copy_game(resources / 'runtime', metadata)
        release_cache = RUNTIME / '.cache/release_assets'
        build_original_packs(WEB / 'assets', resources / 'runtime/web/assets',
                             [name.removeprefix('assets/') for name in CATALOGS], release_cache)
        build_hd_assets(WEB / 'assets/hd', resources / 'runtime/web/assets/hd', release_cache)
        build_app_icon(resources, icon)
        licenses = resources / 'licenses'
        licenses.mkdir()
        shutil.copy2(PROJECT / 'LICENSE', licenses / 'SeventhSeal-MIT.txt')
        shutil.copy2(RUNTIME / 'builtin/fonts/LICENSE.txt', licenses / 'Fonts-OFL.txt')
        for license_file in working.glob('LICENSE*'):
            shutil.copy2(license_file, licenses)
        for doc in RELEASE_DOCS:
            shutil.copy2(PROJECT / doc, resources / doc)

        print('签名并校验本机试玩包 …', flush=True)
        subprocess.run(['codesign', '--force', '--deep', '--sign', '-', bundle], check=True)
        subprocess.run(['codesign', '--verify', '--deep', '--strict', bundle], check=True)
        # The Electron archive stamps its top-level .app directory with 1980.
        bundle.touch()
        backup = working / 'previous.app'
        if result.exists():
            result.rename(backup)
        try:
            bundle.rename(result)
        except OSError:
            if backup.exists():
                backup.rename(result)
            raise

    print(f'打包完成：{result}')
    return result


def resolve_release_version(explicit_version=None):
    if explicit_version:
        version = explicit_version.strip().lstrip('vV')
        if not version:
            raise ValueError('版本号不能为空。')
        return version
    metadata = json.loads((LAUNCHER / 'package.json').read_bytes())
    return metadata['version']


def remove_existing_archives(archive_path):
    archive_path.unlink(missing_ok=True)
    for part in archive_path.parent.glob(f'{archive_path.name}.*'):
        if re.fullmatch(r'\d{3}', part.suffix.lstrip('.')):
            part.unlink()


def create_7z_archive(source_name, archive_path, *, cwd, volume_size=DEFAULT_VOLUME_SIZE, store_only=False):
    tool = find_7z()
    remove_existing_archives(archive_path)
    command = [tool, 'a', '-t7z']
    if store_only:
        command.append('-mx=0')
    normalized_size = (volume_size or '').strip()
    if normalized_size and normalized_size.lower() not in ('0', 'none', 'off', 'false'):
        command.append(f'-v{normalized_size}')
    command.extend([str(archive_path), source_name])
    print(f'生成 7z 压缩包：{archive_path.name} …', flush=True)
    subprocess.run(command, cwd=cwd, check=True)
    parts = sorted(p for p in archive_path.parent.glob(f'{archive_path.name}.*')
                   if re.fullmatch(r'\d{3}', p.suffix.lstrip('.')))
    outputs = parts if parts else [archive_path]
    for path in outputs:
        print(f'归档完成：{path}')
    return outputs


def archive_mac(app_bundle, version, volume_size=DEFAULT_VOLUME_SIZE):
    output_dir = app_bundle.parent
    dmg_path = output_dir / f'SeventhSeal-v{version}-macos-arm64.dmg'
    dmg_path.unlink(missing_ok=True)
    print(f'生成 DMG 镜像：{dmg_path.name} …', flush=True)
    with tempfile.TemporaryDirectory(prefix='.seventh-seal-dmg-', dir=output_dir) as work:
        staging = Path(work)
        staged_app = staging / app_bundle.name
        app_bundle.rename(staged_app)
        try:
            os.symlink('/Applications', staging / 'Applications')
            subprocess.run(['hdiutil', 'create', '-volname', APP_NAME, '-srcfolder', str(staging),
                            '-ov', '-format', 'UDZO', str(dmg_path)], check=True)
        finally:
            if staged_app.exists() and not app_bundle.exists():
                staged_app.rename(app_bundle)
    print(f'DMG 完成：{dmg_path}')
    archive_path = output_dir / f'{dmg_path.name}.7z'
    return create_7z_archive(dmg_path.name, archive_path, cwd=output_dir,
                             volume_size=volume_size, store_only=True)


def archive_win(bundle_dir, version, volume_size=DEFAULT_VOLUME_SIZE):
    output_dir = bundle_dir.parent
    archive_path = output_dir / f'SeventhSeal-v{version}-win64.7z'
    return create_7z_archive(bundle_dir.name, archive_path, cwd=output_dir,
                             volume_size=volume_size, store_only=False)


def main():
    default_target = 'win' if sys.platform == 'win32' else 'mac'
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=('mac', 'win'), default=default_target,
                        help=f'打包目标平台，当前系统默认 {default_target}')
    parser.add_argument('--output-dir', type=Path, help='输出目录，默认 dist/mac 或 dist/win')
    parser.add_argument('--icon', type=Path, help='应用图标文件路径（默认读取 remake/runtime/web/desktop-icon.png）')
    parser.add_argument('--installer', type=Path, default=INSTALLER,
                        help='仅在缺少 desktop-icon.png 时兜底提取图标用的原版安装程序路径')
    parser.add_argument('--archive', action='store_true',
                        help='打包后继续生成发布归档（mac 生成 .dmg 与 .dmg.7z 分卷，win 生成 .7z 分卷）')
    parser.add_argument('--version', help='归档文件名使用的版本号，例如 1.1.0（默认读取 launcher/package.json）')
    parser.add_argument('--volume-size', default=DEFAULT_VOLUME_SIZE,
                        help=f'7z 分卷大小，默认 {DEFAULT_VOLUME_SIZE}；传 0 或 none 表示不分卷')
    parser.add_argument('--no-split', action='store_true',
                        help='归档时直接打成单个 .7z 文件，不分卷')
    args = parser.parse_args()
    output_dir = (args.output_dir or (PROJECT / 'dist' / args.target)).resolve()
    icon_path = args.icon.resolve() if args.icon else None
    installer_path = args.installer.resolve() if args.installer else None
    volume_size = None if args.no_split else args.volume_size
    try:
        if args.target == 'win':
            result = build_win(output_dir, icon_path, installer_path)
            if args.archive:
                archive_win(result, resolve_release_version(args.version), volume_size)
        else:
            result = build(output_dir, icon_path, installer_path)
            if args.archive:
                archive_mac(result, resolve_release_version(args.version), volume_size)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        parser.exit(1, f'打包失败：{error}\n')


if __name__ == '__main__':
    main()
