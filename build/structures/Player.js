const { EventEmitter, once } = require("events");
const { Connection } = require("./Connection");
const { Filters } = require("./Filters");
const { Queue } = require("./Queue");
const { autoPlay } = require('../functions/autoPlay');
const { inspect } = require("util");

/**
 * Player class - Manages playback, queue, and node connection.
 * @extends {EventEmitter}
 */
class Player extends EventEmitter {
    /**
     * @param {import("./Riffy").Riffy} riffy
     * @param {import("./Node").Node} node
     * @param {import("..").CreatePlayerOptions} options
     */
    constructor(riffy, node, options) {
        super();
        this.riffy = riffy;
        this.node = node;
        this.options = options;
        this.guildId = options.guildId;
        this.textChannel = options.textChannel;
        this.voiceChannel = options.voiceChannel;
        /**
         * Connection Manager
         * @type {Connection}
         */
        this.connection = new Connection(this);
        this.filters = new Filters(this);
        this.mute = options.mute ?? false;
        this.deaf = options.deaf ?? false;
        this.volume = options.defaultVolume ?? 100;
        this.loop = options.loop ?? "none";
        this.data = {};
        /**
         * @type {Queue}
         */
        this.queue = new Queue();
        this.position = 0;
        /**
         * @type {import("./Track").Track | null}
         */
        this.current = null;
        this.previousTracks = new Array();
        this.playing = false;
        this.paused = false;
        this.connected = false;
        this.timestamp = 0;
        this.ping = 0;
        this.isAutoplay = false;
        this.migrating = false;
        this._initialVolumePendingSync = true;
        this._pausedBySocketClose = false;
        this._playingBeforePause = false;

        // @ts-ignore this.connectionTimeout exists on the constructor.
        Object.defineProperty(this, "connectionTimeout", {
            value: 10000,
            configurable: false,
            writable: false,
            enumerable: false
        });

        this.on("playerUpdate", (packet) => {
            (this.connected = packet.state.connected),
                (this.position = packet.state.position),
                (this.ping = packet.state.ping);
            this.timestamp = packet.state.time;

            if (this.connection.establishing && packet.state.connected) {
                this.connection.establishing = false;
                this.riffy.emit("debug", `[Player ${this.guildId}] (received Confirmation) Successfully established voice Connectivity with Node (playerUpdate connected = ${packet.state.connected})`);
                this.emit("connectionRestored", "connected");
            }

            this.riffy.emit("playerUpdate", this, packet);
        });

        this.on("event", (data) => {
            this.handleEvent(data)
        });
    }

    /**
     * Gets the Previously played Track
     * @returns {import("./Track").Track | undefined}
     */
    get previous() {
        return this.previousTracks?.[0]
    }

    /**
     * @private
     * @param {import("./Track").Track} track
     */
    addToPreviousTrack(track) {
        const limit = this.riffy.options.multipleTrackHistory;

        // If its falsy Save Only last Played Track.
        if (!this.riffy.options.multipleTrackHistory) {
            this.previousTracks = [track];
            return;
        }

        if (Number.isInteger(limit) && this.previousTracks.length >= limit) {
            this.previousTracks.splice(limit)
        }

        this.previousTracks.unshift(track)
    }


