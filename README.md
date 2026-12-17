# Stockfish API (for Roblox & External Apps)

A real **Stockfish NNUE** HTTP JSON API server (~3600+ Elo) that you can connect to Roblox (`HttpService`), websites, Discord bots, or any other app.

- **Works out of the box locally** using the bundled **Stockfish 19 NNUE** engine (`npm start`).
- **Auto-upgrades to native C++ Stockfish** if you drop a `stockfish.exe` binary into `stockfish-api/bin/stockfish.exe`, set `STOCKFISH_PATH`, or deploy with the included `Dockerfile`.

## 1. Run locally

```powershell
cd stockfish-api
npm install
npm start
```

Server starts on `http://localhost:3000`.

Test it:

```powershell
npm test
```

## 2. Endpoints

### `GET /health`
Returns `{ "ok": true, "ready": true, "engine": "Stockfish 19 ...", "mode": "wasm" | "native" }`.

### `POST /bestmove`
Request JSON:
```json
{
  "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
  "movetime": 1000,
  "elo": 3600
}
```
Optional fields: `depth` (1–28), `movetime` (50–10000 ms), `elo` (1320–3190 for strength-limited play; omit or `>= 3200` for full unlimited Stockfish), `skill` (0–20), `multipv` (1–5).

Response JSON:
```json
{
  "ok": true,
  "bestmove": "e2e4",
  "ponder": "e7e5",
  "depth": 18,
  "eval": { "type": "cp", "value": 34 },
  "pv": ["e2e4", "e7e5", "..."],
  "engine": "Stockfish 19",
  "mode": "wasm"
}
```

### `POST /analyze`
Same as `/bestmove`, defaulting to `multipv: 3` and returning `lines` with the top 3 variations.

## 3. Connect to Roblox (`ChessBox`)

Roblox servers cannot call `localhost` directly when published — deploy `stockfish-api/` to any Node/Docker host (Render, Railway, Fly.io, or a VPS) to get a public `https://...` URL, or use a tunnel like `cloudflared` for quick testing.

1. In Roblox Studio: **Game Settings → Security → Allow HTTP Requests = ON**.
2. Open `ReplicatedStorage/ChessConfig` and set:
   ```lua
   Config.STOCKFISH_URL = "https://your-host.example.com/bestmove"
   Config.STOCKFISH_KEY = "" -- optional, only if you set API_KEY on the server
   ```
3. Play against **SINGULARITY** (or any bot with `useStockfish = true`) — `ChessServer` will automatically ask your real Stockfish server for moves, and fall back to the built-in Luau engine if the server is offline.

## 4. Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `API_KEY` | *(empty)* | Optional secret checked via `x-api-key` or `Authorization: Bearer <key>` |
| `STOCKFISH_PATH` | *(auto)* | Path to a native C++ `stockfish` / `stockfish.exe` binary |
| `STOCKFISH_THREADS` | `2` | CPU threads (native mode) |
| `STOCKFISH_HASH` | `128` | Hash table size in MB |
