"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { createPreviewServer, resolvePreviewPath } = require("../server.js");

function temporaryDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "todolist-server-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("路径解析把根路由映射到 index.html 并允许正常子目录", () => {
  const root = temporaryDirectory(test);
  assert.equal(resolvePreviewPath("/", root), path.join(root, "index.html"));
  assert.equal(resolvePreviewPath("/assets/app.js?x=1", root), path.join(root, "assets", "app.js"));
});

test("路径边界拒绝直接、编码、双重编码和 Windows 形式穿越", () => {
  const root = temporaryDirectory(test);
  const attacks = [
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/%252e%252e%252fsecret.txt",
    "/..%2fsecret.txt",
    "/..%5csecret.txt",
    "/%00index.html",
    "/C:/Windows/win.ini",
  ];
  for (const attack of attacks) {
    assert.throws(() => resolvePreviewPath(attack, root), (error) => error.status === 403, attack);
  }
});

test("畸形 URL 返回 400，而不是抛出未处理异常", () => {
  const root = temporaryDirectory(test);
  for (const url of ["/%", "http://[", "//evil.example/index.html", ""]) {
    assert.throws(() => resolvePreviewPath(url, root), (error) => error.status === 400, url);
  }
});

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function request(port, requestPath, method = "GET") {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: requestPath, method }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("HTTP 服务验证状态码、HEAD、目录穿越和畸形 URL", async (t) => {
  const root = temporaryDirectory(t);
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "index.html"), "ok");
  fs.writeFileSync(path.join(root, "assets", "app.js"), "js");
  const outside = path.join(path.dirname(root), `${path.basename(root)}-secret.txt`);
  fs.writeFileSync(outside, "secret");
  t.after(() => fs.rmSync(outside, { force: true }));

  const server = createPreviewServer({ root });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.equal((await request(port, "/")).status, 200);
  assert.equal((await request(port, "/assets/app.js")).body, "js");
  assert.equal((await request(port, "/../" + path.basename(root) + "-secret.txt")).status, 403);
  assert.equal((await request(port, "/%2e%2e/" + path.basename(root) + "-secret.txt")).status, 403);
  assert.equal((await request(port, "/%")).status, 400);
  assert.equal((await request(port, "/", "POST")).status, 405);
  const head = await request(port, "/", "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.body, "");
});

test("预览服务 CLI 默认只监听 loopback", async (t) => {
  const env = { ...process.env, PORT: "0" };
  delete env.HOST;
  const child = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  let timer;
  try {
    const port = await new Promise((resolve, reject) => {
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
        if (match) resolve(Number(match[1]));
      });
      child.stderr.on("data", (chunk) => reject(new Error(chunk.toString())));
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`服务提前退出（${code}）：${output}`)));
      timer = setTimeout(() => reject(new Error("等待预览服务超时")), 5000);
    });
    assert.equal((await request(port, "/")).status, 200);
  } finally {
    clearTimeout(timer);
    child.kill();
    await exited;
  }
});

test("HTTP 服务拒绝根目录内指向外部的符号链接", async (t) => {
  const root = temporaryDirectory(t);
  const outside = path.join(path.dirname(root), `${path.basename(root)}-outside.txt`);
  fs.writeFileSync(outside, "secret");
  t.after(() => fs.rmSync(outside, { force: true }));
  let link;
  try {
    link = path.join(root, "linked.txt");
    fs.symlinkSync(outside, link, "file");
  } catch (error) {
    if (error && (error.code === "EPERM" || error.code === "EACCES")) {
      t.skip("当前系统不允许创建符号链接");
      return;
    }
    throw error;
  }
  const server = createPreviewServer({ root });
  const port = await listen(server);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  assert.equal((await request(port, "/linked.txt")).status, 403);
});
