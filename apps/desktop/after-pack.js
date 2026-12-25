const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { assets } = require("./scripts/prepare-mpv.cjs");
const { verifyCinema } = require("./scripts/verify-cinema.cjs");
const { flipFuses, FuseVersion, FuseV1Options } = require("@electron/fuses");

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName;
  const productName = context.packager.appInfo.productFilename;
  const electronBinary = platform === "darwin"
    ? `${context.appOutDir}/${productName}.app/Contents/MacOS/${productName}`
    : `${context.appOutDir}/${productName}.exe`;

  const resources = platform === "darwin"
    ? path.join(context.appOutDir, productName + ".app", "Contents", "Resources")
    : path.join(context.appOutDir, "resources");
  const target = assets[platform + "-" + process.arch];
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
};
