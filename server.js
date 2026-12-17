"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const initStockfish = require("stockfish");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const API_KEY = process.env.API_KEY || "";
const THREADS = Math.max(1, Number(process.env.STOCKFISH_THREADS || 2));
const HASH_MB = Math.max(16, Number(process.env.STOCKFISH_HASH || 128));
const MAX_MOVETIME = Number(process.env.MAX_MOVETIME || 10000);
const MAX_DEPTH = Number(process.env.MAX_DEPTH || 28);

function resolveEngineCommand() {
  const candidates = [
    process.env.STOCKFISH_PATH,
    path.join(__dirname, "bin", process.platform === "win32" ? "stockfish.exe" : "stockfish"),
    "/usr/games/stockfish",
    "/usr/bin/stockfish",
    "/usr/local/bin/stockfish",
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return { cmd: p, args: [], mode: "native", label: p };
    }
  }

  // Fallback to bundled Stockfish 19 NNUE WASM running under Node
  const wasmJs = initStockfish.findEngine("");
  return { cmd: process.execPath, args: [wasmJs], mode: "wasm", label: path.basename(wasmJs) };
}

class StockfishEngine {
  constructor() {
    this.spec = resolveEngineCommand();
    this.proc = null;
    this.buffer = "";
    this.ready = false;
    this.engineName = "Stockfish";
    this.queue = [];
    this.busy = false;
    this.activeListener = null;
    this.start();
  }

  start() {
    this.ready = false;
    this.buffer = "";
    const proc = spawn(this.spec.cmd, this.spec.args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        this.handleLine(line);
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      const msg = chunk.trim();
      if (msg) console.error("[stockfish stderr]", msg);
    });

    proc.on("exit", (code, signal) => {
      console.error(`[stockfish] exited (code=${code}, signal=${signal}), restarting...`);
      this.ready = false;
      if (this.activeListener && this.activeListener.reject) {
        this.activeListener.reject(new Error("Stockfish process exited unexpectedly"));
        this.activeListener = null;
        this.busy = false;
      }
      setTimeout(() => this.start(), 500);
    });

