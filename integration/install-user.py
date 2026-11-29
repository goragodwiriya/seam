#!/usr/bin/env python3
"""Install the built Seam executable and file-manager actions for this account."""
import os
from pathlib import Path
import shlex
import shutil
from tempfile import NamedTemporaryFile

source = Path(__file__).resolve().parent
data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
binary = data / "seam/bin/seam"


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
