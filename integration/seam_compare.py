"""Seam context actions for GNOME Files 43+."""
import os
import stat
import subprocess

from gi.repository import GLib, GObject, Nautilus

EXECUTABLE = "/usr/bin/seam"


class SeamCompare(GObject.GObject, Nautilus.MenuProvider):
    original = None

    def remember(self, item, path):
        self.original = path
        self.emit("items-updated")

    def get_file_items(self, files):
        if len(files) not in (1, 2):
            return []
        paths = [f.get_location().get_path() for f in files]
        if not all(paths):
            return []
        thai = any(lang.startswith("th") for lang in GLib.get_language_names())
        if len(paths) == 2:
            item = Nautilus.MenuItem(name="Seam::pair", label="เปรียบเทียบรายการที่เลือกด้วย Seam" if thai else "Compare selected items with Seam")
            item.connect("activate", lambda _: subprocess.Popen([EXECUTABLE, "--", *paths]))
            return [item]
        path = paths[0]
        mark = Nautilus.MenuItem(name="Seam::mark", label="เปรียบเทียบด้วย Seam" if thai else "Compare with Seam")
        mark.connect("activate", self.remember, path)
        original = self.original
        if original is None:
            return [mark]
        try:
            a, b = os.stat(original), os.stat(path)
        except OSError:
            return [mark]
        if stat.S_IFMT(a.st_mode) != stat.S_IFMT(b.st_mode) or os.path.samestat(a, b) or not (stat.S_ISREG(a.st_mode) or stat.S_ISDIR(a.st_mode)):
            return [mark]
        name = (os.path.basename(original) or "/").replace("_", "__")
        pair = Nautilus.MenuItem(name="Seam::remembered", label=("เปรียบเทียบกับ" if thai else "Compare with") + f" “{name}” (Seam)")
        pair.connect("activate", lambda _: subprocess.Popen([EXECUTABLE, "--", original, path]))
        return [mark, pair]
