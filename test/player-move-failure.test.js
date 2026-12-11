const assert = require("node:assert/strict");
const test = require("node:test");
const { Player } = require("../build/structures/Player");

function fixture({ sourceError, destinationError } = {}) {
    const nodeA = {
        connected: true,
        rest: {
            async destroyPlayer() {
                if (sourceError) throw sourceError;
            },
        },
    };
    const nodeB = {
        connected: true,
        rest: {
            async updatePlayer({ data }) {
                if (data.track && destinationError) throw destinationError;
            },
        },
    };
    const player = {
        guildId: "guild",
        node: nodeA,
        playing: true,
        filters: {},
        connection: { voice: {} },
        current: { track: "encoded-track" },
    };

    return {
        nodeA,
        nodeB,
        player,
        move: () => Player.prototype.moveTo.call(player, nodeB),
    };
}

test("failed track restoration clears playing and migrating", async () => {
    const error = new Error("Destination refused playback restoration");
    const { player, move } = fixture({ destinationError: error });

    await assert.rejects(move(), (actual) => actual === error);

    assert.equal(player.migrating, false);
    assert.equal(player.playing, false);
});

test("failure before destination setup leaves the source assignment and playing flag alone", async () => {
    const error = new Error("Source cleanup failed");
    const { nodeA, player, move } = fixture({ sourceError: error });

    await assert.rejects(move(), (actual) => actual === error);

    assert.equal(player.node, nodeA);
    assert.equal(player.migrating, false);
    assert.equal(player.playing, true);
});

test("successful move preserves the playing flag", async () => {
    const { nodeB, player, move } = fixture();

    await move();

    assert.equal(player.node, nodeB);
    assert.equal(player.migrating, false);
    assert.equal(player.playing, true);

    console.log(player.node, player.playing)
});