    /**
     * Plays the next track in the queue.
     * @returns {Promise<this>}
     */
    async play() {
        // Waits for Discord credentials AND for the Node to acknowledge the voice update.
        // Returns immediately if everything is already set up.
        try {
            await this.connection.resolve();
        } catch (error) {
            // If resolve times out, we cannot play.
            this.connected = false;
            this.riffy.emit("debug", `[Player ${this.guildId} - play() CONNECTION CHECK Error] ${error.message}`);
        }

        // Handle Node Connection State (Node (Lavalink/Nodelink) WebSocket)
        // If not connected, but we are in the middle of establishing, wait for it.
        if (!this.connected && this.connection.establishing) {
            this.riffy.emit("debug", `[Player ${this.guildId}] Waiting for Node voice connection to stabilize...`);

            try {
                // @ts-ignore this.connectionTimeout exists on the constructor.
                await once(this, "connectionRestored", { signal: AbortSignal.timeout(this.connectionTimeout) });
            } catch (error) {
                // No need to emit debug message if connection is already restored,
                // And we didn't receive the notifying event for some reason.

                // @ts-ignore
                if (!this.connected) {
                    this.riffy.emit("debug", `[Player ${this.guildId}] Timed out waiting (${this.connectionTimeout} ms) for Node voice connection to stabilize.`);
                }
                // We don't throw here; we let the standard check below decide if we should crash or try anyway.
            }
        }

        // Final check: if still not connected, throw error.
        if (!this.connected) throw new Error("Player connection is not initiated. Kindly use Riffy.createConnection() and establish a connection, TIP: Check if Guild Voice States intent is set/provided & 'updateVoiceState' is used in the raw(Gateway Raw) event");
        if (!this.queue.length) throw new Error(`Unable to play for Player with Guild Id ${this.guildId}, Queue is empty (length: ${this.queue.length})!`);

        const nextTrack = this.queue.shift();
        if (!nextTrack) {
            this.current = null;
            this.playing = false;
            this.riffy.emit("debug", `Player (${this.guildId}) queue became empty before playback could start, emitting queueEnd.`);
            this.riffy.emit("queueEnd", this);
            return this;
        }

        this.current = nextTrack;

        if (!this.current.track) {
            if (typeof this.current.resolve !== "function") {
                throw new Error(`Unable to play for Player with Guild Id ${this.guildId}, Track is not encoded and cannot be resolved.`);
            }

            this.current = await this.current.resolve(this.riffy);
        }

        if (!this.current?.track) {
            throw new Error(`Unable to play for Player with Guild Id ${this.guildId}, Track resolution failed.`);
        }

        this.playing = true;
        this.position = 0;

        const { track } = this.current;

        await this.node.rest.updatePlayer({
            guildId: this.guildId,
            data: {
                track: {
                    encoded: track,
                },
            },
        });

        return this;
    }

    /**
     * NodeLink Only.
     * 
     * Sends the next track in the queue to the player.
     * Informs the node about the next track to preload for gapless transitions (between tracks)
     * 
     * @throws {Error} If the player is not playing
     * @throws {Error} If the track is not provided for sending next track
     */
    async sendNextTrack(track) {
        if(!this.playing) throw new Error("Player is not playing");
        if(!track || !track.encoded) throw new Error("Track is not provided for sending next track");

        await this.node.rest.updatePlayer({
            guildId: this.guildId,
            data: {
                nextTrack: {
                    encoded: track.encoded,
                },
            },
        });
      
        return this;
    }

    /**
     * NodeLink Only
     * Smooth volume transitions for track changes, seeking, and pausing.
     * NodeLink supports high-fidelity volume fading to prevent jarring audio clips.
     * @param {boolean} enabled
     * @param {object} fading accepts a fading object containing settings for different scenarios (or types) such as `trackStart`, `trackEnd`, `trackStop`, `seek`, and `ducking`, each with a duration (in milliseconds) and curve (Mathematical curve for the fade (linear, exponential, logarithmic, s-curve)) properties.
     */
    async setFadings(enabled = true, fading = { "trackStart": { "duration": 1000, "curve": "linear" } }) {

      if (typeof fading !== "object") throw new TypeError("Fading must be an object in setFading");

      Object.entries(fading).forEach(([key, value]) => {
        if (!["trackStart", "trackEnd", "trackStop", "seek", "ducking"].includes(key)) {
          throw new TypeError(`Invalid ${key} fading key/type (scenarios), expected it to be one of the following: "trackStart", "trackEnd", "trackStop", "seek", "ducking".`);
        }

        if (typeof value !== "object" || typeof value.duration !== "number" || typeof value.curve !== "string") {
          throw new TypeError(`Invalid ${key} fading configuration in setFading, ${key} must be an object with duration (number) and curve (string) properties.`);
        }
      });

      await this.node.rest.updatePlayer({
            guildId: this.guildId,
            data: {
                fading: {
                    "enabled": enabled,
                    ...fading
                }
            },
        });
    }

