import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const [exePath, icoPath, productName = '第七封印', version = '1.0.0'] = process.argv.slice(2);
if (!exePath || !icoPath) {
  console.error('Usage: node patch_win_exe.mjs <exePath> <icoPath> [productName] [version]');
  process.exit(2);
}

const runtimeDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reseditPath = path.join(runtimeDir, '.cache/release_tools/node_modules/resedit/dist/index.js');
if (!fs.existsSync(reseditPath)) {
  console.error(`Missing resedit at ${reseditPath}. Run: npm install --prefix remake/runtime/.cache/release_tools resedit`);
  process.exit(1);
}

const ResEdit = await import(pathToFileURL(reseditPath).href);
const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), {ignoreCert: true});
const res = ResEdit.NtExecutableResource.from(exe);

const existingIcons = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
const iconGroupId = existingIcons[0]?.id ?? 1;
const iconLang = existingIcons[0]?.lang ?? 1033;
const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
  res.entries,
  iconGroupId,
  iconLang,
  iconFile.icons.map(item => item.data),
);

const versionInfos = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
if (versionInfos.length > 0) {
  const vi = versionInfos[0];
  const parts = version.split('.').map(n => Number(n) || 0);
  while (parts.length < 4) parts.push(0);
  vi.setFileVersion(parts[0], parts[1], parts[2], parts[3], iconLang);
  vi.setProductVersion(parts[0], parts[1], parts[2], parts[3], iconLang);
  for (const lang of vi.getAllLanguagesForStringValues()) {
    vi.setStringValues(lang, {
      ProductName: productName,
      FileDescription: productName,
      InternalName: productName,
      OriginalFilename: `${productName}.exe`,
      FileVersion: version,
      ProductVersion: version,
    });
  }
  vi.outputToResourceEntries(res.entries);
}

res.outputResource(exe);
fs.writeFileSync(exePath, Buffer.from(exe.generate()));
