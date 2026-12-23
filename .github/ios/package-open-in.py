"""Package a second unsigned IPA without the App Group share extension."""

import plistlib
import sys
from copy import copy
from zipfile import ZipFile

APP = "Payload/App.app/"
SHARE = APP + "PlugIns/KaibaoShare.appex/"


def package(full_path, output_path):
    with ZipFile(full_path) as full:
        names = set(full.namelist())
        if len(names) != len(full.infolist()):
            raise ValueError("Duplicate entries in full IPA")
        if APP + "_CodeSignature/CodeResources" in names or APP + "embedded.mobileprovision" in names:
            raise ValueError("Expected an unsigned IPA")
        required = {APP + "App", APP + "public/version.js", SHARE + "Info.plist", SHARE + "KaibaoShare"}
        if not required <= names:
            raise ValueError(f"Missing full IPA entries: {required - names}")
        info = plistlib.loads(full.read(APP + "Info.plist"))
        if not any("public.data" in item.get("LSItemContentTypes", [])
                   for item in info.get("CFBundleDocumentTypes", [])):
            raise ValueError("Missing Open In document handler")

        # Keep any other extensions, as well as Unix executable permissions.
        keep = {name for name in names if not name.startswith(SHARE)}
        plugins = APP + "PlugIns/"
        if not any(name.startswith(plugins) and name != plugins for name in keep):
            keep.discard(plugins)
        with ZipFile(output_path, "x") as output:
            for entry in full.infolist():
                if entry.filename in keep:
                    output.writestr(copy(entry), full.read(entry))

        with ZipFile(output_path) as result:
            if set(result.namelist()) != keep:
                raise ValueError("Unexpected Open In IPA contents")
            for name in keep:
                if (result.getinfo(name).external_attr != full.getinfo(name).external_attr
                        or result.read(name) != full.read(name)):
                    raise ValueError(f"Entry changed during packaging: {name}")


if __name__ == "__main__":
    package(*sys.argv[1:])
