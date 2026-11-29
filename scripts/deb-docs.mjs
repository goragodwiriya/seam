// Compresses the Debian changelog and man page before Tauri bundles the .deb.
// Runs as the build's beforeBundleCommand; outputs are git-ignored.
import fs from "node:fs";
import zlib from "node:zlib";

const dir = new URL("../src-tauri/debian/", import.meta.url).pathname;
for (const name of ["changelog", "seam.1"]) {
  const gz = zlib.gzipSync(fs.readFileSync(dir + name), { level: 9 });
  // Clear the gzip timestamp so builds are reproducible (like gzip -n).
  gz.writeUInt32LE(0, 4);
  fs.writeFileSync(dir + name + ".gz", gz);
}