    this.handshake();
  }

  send(cmd) {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("Stockfish process is not writable");
    }
    this.proc.stdin.write(cmd + "\n");
  }

  handleLine(line) {
    if (!line) return;
    if (line.startsWith("id name ")) {
      this.engineName = line.slice("id name ".length).trim();
    }
    if (this.activeListener) {
      this.activeListener.onLine(line);
    }
  }

  handshake() {
    this.busy = true;
    let uciOk = false;
    this.activeListener = {
      onLine: (line) => {
        if (line === "uciok" && !uciOk) {
          uciOk = true;
          this.send(`setoption name Hash value ${HASH_MB}`);
          if (this.spec.mode === "native") {
            this.send(`setoption name Threads value ${THREADS}`);
          }
          this.send("isready");
        } else if (line === "readyok") {
          this.ready = true;
          this.activeListener = null;
          this.busy = false;
          console.log(`[stockfish] ready: ${this.engineName} (${this.spec.mode}: ${this.spec.label})`);
          this.pump();
        }
      },
      reject: () => {},
    };
    this.send("uci");
  }

  search(opts) {
    return new Promise((resolve, reject) => {
      this.queue.push({ opts, resolve, reject });
      this.pump();
    });
  }

  pump() {
    if (this.busy || !this.ready || this.queue.length === 0) return;
    const job = this.queue.shift();
    this.busy = true;
    this.runJob(job);
  }

  runJob({ opts, resolve, reject }) {
    const fen = String(opts.fen || "").trim();
    if (!fen || /[\r\n]/.test(fen)) {
      this.busy = false;
      reject(new Error("Invalid FEN"));
      this.pump();
      return;
    }

    const multipv = Math.max(1, Math.min(5, Math.floor(Number(opts.multipv) || 1)));
    const depth = opts.depth ? Math.max(1, Math.min(MAX_DEPTH, Math.floor(Number(opts.depth)))) : null;
    const movetime = Math.max(50, Math.min(MAX_MOVETIME, Math.floor(Number(opts.movetime) || 1000)));
    const elo = opts.elo !== undefined && opts.elo !== null ? Math.floor(Number(opts.elo)) : null;
    const skill = opts.skill !== undefined && opts.skill !== null ? Math.max(0, Math.min(20, Math.floor(Number(opts.skill)))) : null;

    const linesByPv = new Map();
    let stage = "ready";
    const timeoutMs = (depth ? 20000 : movetime + 6000);

    const timer = setTimeout(() => {
      try { this.send("stop"); } catch (_) {}
    }, timeoutMs);

    const finish = (err, result) => {
      clearTimeout(timer);
      this.activeListener = null;
      this.busy = false;
      if (err) reject(err);
      else resolve(result);
      this.pump();
    };

    this.activeListener = {
      reject: (err) => finish(err),
      onLine: (line) => {
        if (stage === "ready") {
          if (line === "readyok") {
            stage = "search";
            this.send(`position fen ${fen}`);
            if (depth) this.send(`go depth ${depth}`);
            else this.send(`go movetime ${movetime}`);
          }
          return;
        }

        if (line.startsWith("info ") && line.includes(" pv ")) {
          const pvIdxMatch = line.match(/\bmultipv (\d+)/);
          const pvIdx = pvIdxMatch ? Number(pvIdxMatch[1]) : 1;
          const depthMatch = line.match(/\bdepth (\d+)/);
          const scoreMatch = line.match(/\bscore (cp|mate) (-?\d+)/);
          const pvMatch = line.match(/\bpv (.+)$/);
          if (pvMatch) {
            linesByPv.set(pvIdx, {
              multipv: pvIdx,
              depth: depthMatch ? Number(depthMatch[1]) : 0,
              eval: scoreMatch ? { type: scoreMatch[1], value: Number(scoreMatch[2]) } : null,
              pv: pvMatch[1].trim().split(/\s+/),
            });
          }
        } else if (line.startsWith("bestmove ")) {
          const parts = line.split(/\s+/);
          const bestmove = parts[1] === "(none)" ? null : parts[1];
          const ponder = parts[2] === "ponder" ? parts[3] : null;
          const sorted = Array.from(linesByPv.values()).sort((a, b) => a.multipv - b.multipv);
          const top = sorted[0] || null;
          finish(null, {
            ok: true,
            bestmove,
            ponder,
            depth: top ? top.depth : 0,
            eval: top ? top.eval : null,
            pv: top ? top.pv : (bestmove ? [bestmove] : []),
            lines: multipv > 1 ? sorted : undefined,
            engine: this.engineName,
            mode: this.spec.mode,
          });
        }
      },
    };

    try {
      this.send(`setoption name MultiPV value ${multipv}`);
      if (elo !== null && elo < 3190) {
        const clamped = Math.max(1320, elo);
        this.send("setoption name UCI_LimitStrength value true");
        this.send(`setoption name UCI_Elo value ${clamped}`);
      } else {
        this.send("setoption name UCI_LimitStrength value false");
        this.send(`setoption name Skill Level value ${skill !== null ? skill : 20}`);
      }
      this.send("isready");
    } catch (err) {
      finish(err);
    }
  }

  shutdown() {
    if (this.proc) {
      this.proc.removeAllListeners("exit");
      try { this.send("quit"); } catch (_) {}
      this.proc.kill();
    }
  }
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        resolve(raw ? JSON.parse(raw) : {});
      } catch (_) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function checkAuth(req) {
  if (!API_KEY) return true;
  const key = req.headers["x-api-key"];
  if (key === API_KEY) return true;
  const auth = req.headers["authorization"] || "";
  if (auth === `Bearer ${API_KEY}`) return true;
  return false;
}

function createServer(engine) {
  return http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, x-api-key",
      });
      res.end();
      return;
    }

    const url = (req.url || "/").split("?")[0];

    if (req.method === "GET" && (url === "/" || url === "/health")) {
      return sendJson(res, 200, {
        ok: true,
        ready: engine.ready,
        engine: engine.engineName,
        mode: engine.spec.mode,
        queued: engine.queue.length,
      });
    }

    if (req.method === "POST" && (url === "/bestmove" || url === "/analyze")) {
      if (!checkAuth(req)) {
        return sendJson(res, 401, { ok: false, error: "Unauthorized" });
      }
      try {
        const body = await readJsonBody(req);
        if (!body.fen || typeof body.fen !== "string") {
          return sendJson(res, 400, { ok: false, error: "Missing required 'fen' string" });
        }
        if (url === "/analyze" && !body.multipv) {
          body.multipv = 3;
        }
        const result = await engine.search(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message || "Search failed" });
      }
    }

    return sendJson(res, 404, { ok: false, error: "Not found. Use GET /health or POST /bestmove" });
  });
}

if (require.main === module) {
  const engine = new StockfishEngine();
  const server = createServer(engine);
  server.listen(PORT, HOST, () => {
    console.log(`[stockfish-api] listening on http://${HOST}:${PORT}`);
  });
  process.on("SIGINT", () => { engine.shutdown(); server.close(() => process.exit(0)); });
  process.on("SIGTERM", () => { engine.shutdown(); server.close(() => process.exit(0)); });
}

module.exports = { StockfishEngine, createServer };
