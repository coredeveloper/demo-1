#!/usr/bin/env node
/*
 * Builds the Teams app package from teams/ with the ID of the bot.
 *
 *   BOT_CLIENT_ID=<id> node scripts/teams-package.mjs <folder outside the repository>
 *
 * The repository is public, so the ID is never printed and the package is
 * never written into a repository.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync } from "node:zlib";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The path without links, also when its last folders do not exist yet. */
function realPath(target) {
  return existsSync(target) ? realpathSync(target) : path.join(realPath(path.dirname(target)), path.basename(target));
}

function insideRepository(folder) {
  const root = realpathSync(ROOT);
  for (let current = folder; ; current = path.dirname(current)) {
    if (path.relative(root, current) === "" || existsSync(path.join(current, ".git"))) return true;
    if (current === path.dirname(current)) return false;
  }
}

/** A zip file with a fixed date, so that the same input gives the same file. */
function zip(files) {
  const DATE_1980 = 0x21;
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const [name, content] of files) {
    const packed = deflateRawSync(content);
    const nameBytes = Buffer.from(name, "utf8");
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version 2.0
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(DATE_1980, 8);
    common.writeUInt32LE(crc32(content), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(content.length, 18);
    common.writeUInt16LE(nameBytes.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), common, nameBytes, packed]);
    const position = Buffer.alloc(14);
    position.writeUInt32LE(offset, 10);
    entries.push(Buffer.concat([Buffer.from("PK\x01\x02\x14\x00", "latin1"), common, position, nameBytes]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(entries.length, 4);
  end.writeUInt16LE(entries.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return Buffer.concat([...locals, directory, Buffer.from("PK\x05\x06", "latin1"), end]);
}

function main() {
  const [target, ...more] = process.argv.slice(2);
  if (!target || more.length > 0) throw new Error("Give one folder outside the repository.");
  const botId = (process.env.BOT_CLIENT_ID ?? "").trim();
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(botId) || /^[0-]+$/.test(botId)) {
    throw new Error("BOT_CLIENT_ID does not contain the ID of the bot.");
  }
  const folder = realPath(path.resolve(target));
  if (insideRepository(folder)) throw new Error("The folder is inside a repository. Give one outside.");

  const source = (name) => readFileSync(path.join(ROOT, "teams", name));
  const manifest = source("manifest.template.json").toString("utf8").replaceAll("{{BOT_ID}}", botId);
  JSON.parse(manifest);
  const file = path.join(folder, "pruitthealth-teams.zip");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    file,
    zip([
      ["manifest.json", Buffer.from(manifest, "utf8")],
      ["color.png", source("color.png")],
      ["outline.png", source("outline.png")],
    ]),
  );
  console.log(`Written: ${file}`);
}

try {
  main();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
