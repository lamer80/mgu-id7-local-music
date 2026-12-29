#!/usr/bin/env python3
# Builds tested, pinned sources with the OAP SDK that MGU Store provides locally.
import hashlib
import json
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
SOURCES = {
    '0.4.0': ('local-music-source-0.4.0.zip', '90826bb09d97e28101bf902160d499ca5c4fac487142f23578332bff4bbaf554'),
    '0.3.1': ('local-music-source-0.3.1.zip', '50e76c7cd5ee6a7d443bd2de061d2e7123f54d44b6dba974179adc649204a855'),
    '0.3.0': ('local-music-source-0.3.0.zip', 'a8471bf7747dc54d8bf7d82c2d4ce9ccc8e435695fb56c21d60285f35453bf34'),
    '0.2.4': ('local-music-source-0.2.4.zip', 'dbba6e30d3880cbe05694310805fcb2c80b0c83c4218d55b22557c238a8f1f64'),
    '0.2.2': ('local-music-source.zip', '8d78869990c778f0dbc0f971b304fe865d3bb530355fb38f397162fd96497cf4'),
    '0.2.3': ('local-music-source-0.2.3.zip', 'dfa81422185217df40856bd915afe5cf2fbb516fc425a93936d575e59b5e148a'),
}

def main():
    if len(sys.argv) != 3:
        raise SystemExit('Expected id and version')
    ident, version = sys.argv[1:]
    if not re.fullmatch(r'local_music[0-9]*', ident) or version not in SOURCES:
        raise SystemExit('Unexpected application or version')
    sdk = ROOT / 'oap-sdk'
    sdk_files = ('index.js', 'package.json')
    if not all((sdk / n).is_file() for n in sdk_files):
        raise SystemExit('BMW OAP SDK not supplied by MGU Store')
    filename, digest = SOURCES[version]
    source = ROOT / filename
    if source.stat().st_size > 8 * 2**20 or hashlib.sha256(source.read_bytes()).hexdigest() != digest:
        raise SystemExit('Source archive integrity check failed')
    with tempfile.TemporaryDirectory(prefix='music-build-', dir=str(ROOT)) as scratch:
        project = Path(scratch)
        with ZipFile(source) as archive:
            members = archive.infolist()
            if len(members) > 256 or sum(i.file_size for i in members) > 12 * 2**20:
                raise SystemExit('Source archive exceeds build bounds')
            paths = set()
            for item in members:
                p = Path(item.filename)
                if (p.is_absolute() or '..' in p.parts or '\\' in item.filename or p in paths
                        or stat.S_ISLNK(item.external_attr >> 16)):
                    raise SystemExit('Unexpected path in source archive')
                paths.add(p)
            archive.extractall(project)
        if ident != 'local_music':
            original = project / 'apps' / 'local_music'
            renamed = original.rename(project / 'apps' / ident)
            manifest = renamed / 'app.json'
            spec = json.loads(manifest.read_text(encoding='utf-8'))
            spec['id'] = ident
            manifest.write_text(json.dumps(spec, ensure_ascii=False), encoding='utf-8')
        local_sdk = project / 'oap-sdk'
        local_sdk.mkdir()
        for name in sdk_files:
            shutil.copyfile(sdk / name, local_sdk / name)
        subprocess.run([sys.executable, 'kit/tools/build.py', ident], cwd=str(project), check=True)
        output = ROOT / 'dist'
        output.mkdir(exist_ok=True)
        name = f'{ident}@{version}.tgz'
        shutil.move(str(project / 'dist' / name), str(output / name))

if __name__ == '__main__':
    main()