    /**
     * @param {Player} player The player instance.
     * @returns {Promise<this>}
     */
    async autoplay(player) {
        if (!player) {
            if (player == null) {
                this.isAutoplay = false;
                return this;
                // @ts-ignore
            } else if (player == false) {
                this.isAutoplay = false;
                return this;
            } else throw new Error("Missing argument. Quick Fix: player.autoplay(player)");
        }

        this.isAutoplay = true;

        // If ran on queueEnd event
        if (player.previous) {
            if (!this.playedIdentifiers) {
                this.playedIdentifiers = new Set();
            }
            const previousIdentifier = player.previous.info.identifier || player.previous.info.uri;
            this.playedIdentifiers.add(previousIdentifier);
            if (this.playedIdentifiers.size > 50) {
                const firstItem = this.playedIdentifiers.values().next().value;
                this.playedIdentifiers.delete(firstItem);
            }
            this.riffy.emit("debug", `[Player ${this.guildId}] Autoplay initiated. Previous Source: ${player.previous.info.sourceName}`);

            const platform = player.previous.info.sourceName;
            let data;
            let source;

            try {
                if (platform === "youtube") {
                    data = `https://www.youtube.com/watch?v=${player.previous.info.identifier}&list=RD${player.previous.info.identifier}`;
                    source = "ytmsearch";
                } else if (["soundcloud", "spotify", "applemusic"].includes(platform)) {
                    // Normalize source name for autoPlay helper function
                    const helperSource = platform === "applemusic" ? "apple-music" : (platform === "soundcloud" ? "sound-cloud" : platform);
                    data = await autoPlay(player.previous.info.uri, helperSource);
                    source = platform === "soundcloud" ? "scsearch" : (platform === "spotify" ? "spsearch" : "amsearch");
                } else {
                    return this; // Unsupported source for autoplay
                }

                if (!data) return this.stop(); // autoPlay failed to find data

                let response = await this.riffy.resolve({ query: data, source: source, requester: player.previous.info.requester });

                const isV4 = this.node.rest.version === "v4";
                if (isV4) {
                    if (!response || !response.tracks || ["error", "empty"].includes(response.loadType)) return this.stop();
                } else {
                    if (!response || !response.tracks || ["LOAD_FAILED", "NO_MATCHES"].includes(response.loadType)) return this.stop();
                }

                // Filter tracks that have never been played
                let availableTracks = response.tracks.filter(track => {
                    const trackId = track.info.identifier || track.info.uri;
                    return !this.playedIdentifiers.has(trackId);
                });

                // If all tracks have been played, reset and use all tracks.
                if (availableTracks.length === 0) {
                    availableTracks = response.tracks;
                }

                if (availableTracks.length === 0) return this.stop();

                let track = availableTracks[Math.floor(Math.random() * availableTracks.length)];
                Object.defineProperty(track, "isAutoplay", {
                    writable: false,
                    enumerable: true,
                    value: true
                })

                this.queue.push(track);
                this.play();
                return this;

            } catch (e) {
                console.error(`[Riffy (${this.riffy.version}) autoplay :: source: "${platform}"] Error: `, e);
                return this.stop();
            }
        } else return this;
    }

    connect(options = {
        guildId: this.guildId,
        voiceChannel: this.voiceChannel,
        deaf: this.deaf,
        mute: this.mute
    }) {
        const { guildId, voiceChannel, deaf = true, mute = false } = options;
        this.send({
            guild_id: guildId,
            channel_id: voiceChannel,
            self_deaf: deaf,
            self_mute: mute,
        });

        this.connected = true;
        this.riffy.emit("debug", `[Player ${this.guildId}] Player has informed the Discord Gateway to Establish Voice Connectivity in ${voiceChannel} Voice Channel, Awaiting Confirmation(Via Voice State Update & Voice Server Update events)`);
    }

    /**
     * Stops the player.
     * @returns {Player}
     */
    stop() {
        this.position = 0;
        this.playing = false;
        this.paused = false;
        this._playingBeforePause = false;
        this.node.rest.updatePlayer({
            guildId: this.guildId,
            data: { track: { encoded: null } },
        });

        return this;
    }

    /**
     * Pauses or resumes the player.
     * @param {boolean} [toggle=true] True to pause, false to resume.
     * @returns {Promise<this>}
     */
    async pause(toggle = true) {
        this.node.rest.updatePlayer({
            guildId: this.guildId,
            data: { paused: toggle },
        });

        const wasPaused = this.paused;
        if (toggle) {
            if (!wasPaused) this._playingBeforePause = this.playing;
            this.playing = false;
        } else if (wasPaused) {
            this.playing = this._playingBeforePause;
            this._playingBeforePause = false;
        }

        this.paused = toggle;
        if (!toggle) this._pausedBySocketClose = false;

        return this;
    }

    /**
     * Seeks to a position in the track.
     * @param {number} position Position in milliseconds.
     */
    seek(position) {
        if (!this.current) {
            this.riffy.emit("debug", `[Player ${this.guildId}] No current track to seek, aborting seek operation`);
            return;
        };

        const trackLength = this.current.info.length;
        const clampedPosition = Math.max(0, Math.min(trackLength, position));
        this.position = clampedPosition;

        this.node.rest.updatePlayer({ guildId: this.guildId, data: { position: clampedPosition } });
    }

