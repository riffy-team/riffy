const assert = require("node:assert/strict");
const { once } = require("node:events");
const test = require("node:test");
const { Riffy } = require("../build");
const { Node } = require("../build/structures/Node");

test("deliberate disconnect closes the socket before migrating playback", async () => {
    const riffy = new Riffy({ user: { id: "bot" } }, [], {
        send() {},
        restVersion: "v4",
        migrateOnDisconnect: true,
    });

    function makeNode(name) {
        const node = new Node(riffy, { name, host: "localhost" }, riffy.options);
        node.connected = true;
        riffy.nodeMap.set(name, node);
        return node;
    }

    const nodeA = makeNode("Node-A");
    const nodeB = makeNode("Node-B");
    const calls = [];
    const restoredTracks = [];

    nodeA.ws = {
        close() { calls.push("close"); },
        removeAllListeners() {},
    };
    nodeA.rest.destroyPlayer = async () => {
        calls.push("destroy-old-player");
    };
    nodeB.rest.updatePlayer = async ({ data }) => {
        if (data.track) {
            calls.push("restore-track");
            restoredTracks.push(data.track.encoded);
        }
    };

    const player = riffy.createPlayer(nodeA, {
        guildId: "guild",
        voiceChannel: "voice",
    });
    player.connected = true;
    player.current = { track: "encoded-track" };
    player.connection.voice = {
        token: "token",
        endpoint: "endpoint",
        sessionId: "session",
    };

    const migrated = once(riffy, "nodeMigrated", {
        signal: AbortSignal.timeout(2000),
    });

    const result = nodeA.disconnect(); // Deliberately not awaited.
    assert.equal(result, undefined);
    assert.equal(nodeA.connected, false);
    assert.equal(nodeA.ws, null);
    assert.equal(calls[0], "close");

    const [source, players] = await migrated;
    assert.equal(source, nodeA);
    assert.equal(players.length, 1);
    assert.equal(players[0], player);
    assert.equal(player.node, nodeB);
    assert.equal(nodeB.connected, true);
    assert.deepEqual(restoredTracks, ["encoded-track"]);
    assert.deepEqual(calls, ["close", "restore-track"]);
});