const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");

function verifyCinema(root = path.join(__dirname, "..", "resources", "cinema")) {
  const lua = readFileSync(path.join(root, "mediary-osc.lua"), "utf8");
  if (!lua.includes("mediary.osc.ready") || !lua.includes('mp.create_osd_overlay("ass-events")')) {
    throw new Error("Missing Mediary Cinema OSC entry point");
  }
  const font = readFileSync(path.join(root, "fonts", "Geist-Regular.ttf"));
  if (createHash("sha256").update(font).digest("hex") !== "bde046ddd9f20be35b0bd56cc79eb752b967fb6661a3fe76cb067bb09f871d76" ||
      !readFileSync(path.join(root, "Geist-OFL.txt"), "utf8").includes("SIL OPEN FONT LICENSE")) {
    throw new Error("Missing or unverified Cinema font or redistribution notice");
  }
}

module.exports = { verifyCinema };
if (require.main === module) verifyCinema();
