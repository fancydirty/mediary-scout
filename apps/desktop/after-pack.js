const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { assets } = require("./scripts/prepare-mpv.cjs");
const { verifyCinema } = require("./scripts/verify-cinema.cjs");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

function isBuildInput(name) {
  return /\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx|gypi?|mk|o|a|pdb)$/i.test(name) ||
    /^(?:makefile|cmakelists\.txt|readme(?:\..*)?|changelog(?:\..*)?)$/i.test(name) ||
    /\.(?:test|spec)\.[cm]?js$/i.test(name);
}

const ARCH_NAMES = { 0: "ia32", 1: "x64", 2: "armv7l", 3: "arm64", 4: "universal" };
function resolveArch(arch) {
  if (typeof arch === "string" && arch) return arch;
  return ARCH_NAMES[arch] ?? process.arch;
}
exports.resolveArch = resolveArch;

// Trim the copied server only, before signing. Turbopack aliases can be real
// directories on Windows. Never follow a symlink back into the build machine.
function trimStandalone(root, platform, arch) {
  const target = platform + "-" + arch;
  const foreignLibrary = platform === "darwin" ? /\.(?:dll|so(?:\.\d+)*)$/i : /\.(?:dylib|so(?:\.\d+)*)$/i;
  // Only the opt-in Scalar/Swagger documentation layers import these embedded
  // UIs. OpenTunnel uses HttpApiClient and the API schemas.
  const apiDocs = path.join(root, "node_modules/effect/dist/http-api/internal");
  function visit(dir, inModules = false) {
    const dirName = path.basename(dir);
    const hasNativeDeps = dirName === "better-sqlite3" || /^better-sqlite3-/.test(dirName) ||
      fs.existsSync(path.join(dir, "binding.gyp"));
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      const file = path.join(dir, name);
      if (entry.isDirectory()) {
        const sharp = dirName === "@img" && /^sharp-(?:libvips-)?(.+)$/.exec(name);
        const foreign = (sharp && sharp[1] !== target) || (dirName === "prebuilds" && name !== target);
        const isNativeDeps = name.toLowerCase() === "deps" && hasNativeDeps;
        if (inModules && (foreign || isNativeDeps || /^(?:tests?|__tests__|benchmarks?|docs?|examples?)$/i.test(name))) {
          fs.rmSync(file, { recursive: true });
        } else visit(file, inModules || name === "node_modules");
        continue;
      }
      const docs = dir === apiDocs && /^httpApi(?:Scalar|Swagger)\.js$/.test(name);
      if (/\.(?:nft\.json|map|d\.[cm]?ts)$/i.test(name) || docs || (inModules && (isBuildInput(name) || foreignLibrary.test(name)))) {
        fs.unlinkSync(file);
      }
    }
  }
  visit(root);
  for (const file of ["apps/web/server.js", "node_modules/better-sqlite3/build/Release/better_sqlite3.node"]) {
    if (!fs.statSync(path.join(root, file)).size) throw new Error("Empty standalone runtime file: " + file);
  }
}
exports.trimStandalone = trimStandalone;

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName;
  const productName = context.packager.appInfo.productFilename;
  const electronBinary = platform === "darwin"
    ? `${context.appOutDir}/${productName}.app/Contents/MacOS/${productName}`
    : `${context.appOutDir}/${productName}.exe`;

  const resources = platform === "darwin"
    ? path.join(context.appOutDir, productName + ".app", "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  const arch = resolveArch(context.arch);
  const target = assets[platform + "-" + arch];
  if (!target) throw new Error("Unsupported desktop target: " + platform + "-" + arch);
  trimStandalone(path.join(resources, "app"), platform, arch);
  verifyCinema(path.join(resources, "cinema"));
  // electron-builder strips .gitkeep even under extraResources. Two of those
  // files are part of the macOS signature, so preserve the upstream tree.
  const bin = path.join(resources, "bin");
  const staged = path.join(__dirname, ".player", "bin");
  if (platform === "darwin") {
    // ditto also keeps the CodeDirectory extended attributes on these files.
    execFileSync("/usr/bin/ditto", [staged, bin]);
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", path.join(bin, "mpv.app")]);
  } else {
    fs.copyFileSync(path.join(staged, target.binary), path.join(bin, target.binary));
  }
  fs.accessSync(path.join(resources, "bin", target.binary), fs.constants.X_OK);
  fs.accessSync(path.join(resources, "bin", "notices", "LICENSE.GPL"));

  // On macOS, @electron/fuses patches the shared Electron Framework binary used by both
  // the main app executable and the LSUIElement Helper spawned for the Next.js server.
  await flipFuses(electronBinary, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  // Flipping the fuses invalidates arm64's linker signature. A local, unsigned
  // smoke build needs only this framework re-sealed. Never deep-sign mpv.
  if (platform === "darwin" && arch === "arm64" && process.env.CSC_IDENTITY_AUTO_DISCOVERY === "false") {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none",
      path.join(resources, "..", "Frameworks", "Electron Framework.framework")]);
  }
};
