const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { WebSocketServer } = require("ws");
const { Riffy, Track } = require("../build");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition, label) {
  for (let i = 0; i < 300; i++) {
    if (condition()) return;
    await sleep(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

/** Minimal in-process Lavalink: records REST calls and sends `ready` on connect. */
async function lavalink(t, { respond, resumed = false } = {}) {
  const requests = [];
  let sessions = 0;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const request = {
        method: req.method,
        url: req.url,
        body: raw ? JSON.parse(raw) : null,
      };
      requests.push(request);
      const { status = 200, body = {} } = respond?.(request) ?? {};
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    sessions++;
    socket.send(
      JSON.stringify({
        op: "ready",
        sessionId: `session-${sessions}`,
        resumed: resumed && sessions > 1,
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const client of wss.clients) client.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  });

  return {
    port: server.address().port,
    requests,
    get sessions() {
      return sessions;
    },
    drop() {
      for (const client of wss.clients) client.close();
    },
  };
}

async function connect(t, server, options = {}) {
  const riffy = new Riffy(
    {},
    [{ name: "node", host: "127.0.0.1", port: server.port }],
    {
      send() {},
      restVersion: "v4",
      reconnectTimeout: 10,
      ...options,
    },
  );
  let ready = 0;
  const nodeErrors = [];
  riffy.on("nodeConnect", () => ready++);
  riffy.on("nodeError", (_node, error) => nodeErrors.push(error));
  riffy.init("bot");
  const node = riffy.nodeMap.get("node");
  t.after(() => {
    clearTimeout(node.reconnectAttempt);
    node.reconnectAttempt = null;
    node.ws?.removeAllListeners();
    node.ws?.on("error", () => {});
    node.ws?.terminate();
  });
  await until(() => ready === 1 && node.info, "the node to connect");
  return { riffy, node, nodeErrors, ready: () => ready };
}

function createPlayer(riffy) {
  const player = riffy.createConnection({
    guildId: "guild",
    voiceChannel: "voice",
  });
  player.connection.voice = {
    sessionId: "voice-session",
    endpoint: "endpoint",
    token: "token",
  };
  return player;
}

const encoded = (name) =>
  new Track(
    {
      encoded: name,
      info: { title: name, author: "author", identifier: name, length: 60000 },
    },
    null,
    null,
  );
const isPlayerPatch = (request) =>
  request.method === "PATCH" && request.url.includes("/players/guild");

test("successful reconnects do not use up reconnectTries", async (t) => {
  const server = await lavalink(t);
  const { riffy, node, ready } = await connect(t, server);

  for (let drop = 1; drop <= 5; drop++) {
    server.drop();
    await until(() => ready() === drop + 1, `reconnect ${drop}`);
  }

  assert.equal(riffy.nodeMap.get("node"), node);
  assert.equal(node.connected, true);
});

test("a node that stays down is still given up on", async (t) => {
  const server = await lavalink(t);
  const { riffy, node } = await connect(t, server);
  node.wsUrl = "ws://127.0.0.1:1";
  server.drop();
  await until(() => !riffy.nodeMap.has("node"), "the node to be destroyed");
});

test("autoResume restores playback on the new session", async (t) => {
  const server = await lavalink(t);
  const { riffy } = await connect(t, server, { autoResume: true });
  const player = createPlayer(riffy);
  player.current = encoded("song");
  player.playing = true;
  player.position = 12000;
  player.volume = 40;

  server.drop();
  const restored = () =>
    server.requests.find((r) => isPlayerPatch(r) && r.body.track);
  await until(restored, "playback to be restored");

  const { url, body } = restored();
  assert.match(url, /sessions\/session-2\//);
  assert.equal(body.track.encoded, "song");
  assert.equal(body.position, 12000);
  assert.equal(body.volume, 40);
  assert.equal(body.paused, false);
  assert.equal(body.voice.token, "token");
  await until(() => !player.migrating, "restore to finish");
  assert.equal(player.playing, true);
});

test("autoResume does not replay a finished track", async (t) => {
  const server = await lavalink(t);
  const { riffy } = await connect(t, server, { autoResume: true });
  const player = createPlayer(riffy);
  player.current = encoded("finished");
  player.playing = false;

  server.drop();
  await until(
    () => server.requests.some(isPlayerPatch),
    "the player to be restored",
  );
  assert.equal(
    server.requests.some((r) => isPlayerPatch(r) && r.body.track),
    false,
  );
});

test("autoResume leaves players alone when the server resumed the session", async (t) => {
  const server = await lavalink(t, { resumed: true });
  const { riffy, ready } = await connect(t, server, { autoResume: true });
  const player = createPlayer(riffy);
  player.current = encoded("song");
  player.playing = true;

  server.drop();
  await until(() => ready() === 2, "reconnect");
  await sleep(50);
  assert.equal(server.requests.some(isPlayerPatch), false);
});
