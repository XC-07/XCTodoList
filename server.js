"use strict";

// 零依赖本地预览服务。默认只绑定 127.0.0.1；需要显式暴露时设置 HOST=0.0.0.0。
const http = require("http");
const fs = require("fs");
const path = require("path");

const DEFAULT_ROOT = __dirname;
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isWithinRoot(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function decodeRequestPath(requestUrl) {
  if (typeof requestUrl !== "string" || !requestUrl) throw new HttpError(400, "Bad Request");
  const rawPath = requestUrl.split("?")[0];
  if (!rawPath.startsWith("/") || rawPath.startsWith("//")) throw new HttpError(400, "Bad Request");

  let decoded = rawPath;
  try {
    // 最多解码三层，挡住双重/三重编码的分隔符与 .. 片段。
    for (let i = 0; i < 3; i += 1) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    throw new HttpError(400, "Bad Request");
  }
  if (decoded.includes("\0") || decoded.includes("\\") || /%(?:2e|2f|5c)/i.test(decoded)) {
    throw new HttpError(403, "Forbidden");
  }
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new HttpError(403, "Forbidden");
  }

  try {
    // 校验 URL 本身，畸形输入统一返回 400，而不是抛出未捕获异常。
    new URL(requestUrl, "http://127.0.0.1");
  } catch {
    throw new HttpError(400, "Bad Request");
  }
  return decoded;
}

function resolvePreviewPath(requestUrl, root = DEFAULT_ROOT) {
  const base = path.resolve(root);
  const decoded = decodeRequestPath(requestUrl);
  const relativePath = decoded === "/" ? "index.html" : decoded.slice(1);
  const filePath = path.resolve(base, relativePath);
  if (!isWithinRoot(base, filePath)) throw new HttpError(403, "Forbidden");
  return filePath;
}

function createPreviewServer(options = {}) {
  const root = path.resolve(options.root || DEFAULT_ROOT);
  const realRoot = fs.realpathSync(root);

  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end("Method Not Allowed");
    }

    let filePath;
    try {
      filePath = resolvePreviewPath(req.url, root);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 400;
      res.writeHead(status);
      return res.end(status === 403 ? "Forbidden" : "Bad Request");
    }

    // realpath 同时阻止目录内符号链接指到 ROOT 之外。
    fs.realpath(filePath, (error, realFile) => {
      if (error || !isWithinRoot(realRoot, realFile)) {
        res.writeHead(error ? 404 : 403);
        return res.end(error ? "Not Found" : "Forbidden");
      }
      fs.stat(realFile, (statError, stat) => {
        if (statError || !stat.isFile()) {
          res.writeHead(404);
          return res.end("Not Found");
        }
        fs.readFile(realFile, (readError, data) => {
          if (readError) {
            res.writeHead(404);
            return res.end("Not Found");
          }
          res.writeHead(200, {
            "Content-Type": MIME[path.extname(realFile).toLowerCase()] || "application/octet-stream",
            "X-Content-Type-Options": "nosniff",
          });
          res.end(req.method === "HEAD" ? undefined : data);
        });
      });
    });
  });

  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  return server;
}

if (require.main === module) {
  const configuredPort = process.env.PORT === undefined ? 8321 : Number(process.env.PORT);
  if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65535) {
    throw new Error("PORT 必须是 0 到 65535 之间的整数");
  }
  const host = process.env.HOST || "127.0.0.1";
  const server = createPreviewServer();
  server.on("error", (error) => {
    console.error("预览服务启动失败", error);
    process.exitCode = 1;
  });
  server.listen(configuredPort, host, () => {
    const address = server.address();
    console.log(`预览服务已启动: http://${host}:${address.port}`);
  });
}

module.exports = {
  createPreviewServer,
  decodeRequestPath,
  resolvePreviewPath,
  isWithinRoot,
};
