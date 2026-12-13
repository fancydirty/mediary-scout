// Stage the official mpv release before electron-builder copies extraResources.
// A missing or changed archive must fail the build, never ship a playerless app.
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const version = "v0.42.0";
const assets = {
  "darwin-arm64": {
    file: "mpv-v0.42.0-macos-15-arm.zip",
    sha256: "be1b8d2445e6880860869c080b8710dee189721f1fa4689840db6a2c10d7be69",
    binary: "mpv.app/Contents/MacOS/mpv",
  },
  "win32-x64": {
    file: "mpv-v0.42.0-x86_64-w64-mingw32-full.zip",
    sha256: "c7d4ff6a67dd33659f71d81efa56335fea2213c7522fd67235f3abf0d9ea1dbd",
    binary: "mpv.exe",
  },
};
const cache = path.resolve(__dirname, "..", ".player");

function prepare(target, dir = cache) {
  const asset = assets[target];
  if (!asset) throw new Error("Unsupported mpv build target: " + target);
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, asset.file);
  const bin = path.join(dir, "bin");
  const url = "https://github.com/mpv-player/mpv/releases/download/" + version + "/" + asset.file;
  if (!fs.existsSync(zip)) {
    const tmp = zip + ".part";
    execFileSync("curl", ["-fsSL", "--proto", "=https", "--retry", "3", "--max-time", "240", "-o", tmp, url], { stdio: "inherit" });
    fs.renameSync(tmp, zip);
  }
  const hash = createHash("sha256").update(fs.readFileSync(zip)).digest("hex");
  if (hash !== asset.sha256) {
    fs.unlinkSync(zip);
    throw new Error("SHA-256 mismatch for " + asset.file);
  }
  // bsdtar ships with macOS and Windows and reads both zip and tar.gz.
  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  fs.rmSync(bin, { recursive: true, force: true });
  fs.mkdirSync(bin);
  if (target === "darwin-arm64") {
    execFileSync(tar, ["-xf", zip, "-C", dir, "mpv.tar.gz"]);
    execFileSync(tar, ["-xzf", path.join(dir, "mpv.tar.gz"), "-C", bin, "mpv.app"]);
    fs.unlinkSync(path.join(dir, "mpv.tar.gz"));
  } else {
    execFileSync(tar, ["-xf", zip, "-C", bin, "mpv.exe"]);
  }
  const player = path.join(bin, asset.binary);
  fs.accessSync(player, fs.constants.X_OK);
  console.log("Verified mpv " + version + " for " + target);
  return player;
}

module.exports = { prepare, assets };
if (require.main === module) prepare(process.platform + "-" + process.arch);
