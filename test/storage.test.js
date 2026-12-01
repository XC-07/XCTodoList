"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteSync } = require("../electron/storage.js");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "todolist-storage-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("原子写创建文件并完整替换旧内容", (t) => {
  const root = temporaryDirectory(t);
  const target = path.join(root, "nested", "data.json");
  assert.equal(atomicWriteSync(target, '{"value":1}'), true);
  assert.equal(atomicWriteSync(target, '{"value":2}'), true);
  assert.equal(fs.readFileSync(target, "utf8"), '{"value":2}');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ["data.json"]);
});

test("rename 失败时抛出错误、保留旧文件并清理临时文件", (t) => {
  const root = temporaryDirectory(t);
  const target = path.join(root, "data.json");
  fs.writeFileSync(target, "original");
  t.mock.method(fs, "renameSync", () => {
    const error = new Error("simulated rename failure");
    error.code = "EACCES";
    throw error;
  });
  assert.throws(() => atomicWriteSync(target, "replacement"), /simulated rename failure/);
  assert.equal(fs.readFileSync(target, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(root), ["data.json"]);
});
