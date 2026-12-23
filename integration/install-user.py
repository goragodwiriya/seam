#!/usr/bin/env python3
"""Install the built Seam executable and file-manager actions for this account.

With --uninstall, remove them again. Use that after installing the Debian package:
the file managers read actions from both places and would show every item twice.
"""
import os
from pathlib import Path
import shlex
import shutil
import sys
from tempfile import NamedTemporaryFile

source = Path(__file__).resolve().parent
data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
binary = data / "seam/bin/seam"
# The Debian package's copy of the first action; its presence means a system install.
system_action = Path("/usr/share/nemo/actions/seam-1.nemo_action")
installed = [
    binary,
    binary.with_name("seam-select"),
    *(data / "nemo/actions" / action.name for action in source.glob("*.nemo_action")),
    # Written by seam-select "mark"; it points at this account's helper.
    data / "nemo/actions/seam-with-original.nemo_action",
    data / "nautilus-python/extensions/seam_compare.py",
    data / "icons/hicolor/128x128/apps/seam.png",
    data / "applications/seam.desktop",
]


def install(target, content, mode):
    target.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        try:
            if isinstance(content, Path):
                with content.open("rb") as stream:
                    shutil.copyfileobj(stream, tmp)
            else:
                tmp.write(content.encode())
            tmp.flush()
            os.fchmod(tmp.fileno(), mode)
            os.replace(tmp.name, target)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


if sys.argv[1:] == ["--uninstall"]:
    removed = [path for path in installed if path.is_file() or path.is_symlink()]
    for path in removed:
        path.unlink()
        print(f"Removed {path}")
    for folder in (binary.parent, binary.parent.parent):
        try:
            folder.rmdir()
        except OSError:
            pass
    print("Nothing to remove" if not removed else "Seam is no longer installed for this account")
    sys.exit(0)
if sys.argv[1:]:
    sys.exit("Usage: install-user.py [--uninstall]")
if system_action.exists():
    sys.exit(
        "The Seam package is installed system-wide, so its menu items would appear twice.\n"
        "Remove the package first, or run this script with --uninstall to keep only the package."
    )

install(binary, source.parent / "release/seam", 0o755)
selector = binary.with_name("seam-select")
helper = (source / "seam-select").read_text().replace('"/usr/bin/seam"', repr(str(binary)))
install(selector, helper, 0o755)
for action in source.glob("*.nemo_action"):
    command = shlex.quote(str(binary)).replace("%", "%%")
    action_text = action.read_text().replace("/usr/bin/seam", command)
    action_text = action_text.replace("/usr/lib/seam/seam-select", shlex.quote(str(selector)).replace("%", "%%"))
    install(data / "nemo/actions" / action.name, action_text, 0o644)
provider = (source / "seam_compare.py").read_text().replace('"/usr/bin/seam"', repr(str(binary)))
install(data / "nautilus-python/extensions/seam_compare.py", provider, 0o644)
# A menu entry and icon, so docks and window lists match the "seam" window class to an icon.
install(data / "icons/hicolor/128x128/apps/seam.png", source.parent / "src-tauri/icons/128x128.png", 0o644)
# Desktop entry quoting: escape inside double quotes, then escape backslashes again as a string value.
quoted = '"' + "".join("\\" + c if c in '"`$\\' else c for c in str(binary)) + '"'
quoted = quoted.replace("\\", "\\\\").replace("%", "%%")
entry = (source.parent / "src-tauri/seam.desktop").read_text()
entry = entry.replace("Exec=seam %F", "Exec=" + quoted + " %F")
install(data / "applications/seam.desktop", entry, 0o644)
print(f"Installed Seam, its menu entry and context actions under {data}")