    /**
     * Sets the volume.
     * @param {number} volume Volume (0-1000).
     * @returns {this}
     */
    setVolume(volume) {
        if (volume < 0 || volume > 1000) {
            throw new Error("[Volume] Volume must be between 0 to 1000");
        }

        this.node.rest.updatePlayer({ guildId: this.guildId, data: { volume } });
        this.volume = volume;
        this._initialVolumePendingSync = false;
        return this;
    }

    /**
     * Sets the loop mode.
     * @param {import("..").LoopOption} mode Loop mode.
     * @returns {this}
     */
    setLoop(mode) {
        if (!mode) {
            throw new Error("You must provide the loop mode as an argument for setLoop");
        }

        if (!["none", "track", "queue"].includes(mode)) {
            throw new Error("setLoop arguments must be 'none', 'track', or 'queue'");
        }

        this.loop = mode;
        return this;
    }

    /**
     * Sets the text channel.
     * @param {string} channel Channel ID.
     * @returns {this}
     */
    setTextChannel(channel) {
        if (typeof channel !== "string") throw new TypeError("Channel must be a non-empty string.");
        this.textChannel = channel;
        return this;
    }

    /**
     * Sets the voice channel and optionally updates mute/deaf status.
     * @param {string} channel Voice Channel ID.
     * @param {Object} [options]
     * @param {boolean} [options.mute]
     * @param {boolean} [options.deaf]
     * @returns {this}
     */
    setVoiceChannel(channel, options) {
        if (typeof channel !== "string") throw new TypeError("Channel must be a non-empty string.");

        if (this.connected && channel === this.voiceChannel) {
            throw new ReferenceError(`Player is already connected to ${channel}`);
        }

        // Well, Don't Update it here, So that Riffy can detect the Voice Channel change based off VoiceState received from Discord and update it accordingly.
        // this.voiceChannel = channel;

        if (options) {
            this.mute = options.mute ?? this.mute;
            this.deaf = options.deaf ?? this.deaf;
        }

        this.connect({
            deaf: this.deaf,
            guildId: this.guildId,
            voiceChannel: channel,
            textChannel: this.textChannel,
            mute: this.mute,
        });

        return this;
    }

    /**
     * Disconnects the player from the voice channel.
     * @returns {this | void}
     */
    disconnect() {
        if (!this.voiceChannel) return;

        this.connected = false;
        this.send({
            guild_id: this.guildId,
            channel_id: null,
            self_mute: false,
            self_deaf: false,
        });

        this.voiceChannel = null;
        return this;
    }

    /**
     * Destroys the player.
     */
    destroy() {
        this.disconnect();
        this.node.rest.destroyPlayer(this.guildId);
        this.removeAllListeners();
        this.connection = null;
        this.riffy.emit("playerDisconnect", this);
        this.queue.clear();
        // let the rest properties such as previous track, current
        // get cleared with GC. As the user can use this values from event (playerDisconnect, playerDestroy)
        this.riffy.emit("debug", `[Player ${this.guildId}] Destroyed!`);
        this.riffy.players.delete(this.guildId);
    }

