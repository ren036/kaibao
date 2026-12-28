"""Verify the assembled APK against this checkout, including all native ABIs."""
from pathlib import Path
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as apk:
    if apk.testzip() is not None:
        raise ValueError("Bad APK CRC")
    for abi, machine in [('arm64-v8a', 183), ('armeabi-v7a', 40), ('x86_64', 62)]:
        lib = apk.read(f'lib/{abi}/libkaibao.so')
        if (lib[:4] != b'\x7fELF' or int.from_bytes(lib[18:20], 'little') != machine or
                b'Java_com_ren036_kaibao_Stream_extract' not in lib):
            raise ValueError(f'Bad JNI library: {abi}')
    for path in Path('www').rglob('*'):
        if path.is_file() and apk.read('assets/public/' + path.relative_to('www').as_posix()) != path.read_bytes():
            raise ValueError(f'Packaged asset differs: {path}')
    required = {b'Lcom/ren036/kaibao/KaibaoFiles;', b'Lcom/ren036/kaibao/VideoDialog;',
                b'Landroidx/media3/exoplayer/ExoPlayer;', b'Landroidx/media3/ui/PlayerView;'}
    for name in apk.namelist():
        if name.startswith('classes') and name.endswith('.dex'):
            dex = apk.read(name)
            required = {symbol for symbol in required if symbol not in dex}
    if required:
        raise ValueError(f'Missing Android components: {required}')
    print('APK contents, native libraries and WebView resources verified')
