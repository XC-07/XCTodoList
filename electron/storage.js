"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// 同目录临时文件 + fsync + rename：失败时原文件保持不动，不退回非原子直写。
function atomicWriteSync(filePath, content) {
  const target = path.resolve(filePath);
  const directory = path.dirname(target);
  const temporary = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${crypto.randomUUID()}.tmp`
  );
  fs.mkdirSync(directory, { recursive: true });

  let fd = null;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, String(content), "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temporary, target);
    return true;
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(temporary, { force: true }); } catch {}
    throw error;
  }
}

module.exports = { atomicWriteSync };