    async handleEvent(payload) {
        if (this.migrating) {
            this.riffy.emit("debug", `Player (${this.guildId}) is migrating, ignoring event: ${payload.type}`);
            return;
        }

        const player = this.riffy.players.get(payload.guildId);
        if (!player) return;

        const track = this.current;

        switch (payload.type) {
            case "TrackStartEvent":
                this.trackStart(player, track, payload);
                break;

            case "TrackEndEvent":
                this.trackEnd(player, track, payload);
                break;

            case "TrackExceptionEvent":
                this.trackError(player, track, payload);
                break;

            case "TrackStuckEvent":
                this.trackStuck(player, track, payload);
                break;

            case "WebSocketClosedEvent":
                this.socketClosed(player, payload);
                break;

            case "LyricsFoundEvent": 
                this.riffy.emit("lyricsFound", player, payload.lyrics, payload);
                this.#emitNodeLinkEvent("lyricsFound", payload.lyrics, payload);
                break;
            
            case "LyricsNotFoundEvent":
                this.riffy.emit("lyricsNotFound", player, payload);
                this.#emitNodeLinkEvent("lyricsNotFound", payload);
                break;
            
            case "LyricsLineEvent":
                this.riffy.emit("lyricsLine", player, payload);
                this.#emitNodeLinkEvent("lyricsLine", payload);
                break;

            case "SponsorBlockSegmentsLoadedEvent":
                this.riffy.emit("sponsorBlockSegmentsLoaded", player, payload.segments, payload);
                break;
            
            case "SponsorBlockSegmentSkippedEvent":
                this.riffy.emit("sponsorBlockSegmentSkipped", player, payload.segment, payload);
                break;

            case "MixStartedEvent":
                this.riffy.emit("mixStarted", player, payload);
                this.#emitNodeLinkEvent("mixStarted", payload);
                break;
            
            case "MixEndedEvent":
                this.riffy.emit("mixEnded", player, payload);
                this.#emitNodeLinkEvent("mixEnded", payload);
                break;

            case "SeekEvent":
                this.position = payload.position;
                this.#emitNodeLinkEvent("seek", payload);
                break;

            case "VolumeChangedEvent":
                this.volume = payload.volume;
                this.#emitNodeLinkEvent("volumeChanged", payload);
                break;
            
            case "PauseEvent":
                this.paused = payload.paused;
                this.#emitNodeLinkEvent("pause", payload);
                break;

            default:

                if(this.node.info?.isNodeLink) this.#emitNodeLinkEvent(payload.type, payload);

                const error = new Error(`Node encountered an unknown event: '${payload.type}'`);
                this.riffy.emit("nodeError", this, error);
                break;
        }
    }

    trackStart(player, track, payload) {
        this.playing = true;
        this.paused = false;
        this._playingBeforePause = false;

        if (!track?.info) {
            this.riffy.emit("debug", `Player (${player.guildId}) received TrackStartEvent without a current track.`);
            this.riffy.emit("trackStart", player, track, payload);
            return;
        }

        this.riffy.emit(`debug`, `Player (${player.guildId}) has started playing ${track.info.title} by ${track.info.author}`);
        this.riffy.emit("trackStart", player, track, payload);
    }

    trackEnd(player, track, payload) {
        if (track) this.addToPreviousTrack(track)
        const previousTrack = this.previous;
        // By using lower case We handle both Lavalink Versions(v3, v4) Smartly 😎,
        // If reason is replaced do nothing expect User do something hopefully else RIP.
        if (payload.reason.toLowerCase() === "replaced") return this.riffy.emit("trackEnd", player, track, payload);

        // Replacing & to lower case it Again Smartly 😎, Handled Both Lavalink Versions.
        // This avoids track that got cleaned-up or failed to load to be played again (Via Loop Mode).
        const normalizedReason = payload.reason.replace("_", "").toLowerCase()
        if (["loadfailed", "cleanup"].includes(normalizedReason)) {
            if (player.queue.length === 0) {
                this.playing = false;
                if(normalizedReason === "cleanup") {
                    this.riffy.emit("debug", `Player (${player.guildId}) Track-Ended(${track?.info?.title || "Unknown Track"}) with reason: ${payload.reason}, emitting queueEnd instead of trackEnd as queue is empty/finished`);
                    this.riffy.emit("queueEnd", player);
                }
                return;
            }

            this.riffy.emit("trackEnd", player, track, payload);
            return player.play();
        }

        if (!track?.info) {
            this.riffy.emit("debug", `Player (${player.guildId}) received TrackEndEvent without a current track. Reason: ${payload.reason}`);
        } else {
            this.riffy.emit("debug", `Player (${player.guildId}) has the track ${track.info.title} by ${track.info.author} ended with reason: ${payload.reason}`);
        }

        if (this.loop === "track" && previousTrack) {
            player.queue.unshift(previousTrack);
            this.riffy.emit("debug", `Player (${player.guildId}) looped track ${track?.info?.title || "Unknown Track"} by ${track?.info?.author || "Unknown Author"}, as loop mode is set to 'track'`);
            this.riffy.emit("trackEnd", player, track, payload);
            return player.play();
        }

        else if (track && this.loop === "queue" && previousTrack) {
            player.queue.push(previousTrack);
            this.riffy.emit("debug", `Player (${player.guildId}) looping Queue, as loop mode is set to 'queue'`);
            this.riffy.emit("trackEnd", player, track, payload);
            return player.play();
        }

        if (player.queue.length === 0) {
            this.playing = false;
            return this.riffy.emit("queueEnd", player);
        }

        else if (player.queue.length > 0) {
            this.riffy.emit("trackEnd", player, track, payload);
            return player.play();
        }

        this.playing = false;
        this.riffy.emit("queueEnd", player);
    }

    trackError(player, track, payload) {
        if (!track?.info) {
            this.riffy.emit("debug", `Player (${player.guildId}) received TrackExceptionEvent without a current track, exception received: ${inspect(payload.exception)}`);
        } else {
            this.riffy.emit("debug", `Player (${player.guildId}) has an exception/error while playing ${track.info.title} by ${track.info.author} this track, exception received: ${inspect(payload.exception)}`);
        }
        this.riffy.emit("trackError", player, track, payload);
        this.stop();
    }

    trackStuck(player, track, payload) {
        this.riffy.emit("trackStuck", player, track, payload);
        if (!track?.info) {
            this.riffy.emit("debug", `Player (${player.guildId}) received TrackStuckEvent without a current track for ${payload.thresholdMs}ms, stopping player...`);
        } else {
            this.riffy.emit("debug", `Player (${player.guildId}) has been stuck track ${track.info.title} by ${track.info.author} for ${payload.thresholdMs}ms, skipping track...`);
        }
        this.stop();
    }

    async socketClosed(player, payload) {
        if ([4015, 4009].includes(payload.code)) {
            this.send({
                guild_id: payload.guildId,
                channel_id: this.voiceChannel,
                self_mute: this.mute,
                self_deaf: this.deaf,
            });
        }

        this.riffy.emit("socketClosed", player, payload);
        if (!this.connection?.establishing) {
            // this._pausedBySocketClose = true;
            // await this.pause(true);
        }
        this.riffy.emit("debug", `Player (${player.guildId}) Voice Connection has been closed with code: ${payload.code}, Player might be paused(to any avoid track playing). some possible causes: Voice channel deleted, Or Client(Bot) was kicked`);
    }

    send(data) {
        this.riffy.send({ op: 4, d: data });
    }

    set(key, value) {
        return this.data[key] = value;
    }

    get(key) {
        return this.data[key];
    }

    /**
    * Clears All custom Data set on the Player
    */
    clearData() {
        for (const key in this.data) {
            if (this.data.hasOwnProperty(key)) {
                delete this.data[key];
            }
        }
        return this;
    }

    /**
     * Moves the player to a new node.
     * @param {import("./Node").Node} newNode The node to move the player to.
     * @throws {TypeError} If no `newNode` is provided.
     * @throws {Error} If `newNode` provided is not connected.
     * @throws {Error} If `newNode` provided is same as the Player's current Node.
     * @throws {Error} If the move fails after the destination setup has started, the player's playing flag will be set to false.
     */
    async moveTo(newNode) {
        if (!newNode) throw new TypeError("You must provide a node to move to.");
        if (!newNode.connected) throw new Error("The node you provided is not connected.");
        if (this.node === newNode) throw new Error("Player is already connected to this node.");

        this.migrating = true;
        let destinationSetupStarted = false;

        try {
            const oldNode = this.node;

            const { player, ...filterData } = this.filters;

            const state = {
                track: this.current,
                position: this.position,
                volume: this.volume,
                paused: this.paused,
                filters: filterData,
                voice: {
                    token: this.connection.voice.token,
                    endpoint: this.connection.voice.endpoint,
                    sessionId: this.connection.voice.sessionId,
                    channelId: this.connection.voiceChannel
                }
            };

            if (oldNode.connected) {
                await oldNode.rest.destroyPlayer(this.guildId);
            }

            this.node = newNode;
            destinationSetupStarted = true;

            await this.node.rest.updatePlayer({
                guildId: this.guildId,
                throwOnHttpError: true,
                data: {
                    voice: state.voice
                }
            });

            if (state.track) {
                await this.node.rest.updatePlayer({
                    guildId: this.guildId,
                    throwOnHttpError: true,
                    data: {
                        track: {
                            encoded: state.track.track,
                        },
                        position: state.position,
                        volume: state.volume,
                        paused: state.paused,
                        filters: state.filters
                    }
                });
            }
        } catch (error) {
            if (destinationSetupStarted) this.playing = false;
            throw error; 
        } finally {
            this.migrating = false;
        }

        return this;
    }

    #emitNodeLinkEvent(eventName, ...args) {

        if(!this.node.info?.isNodelink) return;

        this.riffy.emit("nodeLinkEvent", eventName, ...args);
    }
}

module.exports = { Player };