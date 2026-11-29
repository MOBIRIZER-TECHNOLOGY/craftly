/**
 * The server for shared designs (optional: the editor works without it). It holds one `Room` per shared design, lets people in
 * with a key (one key lets them edit, another only look), keeps what the rooms say to each connection ordered, saves a room
 * before acknowledging a change, and refuses what it cannot afford: a message or a body that is too big, a connection that sends too
 * many messages or too many bytes, or asks for the design too often, or does not read what it is sent; too many people in a room or
 * waiting at its door, too many connections, too many rooms, too many rooms made from one address in an hour. When it is given a
 * list of origins, it also refuses a page of any other origin that wants to connect or to change something.
 *
 * HTTP:  POST /api/rooms {design}        makes a room from a design: { room, editKey, viewKey, ownerKey } (the keys are shown once)
 *                                        (with `roomCreateKey` set, only for whoever shows that key in `x-craftly-create-key`)
 *        DELETE /api/rooms/:id           with the owner key in `x-craftly-key`: stops sharing and sends everyone away
 *        GET /api/health
 *        GET /metrics                    counters for a scraper, in the text format of Prometheus, and only when the server was given
 *                                        `metricsKey` (shown as `Authorization: Bearer ...`). Never for a page.
 *        GET /api/admin/rooms            for the operator, and only when the server was given `adminKey` (shown in
 *        DELETE /api/admin/rooms/:id     `x-craftly-admin-key`): which rooms there are, and removing one. Never for a page.
 *
 * A room lives until its owner stops sharing, or, when the server is told how long rooms may live (`roomTtlMs`), until nobody has
 * used it for that long: a sweep looks through the storage from time to time and removes such rooms the way "stop sharing" does.
 * With `accounts` set (ACCOUNTS=1), the addresses of accounts, teams and sync are answered too, under /api/auth/, /api/me,
 * /api/teams, /api/invites/ and /api/spaces/ (src/server/accounts, docs/ACCOUNTS.md), and the operator's under /api/admin/accounts.
 * WebSocket: /ws?room=<id>               then a join with the key as the first message, then the rest of src/collab/protocol.ts
 *
 * A room can also be BOUND to a design of a space (a team's design, opened live by its members without a link): made by
 * `POST /api/spaces/:s/designs/:id/live` (accounts/spaces.ts, `bind` below) from the design's current revision, joined with the
 * member's session instead of a key (the role in the team decides: owner and editor edit, a viewer looks), and written back to
 * the space as the next revision when it leaves memory or the server stops. Its id is derived from the space and the design, so
 * that the same design always finds the same room; its keys are random and never handed out, and a key is never taken in it.
 * While it is in memory the space refuses writes of that design's content (409 `live`). Removing a member, lowering them to a
 * viewer, deleting the team, disabling the person or ending their sessions sends their sockets away (close 4003).
 *
 * The keys are random and only their hashes are stored. The room's id is random too: a link with an id and a key is all it takes to
 * get in, so a link is a secret. The key is never in an address, which every server and proxy that it passes writes in a log: a browser
 * shows it in its first message, soon after it has connected, and a connection that does not is sent away.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  checkDesign,
  joinCredential,
  joinFeatures,
  MAX_KEY_LENGTH,
  replacedReason,
  type ClientMsg,
  type DeniedReason,
  type JoinMsg,
  type Role,
  type ServerMsg,
} from "@/collab/protocol";
import { cleanName } from "@/collab/presence";
import { DesignTooLarge, Room, type Peer } from "@/collab/room";
import type { Design } from "@/core/types";
import { ACCOUNT_CORS, createAccounts, type Accounts, type AccountsOptions, type LiveHooks } from "./accounts";
import { refuse } from "./accounts/context";
import type { TeamRole } from "./accounts/roles";
import { clientAddress, hourlyLimit } from "./address";
import {
  ASSET_ID,
  ASSET_LIMIT,
  MEDIA_TYPE,
  checkAsset,
  cors,
  foreign,
  pictureProblem,
  readBody,
  reply,
  replyBusy,
  replyTooBig,
  requestTarget,
  sameSecret,
  sha256,
  sha256Hex,
} from "./http";
import { createStaging } from "./staging";
import { createMetrics, METRICS_CONTENT_TYPE, type LabelOf } from "./metrics";
import { ROOM_ID, type LiveStorage, type RoomRecord } from "./storage";

export interface LiveServerOptions {
  storage: LiveStorage;
  /**
   * The origins that may call the HTTP interface from a page: "*", or a list (the page's own origin). None: no CORS headers.
   * A list is also a refusal: a request that makes, changes or removes something (POST, PUT, DELETE) and a WebSocket connection
   * are turned away when they name an origin that is not on it. A request that names no origin is not a page and is not refused.
   */
  allowOrigin?: string | string[];
  /**
   * A key that whoever makes a room must show, in the header `x-craftly-create-key` of `POST /api/rooms`. Not set (or empty):
   * anybody who reaches the server may make rooms. It is one shared secret for everybody the operator lets share, not an account;
   * joining a room, editing it and stopping it never ask for it.
   */
  roomCreateKey?: string;
  /**
   * The operator's key. Only with it is there anything under `/api/admin/`: a list of the rooms and the removal of one, for a
   * request that shows the key in the header `x-craftly-admin-key`. Not set (or empty): those addresses answer 404 like any other
   * that does not exist.
   */
  adminKey?: string;
  /**
   * The key of whatever collects the server's numbers. Only with it does `GET /metrics` answer, in the text format of
   * Prometheus, for a request that shows the key as `Authorization: Bearer <key>`. Not set (or empty): 404. The numbers name no
   * room and no person, but they say how much a server is used, and whoever may ask every second is given work to do.
   */
  metricsKey?: string;
  /** How many wrong operator keys one address may show in an hour; after that it is not listened to, also not with the right key. 0 for no limit. */
  wrongKeysPerHour?: number;
  /** How many rooms one address may make in an hour (every attempt counts); 0 for no limit. */
  roomCreatePerHour?: number;
  /**
   * Whether exactly one reverse proxy stands in front of the server. Only then is the address of a visitor taken from the last
   * entry of `X-Forwarded-For` (see `clientAddress`); otherwise the header is never read.
   */
  trustProxy?: boolean;
  /** The time, in milliseconds; a test gives its own clock. */
  now?: () => number;
  /**
   * How long a room may go unused before it is removed, in milliseconds. Not set, or 0: rooms are never removed for their age.
   * A room is used when it is saved (an edit, an image) and when somebody joins it; a room with somebody at it is never removed.
   */
  roomTtlMs?: number;
  /** How often the storage is looked through for rooms that have expired (and once when the server starts to listen). */
  sweepEveryMs?: number;
  /**
   * How often every socket seated in a bound room with a session is looked up again (5 minutes unless set): one whose session
   * ran out by its time, or that no longer lets its person in, is sent away (`no-access`, close 4003).
   */
  seatCheckEveryMs?: number;
  /** The most the images of one room may take in the storage, in bytes (they are kept as base64: 48 MiB hold 36 MiB of images). */
  maxRoomAssetBytes?: number;
  /** The largest clip or sound a room keeps, in bytes (100 MiB unless set): a larger one stays on the device that added it. */
  maxMediaBytes?: number;
  /** The most the clips and sounds of one room may take, in bytes (500 MiB unless set). */
  maxRoomMediaBytes?: number;
  /**
   * The most that clips and sounds on their way in may hold together, rooms and spaces alike (src/server/staging.ts), in bytes.
   * One more upload is answered 503 with a wait, before a byte of it is read. 2 GiB by default.
   */
  maxStagingBytes?: number;
  /**
   * The most WebSocket connections one address may have open at once (an IPv6 address counted by its /64, as for the hourly
   * limits). One more is refused before it is a connection. 200 by default: an office behind one address, each person with a
   * tab or two, and well short of `maxConnections`, so that one address cannot take every place.
   */
  maxConnectionsPerAddress?: number;
  /**
   * The most that may wait in memory to be sent, to all connections together, in bytes. Past it, the connections that have the
   * most waiting are dropped until it is under again (they come back by themselves). 1 GiB by default. Each connection has its
   * own limit too (`maxBufferedBytes`); this one keeps many slow readers from adding up to more than the machine has.
   */
  maxTotalBufferedBytes?: number;
  maxRooms?: number;
  maxPeersPerRoom?: number;
  /** The most a message from a browser may be, in bytes. */
  maxMessageBytes?: number;
  /** The most the design that makes a room may be, in bytes. */
  maxDesignBytes?: number;
  /** How long a room with nobody in it stays in memory. */
  idleCloseMs?: number;
  /** How long a connection may take to show its key (its first message) before it is sent away. */
  joinWaitMs?: number;
  /** How often every connection is pinged; one that has not answered by the next round is dropped. */
  heartbeatMs?: number;
  /** Messages a connection may send: a burst, then so many a second. */
  rate?: { burst: number; perSecond: number };
  /** Bytes a connection may send, beside the count of its messages: a burst, then so many a second. */
  byteRate?: { burst?: number; perSecond?: number };
  /** How often a connection may join, each of which sends it the whole design: a burst, then so many a second. */
  joinRate?: { burst?: number; perSecond?: number };
  /**
   * How often a connection may say where its person is (presence: a pointer, a selection): a burst, then so many a second.
   * What is more is dropped and the connection stays; see `handle` for how this stands beside `rate`.
   */
  presenceRate?: { burst?: number; perSecond?: number };
  /**
   * How much work a connection's edits may take on the server (`applyOps`, in elements and pages walked or copied): a burst,
   * then so much a second. A batch beyond what is left is refused (`rejected`, "too big to apply at once") and its connection
   * stays. Ordinary editing takes a small part of it; it is what keeps a stream of costly batches from holding every room.
   */
  workRate?: { burst?: number; perSecond?: number };
  /** The most a message may be before the connection has shown its key, in bytes; a join is tiny. A bigger one is not read. */
  maxUnjoinedMessageBytes?: number;
  /** The most that may wait to be sent to one connection, in bytes: one that reads slower than that is dropped. Twice `maxDesignBytes` unless set. */
  maxBufferedBytes?: number;
  /** The most connections at one time, to all rooms together. */
  maxConnections?: number;
  /** The most connections to one room that have not shown their key yet. */
  maxWaitingPerRoom?: number;
  /**
   * The most batches of edits that may wait in one room for their turn to be saved, and the most bytes of them together. A
   * connection that sends one more is closed with "try again later" (1013): its browser comes back by itself and sends again what
   * it had not heard about, so nothing is lost, and a room that cannot keep up does not hold more and more in memory.
   */
  maxQueuedBatches?: number;
  maxQueuedBytes?: number;
  /** The most batches saved with one write (group commit): what waits beyond them goes in the next write. */
  maxGroup?: number;
  /** How long an answer about the health of the storage is kept, so that not every `GET /api/health` writes to the disk. */
  healthCacheMs?: number;
  /**
   * Accounts, teams and sync (src/server/accounts, docs/ACCOUNTS.md). Not set: the server has none of it, and answers exactly as
   * it did before (the addresses are 404, the preflight names no `authorization` header).
   */
  accounts?: AccountsOptions;
}

export interface LiveServer {
  readonly http: Server;
  listen(port: number, host?: string): Promise<AddressInfo>;
  /** Saves every room and closes every connection. */
  close(): Promise<void>;
  /** The rooms that are in memory now. */
  rooms(): number;
}

const DEFAULTS = {
  maxRooms: 1000,
  maxPeersPerRoom: 50,
  maxMessageBytes: 4 * 1024 * 1024,
  maxDesignBytes: 16 * 1024 * 1024,
  idleCloseMs: 60_000,
  joinWaitMs: 10_000,
  heartbeatMs: 30_000,
  rate: { burst: 200, perSecond: 100 },
  byteRate: { burst: 8 * 1024 * 1024, perSecond: 1024 * 1024 },
  joinRate: { burst: 4, perSecond: 0.5 },
  presenceRate: { burst: 30, perSecond: 15 },
  // about 250 ms of one core at once, then 50 ms a second
  workRate: { burst: 100_000_000, perSecond: 20_000_000 },
  maxUnjoinedMessageBytes: 8 * 1024,
  maxConnections: 5000,
  maxWaitingPerRoom: 20,
  maxQueuedBatches: 1000,
  maxQueuedBytes: 64 * 1024 * 1024,
  maxGroup: 100,
  healthCacheMs: 5000,
  roomCreatePerHour: 10,
  wrongKeysPerHour: 10,
  sweepEveryMs: 60 * 60 * 1000,
  seatCheckEveryMs: 5 * 60 * 1000,
  maxRoomAssetBytes: 48 * 1024 * 1024,
  maxMediaBytes: 100 * 1024 * 1024,
  maxRoomMediaBytes: 500 * 1024 * 1024,
  maxStagingBytes: 2 * 1024 * 1024 * 1024,
  maxConnectionsPerAddress: 200,
  maxTotalBufferedBytes: 1024 * 1024 * 1024,
};
const DAY = 24 * 60 * 60 * 1000;
/** The rooms in one answer to the operator: so many unless asked otherwise, and never more than the second. */
const ADMIN_PAGE = 100;
const ADMIN_PAGE_MAX = 500;

/** A burst and a rate, with what was not given (or given as undefined, as a setting that is not set is) taken from the default. */
/**
 * The connections to drop so that what waits to be sent to all of them together is under `limit`: those with the most waiting
 * first, and none when it is under already.
 */
export function overBudget<T extends { bufferedAmount: number }>(connections: Iterable<T>, limit: number): T[] {
  const all = [...connections];
  let total = all.reduce((sum, c) => sum + c.bufferedAmount, 0);
  if (total <= limit) return [];
  const out: T[] = [];
  for (const c of all.sort((a, b) => b.bufferedAmount - a.bufferedAmount)) {
    if (total <= limit || c.bufferedAmount === 0) break;
    total -= c.bufferedAmount;
    out.push(c);
  }
  return out;
}

const bucket = (given: { burst?: number; perSecond?: number } | undefined, standard: { burst: number; perSecond: number }) => ({
  burst: given?.burst ?? standard.burst,
  perSecond: given?.perSecond ?? standard.perSecond,
});

const CLIENT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const token = () => randomBytes(16).toString("base64url");
/** The size of a message in bytes: `ws` hands every message over as one Buffer (its `binaryType` is left as it comes, "nodebuffer"). */
const sizeOf = (data: RawData) => (data as Buffer).length;
const sameHash = (hex: string, key: string) => {
  const a = Buffer.from(hex, "hex");
  const b = sha256(key);
  return a.length === b.length && timingSafeEqual(a, b);
};

interface Loaded {
  id: string;
  room: Room;
  record: RoomRecord;
  /** Every connection that found the room, whether or not it has shown its key yet. */
  sockets: Set<WebSocket>;
  /** The connections that have shown a key: the people in the room. */
  members: Set<WebSocket>;
  /**
   * How many HTTP requests are at work on the room now. Such a request keeps this object over a wait (the body of an upload may
   * take minutes to arrive), so the room stays in memory until it is done: were it to leave and be read again meanwhile, the request
   * would go on with a copy that is no longer the room, and save it over what happened since.
   */
  pins: number;
  /** When the storage was last told that the room is in use: by a save, or by a note of a join (which is not written for every join). */
  usedAt: number;
  work: Promise<void>;
  /**
   * The batches of edits that arrived and wait for the next write (group commit), with their size in bytes. One job in `work`
   * takes them all while `draining`, so the edits are still saved in their turn among everything else the room does.
   */
  inbox: { peer: Peer; msg: Extract<ClientMsg, { t: "ops" }>; bytes: number }[];
  inboxBytes: number;
  draining: boolean;
  removed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** A bound room that is being written back to its space and let go: whoever looks for it waits for that (`find`). */
  leaving: boolean;
  /** In a bound room, the connections that came in with a session: whose it is (the hash of its token), and the role it gave. */
  seats: Map<WebSocket, Seat>;
}

interface Seat {
  userId: string;
  tokenHash: string;
  role: Role;
}

/** What a role in a team allows in a room: owners and editors edit, viewers look. */
const roomRole = (role: TeamRole): Role => (role === "viewer" ? "view" : "edit");
const UPLOAD = /^asset:([A-Za-z0-9_-]{1,128})$/;
/** The ids of the uploads a design names anywhere in it (`asset:<id>`: pictures, backgrounds, fills, clips, sounds), each once. */
function uploadsOf(value: unknown, into = new Set<string>(), depth = 0): string[] {
  if (typeof value === "string") {
    const found = UPLOAD.exec(value);
    if (found) into.add(found[1]);
  } else if (value && typeof value === "object" && depth < 64) {
    for (const item of Array.isArray(value) ? value : Object.values(value)) uploadsOf(item, into, depth + 1);
  }
  return [...into];
}

/** The id of the room bound to a design of a space: the same every time, so that the design always finds its room (also after a restart). */
const boundRoomId = (space: string, designId: string) => createHash("sha256").update(`craftly bound room\n${space}\n${designId}`).digest("base64url");
const boundKey = (space: string, designId: string) => `${space}\n${designId}`;
/** How often a join with a session looks the person up again when who may be in bound rooms changed while it looked. */
const SEAT_TRIES = 5;
/** The most messages that may wait for the answer to a join with a session (a browser sends a few at most before its welcome). */
const PENDING_MAX = 64;
/** What may wait before the room has even been read: no more than a small queue and 256 KiB of unauthenticated messages. */
const EARLY_MAX_BYTES = 256 * 1024;

export function createLiveServer(options: LiveServerOptions): LiveServer {
  const o = {
    ...options,
    maxRooms: options.maxRooms ?? DEFAULTS.maxRooms,
    maxPeersPerRoom: options.maxPeersPerRoom ?? DEFAULTS.maxPeersPerRoom,
    maxMessageBytes: options.maxMessageBytes ?? DEFAULTS.maxMessageBytes,
    maxDesignBytes: options.maxDesignBytes ?? DEFAULTS.maxDesignBytes,
    idleCloseMs: options.idleCloseMs ?? DEFAULTS.idleCloseMs,
    joinWaitMs: options.joinWaitMs ?? DEFAULTS.joinWaitMs,
    heartbeatMs: options.heartbeatMs ?? DEFAULTS.heartbeatMs,
    rate: { ...DEFAULTS.rate, ...options.rate },
    byteRate: bucket(options.byteRate, DEFAULTS.byteRate),
    joinRate: bucket(options.joinRate, DEFAULTS.joinRate),
    presenceRate: bucket(options.presenceRate, DEFAULTS.presenceRate),
    workRate: bucket(options.workRate, DEFAULTS.workRate),
    maxUnjoinedMessageBytes: options.maxUnjoinedMessageBytes ?? DEFAULTS.maxUnjoinedMessageBytes,
    maxBufferedBytes: options.maxBufferedBytes ?? 2 * (options.maxDesignBytes ?? DEFAULTS.maxDesignBytes),
    maxConnections: options.maxConnections ?? DEFAULTS.maxConnections,
    maxWaitingPerRoom: options.maxWaitingPerRoom ?? DEFAULTS.maxWaitingPerRoom,
    maxQueuedBatches: options.maxQueuedBatches ?? DEFAULTS.maxQueuedBatches,
    maxQueuedBytes: options.maxQueuedBytes ?? DEFAULTS.maxQueuedBytes,
    maxGroup: Math.max(1, options.maxGroup ?? DEFAULTS.maxGroup),
    healthCacheMs: options.healthCacheMs ?? DEFAULTS.healthCacheMs,
    roomCreatePerHour: options.roomCreatePerHour ?? DEFAULTS.roomCreatePerHour,
    wrongKeysPerHour: options.wrongKeysPerHour ?? DEFAULTS.wrongKeysPerHour,
    trustProxy: options.trustProxy ?? false,
    roomTtlMs: options.roomTtlMs ?? 0,
    sweepEveryMs: options.sweepEveryMs ?? DEFAULTS.sweepEveryMs,
    seatCheckEveryMs: options.seatCheckEveryMs ?? DEFAULTS.seatCheckEveryMs,
    maxRoomAssetBytes: options.maxRoomAssetBytes ?? DEFAULTS.maxRoomAssetBytes,
    maxMediaBytes: options.maxMediaBytes ?? DEFAULTS.maxMediaBytes,
    maxRoomMediaBytes: options.maxRoomMediaBytes ?? DEFAULTS.maxRoomMediaBytes,
    maxStagingBytes: options.maxStagingBytes ?? DEFAULTS.maxStagingBytes,
    maxConnectionsPerAddress: options.maxConnectionsPerAddress ?? DEFAULTS.maxConnectionsPerAddress,
    maxTotalBufferedBytes: options.maxTotalBufferedBytes ?? DEFAULTS.maxTotalBufferedBytes,
  };
  const now = options.now ?? Date.now;
  const roomsMade = hourlyLimit(o.roomCreatePerHour, now);
  const wrongKeys = hourlyLimit(o.wrongKeysPerHour, now);
  // what the server counts about itself (always counted: a few additions; shown only to whoever has the key for it)
  const metrics = createMetrics();
  // the clips and sounds on their way in, rooms and spaces together
  const staging = createStaging(o.maxStagingBytes);
  // A join is noted in the storage at most this often for a room, so that looking at a design does not write to the disk every
  // time: once a day, and more often when rooms live for less than four days, so that a room in use cannot expire between two notes.
  const noteUseEvery = o.roomTtlMs ? Math.min(DAY, o.roomTtlMs / 4) : DAY;
  const loaded = new Map<string, Loaded>();
  const loading = new Map<string, Promise<Loaded | null>>();
  const sockets = new Set<WebSocket>();
  /** How many connections each address has open now (`clientAddress`, so an IPv6 address by its /64). */
  const perAddress = new Map<string, number>();
  /** The bound rooms in memory, by space and design (`boundKey`); and the bindings at work, which count as live already. */
  const boundLoaded = new Map<string, Loaded>();
  const binding = new Map<string, Promise<string>>();
  /** Goes up whenever who may be in bound rooms may have changed: a join that looked somebody up meanwhile looks again. */
  let accessChanges = 0;
  const hooks: LiveHooks = {
    liveRoom: (space, designId) => liveRoom(space, designId),
    bind: (space, designId, current) => bind(space, designId, current),
    recheck: (scope) => recheck(scope),
    spaceGone: (space, designIds) => spaceGone(space, designIds),
    designGone: (space, designId) => dropOnDisk(space, [designId]),
  };
  const accounts: Accounts | null = options.accounts
    ? createAccounts(options.accounts, { allowOrigin: o.allowOrigin, trustProxy: o.trustProxy, now, maxDesignBytes: o.maxDesignBytes, live: hooks, staging })
    : null;

  let roomCreation = Promise.resolve();
  let closing = false;

  /* ---------------- rooms ---------------- */

  const enqueue = (l: Loaded, work: () => void | Promise<void>) => {
    const next = l.work.then(work);
    l.work = next.catch(() => undefined);
    return next;
  };

  /**
   * Takes a batch of edits for the room's next write. When no job for the inbox is in the room's queue, one is put there; it takes
   * what has arrived by its turn, at most `maxGroup`, applies it and saves it with one write (Room.receiveOps), and if more came
   * meanwhile it puts itself in the queue again. False when the room has as much waiting as it may: the caller closes the sender.
   */
  const accept = (l: Loaded, peer: Peer, msg: Extract<ClientMsg, { t: "ops" }>, bytes: number): boolean => {
    if (l.inbox.length >= o.maxQueuedBatches || l.inboxBytes + bytes > o.maxQueuedBytes) return false;
    l.inbox.push({ peer, msg, bytes });
    l.inboxBytes += bytes;
    if (!l.draining) drain(l);
    return true;
  };

  const drain = (l: Loaded) => {
    l.draining = true;
    void enqueue(l, async () => {
      const group = l.inbox.splice(0, o.maxGroup);
      for (const { bytes } of group) l.inboxBytes -= bytes;
      try {
        if (!l.removed && group.length) {
          metrics.count("edit_groups_total");
          await l.room.receiveOps(group);
        }
      } catch (error) {
        // the room has told every sender whose batch depended on this write that it was refused (Room.receiveOps)
        console.error("Craftly could not persist a shared edit", error);
      } finally {
        if (l.inbox.length && !l.removed) drain(l);
        else {
          l.draining = false;
          if (l.removed) {
            l.inbox.length = 0;
            l.inboxBytes = 0;
          }
        }
      }
    });
  };

  /**
   * Saves the record of a room. A room that an older server saved has its images inside its record; they are moved out first,
   * each into a place of its own, and the record is then written without them. Should the server stop between the two, the record
   * still holds them and the next save moves them again, over the same files: an image is in the record or beside it at every
   * moment, and when moving fails nothing is saved and the record is as it was.
   */
  const persist = async (l: Loaded, next: RoomRecord, designJson?: string) => {
    const { assets, ...record } = next;
    if (assets) for (const [assetId, asset] of Object.entries(assets)) await o.storage.saveAsset(l.id, assetId, asset);
    await saveRecord(l.id, record, designJson);
    l.record = record;
  };

  /** Writes the record of a room, and counts it: that it was written or could not be, and how long that took either way. */
  const saveRecord = async (id: string, record: RoomRecord, designJson?: string) => {
    const started = performance.now();
    try {
      await o.storage.save(id, record, designJson);
      metrics.count("saves_total");
    } catch (error) {
      metrics.count("save_failures_total");
      throw error;
    } finally {
      metrics.saveTook((performance.now() - started) / 1000);
    }
  };

  const open = (id: string, record: RoomRecord): Loaded => {
    const l: Loaded = {
      id,
      room: new Room(record.design, record.rev, record.seqs, { seen: record.seqSeen, floor: record.seqFloor, now }),
      record,
      sockets: new Set(),
      members: new Set(),
      pins: 0,
      usedAt: Number(record.updatedAt) || 0,
      work: Promise.resolve(),
      inbox: [],
      inboxBytes: 0,
      draining: false,
      removed: false,
      idleTimer: null,
      leaving: false,
      seats: new Map(),
    };
    if (record.bound) boundLoaded.set(boundKey(record.bound.space, record.bound.designId), l);
    l.room.commit = async (design, rev, seqs, memory) => {
      // the design is turned into text once: to be measured here, and the same text is what the storage writes
      const designJson = JSON.stringify(design);
      // (a group of edits too large to save at once is then saved one edit at a time, so that only an edit too large is refused)
      if (Buffer.byteLength(designJson) > o.maxDesignBytes) throw new DesignTooLarge();
      // (with the numbers of the clients goes what lets the room forget those that stayed away: src/collab/room.ts)
      const next = { ...l.record, design, rev, seqs, seqSeen: memory.seen, seqFloor: memory.floor, updatedAt: now() };
      await persist(l, next, designJson);
      l.usedAt = next.updatedAt;
    };
    l.room.onChange = () => metrics.count("batches_applied_total");
    loaded.set(id, l);
    return l;
  };

  const find = async (id: string): Promise<Loaded | null> => {
    if (!ROOM_ID.test(id)) return null;
    const have = loaded.get(id);
    if (have?.leaving) {
      // a bound room on its way back to its space: once it is there, the room is looked for again (on the disk, or gone)
      await have.work;
      return find(id);
    }
    if (have) {
      if (have.idleTimer) clearTimeout(have.idleTimer);
      have.idleTimer = null;
      return have;
    }
    const pending = loading.get(id);
    if (pending) return pending;
    const job = (async () => {
      const record = await o.storage.load(id);
      return record ? (loaded.get(id) ?? open(id, record)) : null;
    })().finally(() => loading.delete(id));
    loading.set(id, job);
    return job;
  };

  /**
   * Whether somebody keeps the room in memory: a request at work, or a connection, except one seated in a bound room to look
   * (a viewer). A viewer is in a room that somebody who may edit opened, and does not keep it: while it is in memory its space
   * refuses writes of the design, which is not a viewer's to cause. A connection that has not been seated yet keeps it.
   */
  const held = (l: Loaded) => {
    if (l.pins) return true;
    for (const ws of l.sockets) if (l.seats.get(ws)?.role !== "view") return true;
    return false;
  };

  const unloadLater = (l: Loaded) => {
    if (closing || l.removed || held(l) || l.idleTimer) return;
    l.idleTimer = setTimeout(() => {
      l.idleTimer = null;
      if (held(l)) return;
      void enqueue(l, () => leave(l));
    }, o.idleCloseMs);
  };

  /** Takes a room out of memory (and out of the bound rooms): the next visitor reads it again, or finds it gone. */
  const letGo = (l: Loaded) => {
    if (l.idleTimer) clearTimeout(l.idleTimer);
    l.idleTimer = null;
    if (loaded.get(l.id) === l) loaded.delete(l.id);
    const bound = l.record.bound;
    if (bound && boundLoaded.get(boundKey(bound.space, bound.designId)) === l) boundLoaded.delete(boundKey(bound.space, bound.designId));
  };

  /**
   * A room that nobody is at leaves memory, in its queue. A bound room is first written back to its space; once its design is
   * there, its record is removed (the next `POST …/live` makes it again from the space). When writing back fails, the record
   * stays on the disk with the room's copy, which is written back the next time the room leaves memory: nothing is lost. A
   * connection that came in meanwhile keeps the room in memory, in step with its space.
   */
  const leave = async (l: Loaded) => {
    if (held(l) || loaded.get(l.id) !== l) return;
    if (l.record.bound && !l.removed) {
      l.leaving = true;
      try {
        const inStep = await writeBack(l);
        if (held(l)) return;
        if (inStep) {
          await o.storage.remove(l.id);
          l.removed = true;
        }
      } catch (error) {
        console.error(`Craftly wrote the live design of the room ${l.id} back to its space, and could not remove the room`, error);
      } finally {
        l.leaving = false;
      }
    }
    letGo(l);
    // the viewers left in a bound room that nobody who may edit is in: the room is gone (and they may open the design from the space)
    for (const s of l.sockets) {
      send(s, { t: "denied", reason: "not-found" });
      s.close(4004, "gone");
    }
  };

  /**
   * Writes the design of a bound room back to its space as the next revision (accounts/spaces.ts `writeBack`: the space's queue,
   * its checks and its quota), when the room has changed since it was made or last written back. In the room's queue. True when
   * the room and its space are in step afterwards, and the room may go: written back; or kept as a new design because the space
   * moved on past the revision the room was made from (never over the newer revision); or there is nothing to write back to (its
   * design or its space is gone: the room is dropped). False when it could not be written: the room keeps its copy (in memory and
   * in its record on the disk), the failure is counted and written to the log.
   */
  const writeBack = async (l: Loaded): Promise<boolean> => {
    const bound = l.record.bound;
    if (!bound || l.record.rev === bound.roomRev) return true;
    try {
      if (!accounts) throw new Error("this server has no accounts (ACCOUNTS=1) to write the design back to");
      const design = l.record.design as unknown as Record<string, unknown>;
      const done = await accounts.bound.writeBack(bound.space, bound.designId, design, bound.title, bound.rev);
      if (done.gone) {
        metrics.count("write_backs_dropped_total");
        console.error(`Craftly dropped the live design of the room ${l.id}: its design or its space is gone`);
        l.record = { ...l.record, bound: { ...bound, roomRev: l.record.rev } };
        return true;
      }
      metrics.count("write_backs_total");
      await keepFiles(l, bound.space);
      if (done.copy) {
        // the room's copy is a design of its own now; the room is no longer the design's (`rev` stays: anything more is a copy too)
        metrics.count("write_back_copies_total");
        l.record = { ...l.record, bound: { ...bound, roomRev: l.record.rev } };
      } else l.record = { ...l.record, bound: { ...bound, rev: done.rev, roomRev: l.record.rev, title: String(l.record.design.title) } };
      return true;
    } catch (error) {
      metrics.count("write_back_failures_total");
      console.error(`Craftly could not write the live design of the room ${l.id} back to its space; the room keeps it and tries again when it next leaves memory`, error);
      return false;
    }
  };

  /**
   * Brings the pictures, clips and sounds the room's design uses into its space, those the space has not got: they were added while
   * the design was edited live, so they went to the room, and a member who opens the design from the space needs them there. One
   * that cannot be kept there (the space is full, a clip too large) is written to the log and stays the room's; the design is
   * written back all the same, as an upload of a device that the space refuses leaves the design as it is.
   */
  const keepFiles = async (l: Loaded, space: string) => {
    if (!accounts) return;
    const missing = await accounts.bound.missingFiles(space, uploadsOf(l.record.design));
    for (const assetId of missing) {
      try {
        const picture = (await o.storage.loadAsset(l.id, assetId)) ?? (l.record.assets && Object.hasOwn(l.record.assets, assetId) ? l.record.assets[assetId] : null);
        let kept: boolean | null = null;
        if (picture) kept = await accounts.bound.keepPicture(space, assetId, picture);
        else {
          const clip = await o.storage.mediaInfo(l.id, assetId);
          if (clip) kept = await accounts.bound.keepClip(space, assetId, clip.mime, clip.size, o.storage.mediaStream(l.id, assetId));
        }
        if (kept === false) {
          metrics.count("write_back_files_refused_total");
          console.error(`Craftly could not keep the upload ${assetId} of the room ${l.id} in its space (it is full, or the upload is too large); the room keeps it`);
        }
      } catch (error) {
        metrics.count("write_back_files_refused_total");
        console.error(`Craftly could not bring the upload ${assetId} of the room ${l.id} into its space`, error);
      }
    }
  };

  /**
   * Notes in the storage that the room is in use now, which is what keeps it from expiring. The storage keeps the time with the
   * room (the time of its file) and does not read or write the room for it. It takes its turn in the room's queue, so that it never
   * meets a save of the same file, and a failure is written down and is nobody's problem but the operator's.
   */
  const noteUse = (l: Loaded) => {
    l.usedAt = now();
    enqueue(l, () => (l.removed ? undefined : o.storage.touch(l.id, l.usedAt))).catch((error: unknown) => {
      console.error(`Craftly could not note that the shared design ${l.id} is in use`, error);
    });
  };

  /**
   * Forgets a room and sends away whoever is at it: what "stop sharing" does, and what happens to a room that has expired. It runs
   * in the room's queue. When the storage cannot remove the room this throws, and the room is as it was.
   */
  const forget = async (l: Loaded, why: "rooms_removed_total" | "rooms_expired_total") => {
    await o.storage.remove(l.id);
    metrics.count(why);
    l.removed = true;
    letGo(l);
    for (const s of l.sockets) {
      send(s, { t: "denied", reason: "not-found" });
      s.close(4004, "gone");
    }
  };

  /* ---------------- expiry ---------------- */

  /**
   * Removes the rooms that nobody has used for longer than rooms may live. The storage says when each was last used without
   * reading it; only a room that has expired is read, once, because it is removed the way a person would remove it: through
   * `find` and its queue, so that somebody who arrives at the same moment meets either the room or its absence, and never half
   * of each. A room with somebody at it (a connection, a request at work) has not expired whatever the storage says: it is noted
   * as used now. A room that cannot be read or removed is written down and left; the next round tries again.
   */
  const sweep = async () => {
    const before = now() - o.roomTtlMs;
    for (const { id, usedAt } of await o.storage.list()) {
      if (closing) return;
      if (usedAt > before) continue;
      try {
        const l = await find(id);
        if (!l) continue; // removed since the list was made
        await enqueue(l, async () => {
          if (l.removed) return;
          if (l.sockets.size || l.pins) {
            l.usedAt = now();
            await o.storage.touch(id, l.usedAt);
          } else if (!l.record.bound) await forget(l, "rooms_expired_total");
          // A bound room on the disk is one whose design could not be written back to its space: it does not expire, it is
          // let go below (`unloadLater`), which tries to write it back once more and removes it when that works.
        });
        unloadLater(l);
      } catch (error) {
        console.error(`Craftly could not remove the expired shared design ${id}`, error);
      }
    }
  };
  let sweeping: Promise<void> | null = null;
  const sweepNow = () => {
    if (!o.roomTtlMs || sweeping || closing) return;
    sweeping = sweep()
      .catch((error: unknown) => console.error("Craftly could not look for shared designs that have expired", error))
      .finally(() => {
        sweeping = null;
      });
  };
  const sweeper = setInterval(sweepNow, o.sweepEveryMs);
  sweeper.unref();

  /* ---------------- rooms bound to designs of spaces ---------------- */

  /** The room bound to a design while it is in memory or being made: the space refuses to write the design meanwhile. */
  const liveRoom = (space: string, designId: string): string | null => {
    const key = boundKey(space, designId);
    return boundLoaded.has(key) || binding.has(key) ? boundRoomId(space, designId) : null;
  };

  /** The room bound to a design, made when needed; one binding of a design at a time, and a second asker gets the same answer. */
  const bind = (space: string, designId: string, current: () => Promise<{ design: Record<string, unknown>; rev: number }>): Promise<string> => {
    const key = boundKey(space, designId);
    const running = binding.get(key);
    if (running) return running;
    const job = makeBound(space, designId, current).finally(() => binding.delete(key));
    binding.set(key, job);
    return job;
  };

  /**
   * The room of a design: the one in memory (waiting while it leaves, and looking again); else the one on the disk (whose design
   * could not be written back, and is newer than the space's); else a new one, made from the design as the space holds it now,
   * which `current` reads in the space's queue after whatever write was there first (from the start of the binding the space
   * refuses new ones: `liveRoom`). The room then waits `idleCloseMs` for its first visitor, as any room with nobody in it does.
   */
  const makeBound = async (space: string, designId: string, current: () => Promise<{ design: Record<string, unknown>; rev: number }>): Promise<string> => {
    const id = boundRoomId(space, designId);
    if (closing) throw refuse(503, "busy", "the server is stopping; try again in a moment");
    let fresh: { design: Record<string, unknown>; rev: number } | null = null;
    const found = await find(id);
    if (found) {
      const was = found.record.bound;
      if (!was) throw new Error(`the room ${id} has the id of a bound room and is not one`);
      if (found.sockets.size || found.pins) {
        unloadLater(found);
        return id;
      }
      fresh = await current();
      if (fresh.rev === was.rev) {
        unloadLater(found);
        return id;
      }
      // A room on the disk from before its space moved on: the server stopped while it was in use or being made, or it was kept
      // because writing it back failed, and the space took writes meanwhile (only a room in memory holds them off). Its copy, if
      // it has one of its own, never goes over the newer revision: writing back keeps it as a new design, "(edited live)". Then
      // the room goes, and is made again from the space. (When writing back fails, the room as it is is opened.)
      await enqueue(found, async () => {
        if (found.removed || found.sockets.size || found.pins || !(await writeBack(found))) return;
        if (found.sockets.size || found.pins) return;
        await o.storage.remove(id);
        found.removed = true;
        letGo(found);
      });
      if (!found.removed) {
        unloadLater(found);
        return id;
      }
    }
    fresh ??= await current();
    const { live: _live, ...design } = fresh.design;
    // one room made at a time, as by `createRoom`, so that the count of rooms is exact at the limit
    const previous = roomCreation;
    let release!: () => void;
    roomCreation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (closing) throw refuse(503, "busy", "the server is stopping; try again in a moment");
      if ((await o.storage.count()) >= o.maxRooms) throw refuse(503, "full", "this server holds as many shared designs as it may");
      const at = now();
      // keys of nobody: they are made, hashed and forgotten, so that no key ever lets anybody into this room
      await saveRecord(id, {
        design: design as unknown as Design,
        rev: 0,
        seqs: {},
        editHash: sha256(token()).toString("hex"),
        viewHash: sha256(token()).toString("hex"),
        createdAt: at,
        updatedAt: at,
        bound: { space, designId, rev: fresh.rev, roomRev: 0, title: String(design.title) },
      });
      metrics.count("bound_rooms_made_total");
    } finally {
      release();
    }
    const made = await find(id);
    if (!made) throw new Error(`the bound room ${id} was made and is not there`);
    unloadLater(made);
    return id;
  };

  /**
   * Who may be in bound rooms may have changed (accounts: a role, a removal, a session ended, a person disabled). Every socket
   * that came in with a session and is in scope is looked up again; one whose session no longer lets its person into the space,
   * or lets them only look where they edited, is sent away with `no-access` and close 4003. (A browser then asks again, and one
   * that may still look comes back as a viewer: the room cannot change the role of somebody who is in it.) One that now may do
   * more is left as it is. A lookup that fails sends the socket away too: when in doubt, nobody stays.
   */
  const recheck = (scope: { space?: string; userId?: string }) => {
    accessChanges++;
    lookAgain(scope);
  };

  /**
   * Looks up again every seat in scope (`recheck`). Also every `seatCheckEveryMs` for all of them: a session that runs out by its
   * time (30 days without use, 180 at most) changes nothing anybody could be told of, and a socket that came in with it goes then.
   * Looking again is not a use of the session, which a browser's requests are (its sync, every minute): a socket alone does not
   * keep a session alive.
   */
  const lookAgain = (scope: { space?: string; userId?: string }) => {
    if (!accounts) return;
    const bound = accounts.bound;
    for (const l of boundLoaded.values()) {
      const space = (l.record.bound as NonNullable<RoomRecord["bound"]>).space;
      if (scope.space !== undefined && space !== scope.space) continue;
      for (const [ws, seat] of l.seats) {
        if (scope.userId !== undefined && seat.userId !== scope.userId) continue;
        bound.roleInSpace(seat.tokenHash, space, false).then(
          (found) => {
            if (!found || found.userId !== seat.userId || (seat.role === "edit" && roomRole(found.role) !== "edit")) revoke(l, ws);
          },
          (error: unknown) => {
            console.error(`Craftly could not look up a person in the room ${l.id} again, and sends them away`, error);
            revoke(l, ws);
          },
        );
      }
    }
  };

  const revoke = (l: Loaded, ws: WebSocket) => {
    if (!l.seats.delete(ws)) return;
    metrics.countBy("connections_closed_total", "revoked");
    deny(ws, "no-access");
  };

  const seatChecker = setInterval(() => lookAgain({}), o.seatCheckEveryMs);
  seatChecker.unref();

  /** Removes a bound room without writing it back, in its queue, and sends away everybody in it (`no-access`, close 4003). */
  const drop = (l: Loaded) =>
    enqueue(l, async () => {
      if (l.removed) return;
      await o.storage.remove(l.id);
      metrics.count("rooms_removed_total");
      l.removed = true;
      letGo(l);
      for (const s of l.sockets) deny(s, "no-access");
    }).catch((error: unknown) => console.error(`Craftly could not remove the room ${l.id} of a design or space that is gone`, error));

  /**
   * A space is gone (its team was deleted, or its person): its bound rooms have nowhere to go back to. Those in memory are
   * dropped (`drop`), and so are those kept on the disk (`dropOnDisk`), which would otherwise count towards `maxRooms` for good.
   */
  const spaceGone = (space: string, designIds: readonly string[]) => {
    accessChanges++;
    for (const l of [...boundLoaded.values()]) if ((l.record.bound as NonNullable<RoomRecord["bound"]>).space === space) void drop(l);
    dropOnDisk(space, designIds);
  };

  /**
   * Drops the bound rooms of these designs of a space that are on the disk and not in memory (kept because writing them back
   * failed, or left by a server that stopped): their design was deleted for good, or their space is gone. A few are looked for by
   * their ids; many, among the rooms the storage lists.
   */
  const dropOnDisk = (space: string, designIds: readonly string[]) => {
    if (!designIds.length) return;
    const wanted = new Set(designIds.map((designId) => boundRoomId(space, designId)));
    void (async () => {
      const ids = wanted.size <= 20 ? [...wanted] : (await o.storage.list()).map(({ id }) => id).filter((id) => wanted.has(id));
      for (const id of ids) {
        const l = await find(id);
        if (l?.record.bound?.space === space) await drop(l);
      }
    })().catch((error: unknown) => console.error(`Craftly could not look for the rooms of designs of ${space} that are gone`, error));
  };

  /** Runs what an HTTP request does with a room, which stays in memory for as long as that takes and may leave it afterwards. */
  const pinned = async (l: Loaded, work: () => Promise<void>) => {
    l.pins++;
    try {
      await work();
    } finally {
      l.pins--;
      unloadLater(l);
    }
  };

  /* ---------------- HTTP (the helpers are in http.ts) ---------------- */

  const createRoom = async (req: IncomingMessage, res: ServerResponse) => {
    // Asked before the body is read: reading and checking up to 16 MiB is the work that an address with no allowance left is not
    // given. Every attempt counts, also one that is then refused for another reason.
    const wait = roomsMade.take(clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], o.trustProxy));
    if (wait) {
      res.setHeader("retry-after", String(wait));
      return reply(res, 429, { error: "too many shared designs were started from this address; try again later" });
    }
    // The key for making rooms, when the server has one, is asked for here: after the count above, so that guessing it is limited
    // to the rooms an address may make in an hour, and before the body, which nobody without the key has the server read. It is
    // taken from its header only (an address ends up in the logs of every proxy), compared in constant time, and never written
    // anywhere. The two answers have a `code`, by which the editor knows to ask the person for the key.
    if (o.roomCreateKey) {
      const shown = req.headers["x-craftly-create-key"];
      if (!shown) return reply(res, 401, { error: "this server asks for a key to start sharing", code: "create-key-needed" });
      if (!sameSecret(o.roomCreateKey, shown)) return reply(res, 403, { error: "that key to start sharing is not right", code: "create-key-wrong" });
    }
    const text = await readBody(req, o.maxDesignBytes);
    if (text === null) return replyTooBig(req, res, { error: "the design is too big" });
    let body: { design?: Design };
    try {
      body = JSON.parse(text) as { design?: Design };
    } catch {
      return reply(res, 400, { error: "the body is not JSON" });
    }
    const design = body?.design;
    if (!design || typeof design !== "object" || !Array.isArray(design.pages) || design.pages.length < 1 || design.pages.length > 500) {
      return reply(res, 400, { error: "send { design } with at least one page" });
    }
    // A design is acceptable when a browser would accept it as a welcome: the same check of everything in it as for a batch, but not
    // the limit of what one batch may carry, which a design that many batches built up can exceed. Its size in bytes bounds it.
    const problem = checkDesign(design);
    if (problem) return reply(res, 400, { error: problem });
    const previous = roomCreation;
    let release!: () => void;
    roomCreation = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (closing || (await o.storage.count()) >= o.maxRooms) return reply(res, 503, { error: "this server holds as many shared designs as it may" });
      const id = randomBytes(16).toString("base64url");
      const editKey = token();
      const viewKey = token();
      const ownerKey = token();
      const { live: _live, ...content } = design;
      const at = now();
      const shared: Design = { ...content, id, createdAt: at, updatedAt: at, folderId: null, starred: false, trashedAt: null };
      await saveRecord(id, {
        design: shared,
        rev: 0,
        seqs: {},
        editHash: sha256(editKey).toString("hex"),
        viewHash: sha256(viewKey).toString("hex"),
        ownerHash: sha256(ownerKey).toString("hex"),
        createdAt: at,
        updatedAt: at,
      });
      metrics.count("rooms_created_total");
      reply(res, 201, { room: id, editKey, viewKey, ownerKey });
    } finally {
      release();
    }
  };

  const deleteRoom = async (id: string, req: IncomingMessage, res: ServerResponse) => {
    const l = await find(id);
    const key = req.headers["x-craftly-key"];
    if (!l) return reply(res, 404, { error: "no such shared design" });
    if (typeof key !== "string" || !l.record.ownerHash || !sameHash(l.record.ownerHash, key)) {
      unloadLater(l);
      return reply(res, 403, { error: "only the owner can stop sharing" });
    }
    await enqueue(l, async () => {
      if (l.removed) return reply(res, 404, { error: "no such shared design" });
      await forget(l, "rooms_removed_total");
      reply(res, 200, { ok: true });
    });
  };

  const roomAsset = async (id: string, assetId: string, req: IncomingMessage, res: ServerResponse) => {
    const l = await find(id);
    if (!l || l.removed) return reply(res, 404, { error: "no such shared design" });
    await pinned(l, () => roomAssetIn(l, assetId, req, res));
  };

  const roomAssetIn = async (l: Loaded, assetId: string, req: IncomingMessage, res: ServerResponse) => {
    const id = l.id;
    // a bound room's pictures are for the members of its space, with their session as for any request of theirs; a link's, for its key
    const role = l.record.bound ? await sessionRole(l, req.headers.authorization) : roleOf(l, req.headers["x-craftly-key"]);
    if (!role || (req.method === "PUT" && role !== "edit")) return reply(res, 403, { error: "this link cannot access the requested image" });
    if (!ASSET_ID.test(assetId)) return reply(res, 400, { error: "invalid image id" });
    // an image is beside the record of its room, or still inside the record of a room that an older server saved
    const inside = () => (l.record.assets && Object.hasOwn(l.record.assets, assetId) ? l.record.assets[assetId] : undefined);
    const existing = async () => inside() ?? (await o.storage.loadAsset(id, assetId));
    if (req.method === "GET") {
      const asset = await existing();
      return asset ? reply(res, 200, asset) : reply(res, 404, { error: "no such shared image" });
    }
    const body = await readBody(req, ASSET_LIMIT + 100);
    // (answered the way a clip that is too big is: the rest of the body is not read)
    if (body === null) return replyTooBig(req, res, { error: "this shared image is too large" });
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return reply(res, 400, { error: "invalid image data" });
    }
    const asset = checkAsset(parsed);
    if (!asset) return reply(res, 400, { error: "invalid image data or format" });
    // what is inside, as a space checks it: the others' browsers draw what one person uploads
    const problem = pictureProblem(asset);
    if (problem) return reply(res, 400, { error: problem });
    const { mime, base64 } = asset;
    await enqueue(l, async () => {
      // The body may have taken minutes. Only the room that is in memory now may be saved: not one that was stopped meanwhile, and
      // not a copy that memory let go of (which being pinned rules out; it is asked all the same, because saving such a copy would
      // undo every edit since, and bring a deleted room back with its keys).
      if (l.removed || loaded.get(id) !== l) return reply(res, 404, { error: "no such shared design" });
      const have = await existing();
      if (have) return have.mime === mime && have.base64 === base64 ? reply(res, 200, { ok: true }) : reply(res, 409, { error: "image id already in use" });
      // what the room holds already: its files, and what an older server left inside its record
      const held = Object.values(l.record.assets ?? {}).reduce((sum, image) => sum + image.base64.length, await o.storage.assetBytes(id));
      if (held + base64.length > o.maxRoomAssetBytes) return reply(res, 413, { error: "this room has reached its image storage limit" });
      // the record is written only when it still holds images of its own, to move them out; otherwise an upload is one new file
      if (l.record.assets) await persist(l, l.record);
      await o.storage.saveAsset(id, assetId, { mime, base64 });
      reply(res, 201, { ok: true });
      // an image is use of the room, which the time of the room's file says; the image did not write that file
      noteUse(l);
    });
  };

  /* ---------------- clips and sounds ---------------- */

  const roomMedia = async (id: string, assetId: string, req: IncomingMessage, res: ServerResponse) => {
    const l = await find(id);
    if (!l || l.removed) return reply(res, 404, { error: "no such shared design" });
    await pinned(l, () => roomMediaIn(l, assetId, req, res));
  };

  /**
   * A clip or a sound of a room (docs/COLLABORATION.md, "Clips and sounds"). Unlike a picture it travels as itself, not as base64 in
   * JSON: it may be a hundred megabytes, so it is streamed to the storage as it comes and from it as it is read. PUT gives its type
   * (MEDIA_TYPE) and its size up front, which is weighed against the limits before a byte is read; GET and HEAD give it back
   * under that type, as a download and never as a page. The same keys and sessions as for pictures.
   */
  const roomMediaIn = async (l: Loaded, assetId: string, req: IncomingMessage, res: ServerResponse) => {
    const id = l.id;
    const role = l.record.bound ? await sessionRole(l, req.headers.authorization) : roleOf(l, req.headers["x-craftly-key"]);
    if (!role || (req.method === "PUT" && role !== "edit")) return reply(res, 403, { error: "this link cannot access the requested clip" });
    if (!ASSET_ID.test(assetId)) return reply(res, 400, { error: "invalid clip id" });
    if (req.method === "GET" || req.method === "HEAD") {
      const info = await o.storage.mediaInfo(id, assetId);
      if (!info) return reply(res, 404, { error: "no such shared clip" });
      res.statusCode = 200;
      res.setHeader("content-type", info.mime);
      res.setHeader("content-length", String(info.size));
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("content-disposition", "attachment");
      if (req.method === "HEAD") return void res.end();
      const stream = o.storage.mediaStream(id, assetId);
      stream.on("error", (error) => {
        console.error(`Craftly could not read the clip ${assetId} of the shared design ${id}`, error);
        res.destroy();
      });
      return void stream.pipe(res);
    }
    const mime = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();
    if (!MEDIA_TYPE.test(mime)) return reply(res, 415, { error: "only clips and sounds are shared this way" });
    const declared = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(declared) || declared <= 0) return reply(res, 411, { error: "the size of the clip must be given" });
    if (declared > o.maxMediaBytes) return replyTooBig(req, res, { error: "this clip is too large to share", limit: o.maxMediaBytes });
    // what the room holds, and what is on its way into it now (src/server/staging.ts)
    if ((await o.storage.mediaBytes(id)) + staging.reserved(id) + declared > o.maxRoomMediaBytes) {
      return replyTooBig(req, res, { error: "this room has reached its storage limit for clips and sounds", limit: o.maxRoomMediaBytes });
    }
    if (!staging.reserve(id, declared)) {
      metrics.countBy("uploads_refused_total", "busy");
      return replyBusy(req, res, { error: "the server is receiving as much as it can now: try again in a moment" });
    }
    try {
      await receiveRoomMedia(l, assetId, mime, declared, req, res);
    } finally {
      staging.release(id, declared);
    }
  };

  /** The rest of `roomMediaIn`, once the clip's size is reserved: its bytes, and then its place in the room. */
  const receiveRoomMedia = async (l: Loaded, assetId: string, mime: string, declared: number, req: IncomingMessage, res: ServerResponse) => {
    const id = l.id;
    // the bytes come as they come, which may take minutes; the room is changed only once they are all there
    const staged = await o.storage.stageMedia(id, req, declared);
    if (!staged) return replyTooBig(req, res, { error: "the clip was longer than it said" });
    if (staged.size !== declared) {
      await o.storage.dropMedia(id, staged);
      return reply(res, 400, { error: "the clip did not arrive whole" });
    }
    await enqueue(l, async () => {
      // what to answer; a received clip that is not kept is thrown away before the answer goes
      let answer: [number, unknown];
      try {
        const have = l.removed || loaded.get(id) !== l ? null : await o.storage.mediaInfo(id, assetId);
        if (l.removed || loaded.get(id) !== l) answer = [404, { error: "no such shared design" }];
        else if (have) answer = have.sha256 === staged.sha256 && have.mime === mime ? [200, { ok: true }] : [409, { error: "clip id already in use" }];
        // weighed again: another clip may have come in meanwhile
        else if ((await o.storage.mediaBytes(id)) + staged.size > o.maxRoomMediaBytes) {
          answer = [413, { error: "this room has reached its storage limit for clips and sounds", limit: o.maxRoomMediaBytes }];
        } else {
          await o.storage.commitMedia(id, assetId, staged, mime);
          reply(res, 201, { ok: true });
          noteUse(l);
          return;
        }
      } catch (error) {
        await o.storage.dropMedia(id, staged);
        throw error;
      }
      await o.storage.dropMedia(id, staged);
      reply(res, ...answer);
    });
  };

  /* ---------------- the operator ---------------- */

  /**
   * Whether a request may use something that is the operator's: it shows the secret. Otherwise the request is answered here.
   * Without a secret on the server there is no such thing (404). A request that names an origin comes from a page, and these
   * are for a terminal: it is refused whatever the origin, and no CORS header is ever sent, so no page can read an answer either.
   * An address that showed a wrong secret ten times in an hour is not listened to for the rest of it, not with the right one
   * either, or guessing would only be slowed down for the guesses that fail. A right secret is not counted.
   */
  const operator = (req: IncomingMessage, res: ServerResponse, secret: string | undefined, shown: unknown): boolean => {
    const refuse = (status: number, error: string) => {
      reply(res, status, { error });
      return false;
    };
    if (!secret) return refuse(404, "not found");
    if (req.headers.origin !== undefined) return refuse(403, "this is not for a page: ask from a terminal, without an Origin header");
    const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], o.trustProxy);
    const wait = wrongKeys.wait(address);
    if (wait) {
      res.setHeader("retry-after", String(wait));
      return refuse(429, "too many wrong keys from this address; try again later");
    }
    if (!sameSecret(secret, shown)) {
      wrongKeys.take(address);
      return refuse(401, "this needs the operator's key");
    }
    return true;
  };

  /**
   * The rooms, in the order of their ids, a page at a time (`limit`, and `after` with the id the page before ended on). For each:
   * its title, when it was made and last used, how many bytes its design and its images take, and how many people are in it now.
   * Nothing that lets anybody in is listed: the server has no keys, and their hashes stay where they are. Each room of the page
   * is read for this (the storage knows ids and times only), so a page is work; a room that cannot be read is listed as such.
   */
  const adminList = async (url: URL, res: ServerResponse) => {
    const asked = url.searchParams.get("limit");
    const limit = asked === null ? ADMIN_PAGE : Number(asked);
    const after = url.searchParams.get("after") ?? "";
    if (!Number.isSafeInteger(limit) || limit < 1) return reply(res, 400, { error: "limit is a whole number, 1 or more" });
    if (after && !ROOM_ID.test(after)) return reply(res, 400, { error: "after is the id of a room" });
    const all = (await o.storage.list()).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const rest = all.filter((room) => room.id > after);
    const page = rest.slice(0, Math.min(limit, ADMIN_PAGE_MAX));
    const rooms: unknown[] = [];
    for (const { id, usedAt } of page) {
      const l = loaded.get(id);
      const people = l?.members.size ?? 0;
      try {
        const record = l ? l.record : await o.storage.load(id);
        if (!record) continue; // removed since the storage was asked
        const inside = Object.values(record.assets ?? {}).reduce((sum, image) => sum + image.base64.length, 0);
        rooms.push({
          id,
          title: String(record.design.title),
          createdAt: record.createdAt,
          usedAt: Math.max(usedAt, l?.usedAt ?? 0),
          designBytes: Buffer.byteLength(JSON.stringify(record.design)),
          imageBytes: inside + (await o.storage.assetBytes(id)),
          mediaBytes: await o.storage.mediaBytes(id),
          people,
        });
      } catch (error) {
        console.error(`Craftly could not read the shared design ${id} for the list of rooms`, error);
        rooms.push({ id, usedAt, people, error: "this room cannot be read" });
      }
    }
    reply(res, 200, { rooms, total: all.length, next: rest.length > page.length ? page[page.length - 1].id : null });
  };

  /**
   * Removes a room for the operator, the way "stop sharing" does for its owner: through the room's queue, and everybody at it is
   * sent away. A room that cannot be read cannot be reached that way, and nobody can be in it: its files are removed as they are,
   * which is the one way to be rid of a damaged room short of going to the disk.
   */
  const adminRemove = async (id: string, res: ServerResponse) => {
    if (!ROOM_ID.test(id)) return reply(res, 404, { error: "no such shared design" });
    let l: Loaded | null;
    try {
      l = await find(id);
    } catch (error) {
      console.error(`Craftly removes the shared design ${id}, which cannot be read, for the operator`, error);
      await o.storage.remove(id);
      metrics.count("rooms_removed_total");
      return reply(res, 200, { ok: true });
    }
    if (!l) return reply(res, 404, { error: "no such shared design" });
    await enqueue(l, async () => {
      if (l.removed) return reply(res, 404, { error: "no such shared design" });
      await forget(l, "rooms_removed_total");
      reply(res, 200, { ok: true });
    });
  };

  const admin = async (req: IncomingMessage, url: URL, res: ServerResponse) => {
    if (!operator(req, res, o.adminKey, req.headers["x-craftly-admin-key"])) return;
    if (accounts && (await accounts.admin(req, url, res))) return;
    if (req.method === "GET" && url.pathname === "/api/admin/rooms") return adminList(url, res);
    const room = /^\/api\/admin\/rooms\/([^/]+)$/.exec(url.pathname);
    if (req.method === "DELETE" && room) return adminRemove(room[1], res);
    reply(res, 404, { error: "not found" });
  };

  /**
   * How many rooms the storage holds, asked at most once in `healthCacheMs` however often the numbers are scraped (counting reads
   * a folder). When the storage cannot say, the number of the last time it could is given, and none when it never could.
   */
  let stored: { at: number; count: Promise<number | undefined> } | null = null;
  let storedBefore: number | undefined;
  const roomsStored = (): Promise<number | undefined> => {
    const at = Date.now();
    if (!stored || at - stored.at >= o.healthCacheMs) {
      stored = {
        at,
        count: o.storage.count().then(
          (count) => (storedBefore = count),
          () => storedBefore,
        ),
      };
    }
    return stored.count;
  };

  /**
   * The server's numbers for a scraper (`metrics.ts` says which, and why no label ever names a room). Guarded like the operator's
   * interface, by a key of its own shown as a bearer token, which is how a scraper is told to authenticate: there is nothing
   * here unless the server was given that key, a request of a page is refused, and no CORS header is sent.
   */
  const metricsAnswer = async (req: IncomingMessage, res: ServerResponse) => {
    const shown = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!operator(req, res, o.metricsKey, shown)) return;
    if (req.method !== "GET") return reply(res, 404, { error: "not found" });
    let joined = 0;
    for (const l of loaded.values()) joined += l.members.size;
    let buffered = 0;
    for (const ws of sockets) buffered += ws.bufferedAmount;
    const text = metrics.text({
      uptime_seconds: process.uptime(),
      rooms_in_memory: loaded.size,
      rooms_stored: await roomsStored(),
      connections: sockets.size,
      peers_joined: joined,
      bound_rooms_in_memory: boundLoaded.size,
      send_buffer_bytes: buffered,
      staging_bytes: staging.total(),
    });
    res.statusCode = 200;
    res.setHeader("content-type", METRICS_CONTENT_TYPE);
    res.setHeader("cache-control", "no-store");
    res.end(text);
  };

  /**
   * Whether the storage can be written to, asked at most once in `healthCacheMs`. The check writes a file and waits for the disk,
   * and anybody may ask for `/api/health` as often as they like: the answer of a moment ago is given to all who ask meanwhile.
   */
  let health: { at: number; writable: Promise<boolean> } | null = null;
  const storageWritable = (): Promise<boolean> => {
    const at = Date.now();
    if (!health || at - health.at >= o.healthCacheMs) {
      health = {
        at,
        writable: o.storage.checkWritable().then(
          () => true,
          () => false,
        ),
      };
    }
    return health.writable;
  };

  const http = createServer((req, res) => {
    const url = requestTarget(req);
    // The storage failed, or a room that is there could not be read. It is written down for the operator, and answered as a
    // problem of the server: a browser asks again later after a 500, where it takes a 404 to mean that the design is gone.
    const failed = (error: unknown) => {
      console.error(`Craftly could not answer ${req.method} ${url?.pathname}`, error);
      if (!res.headersSent) reply(res, 500, { error: "the server has a problem and could not do this; try again later" });
    };
    res.once("finish", () => metrics.countBy("http_responses_total", `${Math.floor(res.statusCode / 100)}xx` as LabelOf<"http_responses_total">));
    // what is the operator's is no part of what pages may call: it is answered before, and without, the CORS headers
    if (url?.pathname.startsWith("/api/admin/")) return void admin(req, url, res).catch(failed);
    if (url?.pathname === "/metrics") return void metricsAnswer(req, res).catch(failed);
    cors(req, res, o.allowOrigin, accounts ? ACCOUNT_CORS : undefined);
    if (!url) return reply(res, 400, { error: "invalid request target" });
    void (async () => {
      if (req.method === "OPTIONS") {
        res.statusCode = 204;
        return void res.end();
      }
      if (req.method === "GET" && url.pathname === "/api/health") {
        if (await storageWritable()) return reply(res, 200, { ok: true, rooms: loaded.size });
        return reply(res, 503, { ok: false, error: "room storage is unavailable" });
      }
      // the accounts refuse a page of another origin themselves, for every method and with a code (accounts/index.ts)
      if (accounts && (await accounts.routes(req, url, res))) return;
      if ((req.method === "POST" || req.method === "PUT" || req.method === "DELETE") && foreign(req, o.allowOrigin)) {
        return reply(res, 403, { error: "this server does not take requests from this origin" });
      }
      if (req.method === "POST" && url.pathname === "/api/rooms") return await createRoom(req, res);
      const asset = /^\/api\/rooms\/([^/]+)\/assets\/([^/]+)$/.exec(url.pathname);
      if (asset && (req.method === "GET" || req.method === "PUT")) return await roomAsset(asset[1], asset[2], req, res);
      const media = /^\/api\/rooms\/([^/]+)\/media\/([^/]+)$/.exec(url.pathname);
      if (media && (req.method === "GET" || req.method === "HEAD" || req.method === "PUT")) return await roomMedia(media[1], media[2], req, res);
      const del = /^\/api\/rooms\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && del) return await deleteRoom(del[1], req, res);
      reply(res, 404, { error: "not found" });
    })().catch(failed);
  });

  /* ---------------- WebSocket ---------------- */

  const wss = new WebSocketServer({ noServer: true, maxPayload: o.maxMessageBytes });
  /** The connection that each joined peer speaks through, to close the old one of a client that has come back. */
  const peerSockets = new WeakMap<Peer, WebSocket>();
  /** Whether each connection has answered the last ping of the heartbeat (nothing yet: it has not been pinged). */
  const answered = new WeakMap<WebSocket, boolean>();

  // What goes to one connection in one turn of the event loop leaves in one write. Under load a person is told several things
  // at once (where the others' pointers are, their edits, the acknowledgement of their own), and the cost of the server is
  // then mostly the writes to the network, one each (measured: docs/PERFORMANCE.md, "The live server under load"). The
  // socket is held (corked) at the first message and let go once the turn is over, a fraction of a millisecond later.
  const corked = new Set<Socket>();
  let uncorking = false;
  const uncork = () => {
    uncorking = false;
    for (const socket of corked) socket.uncork();
    corked.clear();
  };
  const hold = (ws: WebSocket) => {
    const socket = (ws as unknown as { _socket?: Socket })._socket;
    if (!socket || corked.has(socket) || socket.destroyed) return;
    socket.cork();
    corked.add(socket);
    if (!uncorking) {
      uncorking = true;
      setImmediate(uncork);
    }
  };
  // The design each join is sent, as text, by the design and its revision: everybody who joins a room between two edits is sent
  // the same text, written once instead of once each (a design of 16 MB is about 20 ms of the one thread on a fast machine).
  const designText = new WeakMap<object, { rev: number; text: string }>();
  const encode = (msg: ServerMsg): string => {
    if (msg.t !== "welcome") return JSON.stringify(msg);
    const { design, ...rest } = msg;
    let known = designText.get(design);
    if (!known || known.rev !== msg.rev) {
      known = { rev: msg.rev, text: JSON.stringify(design) };
      designText.set(design, known);
    }
    return `${JSON.stringify(rest).slice(0, -1)},"design":${known.text}}`;
  };
  const send = (ws: WebSocket, msg: ServerMsg) => {
    if (ws.readyState !== ws.OPEN) return;
    hold(ws);
    ws.send(encode(msg));
    // What a connection does not read waits here, in memory, and a connection that reads nothing would have it grow for as long as
    // the room has something to say. Past the limit it is dropped at once (a polite close would wait behind everything else that
    // waits); a browser that was only slow comes back by itself and is sent the design as it is then.
    if (ws.bufferedAmount > o.maxBufferedBytes) {
      metrics.countBy("connections_closed_total", "slow_reader");
      ws.terminate();
    }
  };
  const deny = (ws: WebSocket, reason: DeniedReason) => {
    send(ws, { t: "denied", reason });
    ws.close(4003, reason);
  };

  http.on("upgrade", (req, socket, head) => {
    const url = requestTarget(req);
    if (!url || url.pathname !== "/ws" || closing) {
      socket.destroy();
      return;
    }
    if (foreign(req, o.allowOrigin)) {
      // a page of another site: refused before it is a connection, and before a room is read for it
      metrics.countBy("upgrades_refused_total", "origin");
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (sockets.size >= o.maxConnections) {
      // refused before it is a connection; a browser sees a connection that failed and tries again later
      metrics.countBy("upgrades_refused_total", "connections");
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"], o.trustProxy);
    if ((perAddress.get(address) ?? 0) >= o.maxConnectionsPerAddress) {
      metrics.countBy("upgrades_refused_total", "address");
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    perAddress.set(address, (perAddress.get(address) ?? 0) + 1);
    let counted = true;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      const left = (perAddress.get(address) ?? 1) - 1;
      if (left > 0) perAddress.set(address, left);
      else perAddress.delete(address);
    };
    // the upgrade may fail before it is a connection: then the socket closing is where it stops counting
    socket.once("close", uncount);
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.once("close", uncount);
      void connection(ws, url.searchParams.get("room") ?? "");
    });
  });

  /** What a key allows in a room: editing, looking, or (null) nothing. A key that is no text, or too long to be one, allows nothing. */
  const roleOf = (l: Loaded, key: unknown): Role | null => {
    if (typeof key !== "string" || key.length > MAX_KEY_LENGTH) return null;
    return sameHash(l.record.editHash, key) ? "edit" : sameHash(l.record.viewHash, key) ? "view" : null;
  };

  /** What a session shown as a bearer token allows in a bound room: its person's role in the room's space, or nothing. */
  const sessionRole = async (l: Loaded, authorization: string | undefined): Promise<Role | null> => {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization ?? "")?.[1];
    const bound = l.record.bound;
    if (!token || !bound || !accounts) return null;
    const found = await accounts.bound.roleInSpace(sha256Hex(token), bound.space);
    return found ? roomRole(found.role) : null;
  };

  const connection = async (ws: WebSocket, roomId: string) => {
    sockets.add(ws);
    ws.on("close", () => sockets.delete(ws));
    // (a message longer than `maxMessageBytes` is not handed over: `ws` closes the connection with 1009 and says so here)
    ws.on("error", (error: Error & { code?: string }) => {
      if (error.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH") metrics.countBy("connections_closed_total", "size");
    });
    // the answer to a ping of the heartbeat below (asked for here: an upgrade handled by hand never reaches the "connection" event of `wss`)
    ws.on("pong", () => answered.set(ws, true));
    // what arrives while the room is being loaded waits here
    const early: RawData[] = [];
    let earlyBytes = 0;
    let handle: ((data: RawData) => void) | null = null;
    let shownKey = false;
    ws.on("message", (data) => {
      metrics.count("messages_received_total");
      metrics.count("bytes_received_total", sizeOf(data));
      // Until the key has been shown the only message with a use is a join, which is tiny. Anything bigger is not read: parsing
      // megabytes for whoever asks is work that a stranger could have the server do.
      if (!shownKey && sizeOf(data) > o.maxUnjoinedMessageBytes) {
        metrics.countBy("connections_closed_total", "size");
        return void ws.close(1009, "too big before the key");
      }
      if (handle) return handle(data);
      if (early.length >= PENDING_MAX || earlyBytes + sizeOf(data) > EARLY_MAX_BYTES) {
        metrics.countBy("connections_closed_total", "rate");
        return void ws.close(1008, "too much before the room loads");
      }
      early.push(data);
      earlyBytes += sizeOf(data);
    });

    let l: Loaded | null;
    try {
      l = await find(roomId);
    } catch (error) {
      // A room that cannot be read is not a room that is gone, and the person is not told that it is: the reason says that the
      // server has a problem. It is written down for the operator, and the server goes on.
      console.error(`Craftly could not read the shared design ${roomId}`, error);
      return deny(ws, "server-error");
    }
    if (ws.readyState !== ws.OPEN) {
      // it went away while the room was being read: nobody is left to send the room out of memory on leaving, so that is asked for here
      if (l) unloadLater(l);
      return;
    }
    if (!l || l.removed) return deny(ws, "not-found");
    // Nothing in the address lets anybody in: the key comes in the first message, a join, soon after the connection is made. Until it has, the
    // connection belongs to the room (which stays in memory for it, and sends it away with everybody else) but is not one of the people in it.
    // Only so many may stand at the door of one room. This one is not turned away for good (a browser takes `denied` as final): it is
    // asked to come back, and it does by itself, with waits that grow.
    if (l.sockets.size - l.members.size >= o.maxWaitingPerRoom) {
      metrics.countBy("connections_closed_total", "waiting");
      return void ws.close(1013, "try again later");
    }
    l.sockets.add(ws);
    let work = o.workRate.burst;
    let workAt = Date.now();
    const peer: Peer = {
      send: (msg) => {
        if (msg.t === "rejected") metrics.count("batches_rejected_total");
        send(ws, msg);
      },
      work: {
        left: () => {
          const at = Date.now();
          work = Math.min(o.workRate.burst, work + ((at - workAt) / 1000) * o.workRate.perSecond);
          workAt = at;
          return Math.max(0, work);
        },
        spent: (n) => {
          work -= n;
        },
      },
    };
    const silent = setTimeout(() => deny(ws, "bad-request"), o.joinWaitMs);
    let tokens = o.rate.burst;
    let bytes = o.byteRate.burst;
    let joins = o.joinRate.burst;
    let presences = o.presenceRate.burst;
    let refilled = Date.now();
    ws.on("close", () => {
      clearTimeout(silent);
      l.room.leave(peer);
      l.sockets.delete(ws);
      l.members.delete(ws);
      l.seats.delete(ws);
      unloadLater(l);
    });
    /**
     * What arrived while a session was being looked up (a join of a bound room): handled in order once it is answered, so that
     * nothing a browser sends right after its join is lost or overtakes it. Bounded: a connection that sends more meanwhile is closed.
     */
    let pending: { msg: ClientMsg; bytes: number }[] | null = null;

    /** Lets the connection in with a role (its key or session was good): its place in the room, and the design. False when it was turned away. */
    const admit = (msg: JoinMsg, role: Role, name?: string): boolean => {
      if (typeof msg.client !== "string" || !CLIENT_NAME.test(msg.client)) {
        deny(ws, "bad-request");
        return false;
      }
      if (!l.members.has(ws)) {
        if (l.members.size >= o.maxPeersPerRoom) {
          deny(ws, "server-full");
          return false;
        }
        l.members.add(ws);
        shownKey = true;
        clearTimeout(silent);
        if (now() - l.usedAt >= noteUseEvery) noteUse(l);
      }
      // what the browser understands beyond what every version does (a join from before features names none)
      for (const old of l.room.join(peer, msg.client, role, joinFeatures(msg), name)) {
        const other = peerSockets.get(old);
        // (with the last batch of this client that was applied: that browser gives those up before it goes on under a new name)
        if (other && other !== ws) other.close(4000, replacedReason(l.room.lastOf(msg.client)));
      }
      peerSockets.set(peer, ws);
      return true;
    };

    /**
     * A join of a bound room with a session: the person's role in the room's space decides (owner and editor edit, a viewer
     * looks), as the accounts say now. When who may be in bound rooms changed while the person was looked up, they are looked up
     * again (`accessChanges`), so that a removal that comes in the middle is never missed; from the last answer to the seat the
     * code does not wait, so nothing can come in between.
     */
    const joinBySession = async (msg: JoinMsg, session: string, space: string) => {
      pending = [];
      try {
        const tokenHash = sha256Hex(session);
        let found: { userId: string; name: string; role: TeamRole } | null = null;
        for (let tries = 0; ; tries++) {
          const before = accessChanges;
          found = await (accounts as Accounts).bound.roleInSpace(tokenHash, space);
          if (before === accessChanges) break;
          if (tries + 1 >= SEAT_TRIES) {
            found = null;
            break;
          }
        }
        const waiting: { msg: ClientMsg; bytes: number }[] = pending ?? [];
        pending = null;
        if (l.removed || closing || ws.readyState !== ws.OPEN) return;
        if (!found) {
          metrics.count("session_joins_refused_total");
          return void deny(ws, "no-access");
        }
        const role = roomRole(found.role);
        // the others hear this person under their account's name, made into one presence may say; never what the browser claims
        if (!admit(msg, role, cleanName(found.name))) return;
        metrics.count("session_joins_total");
        l.seats.set(ws, { userId: found.userId, tokenHash, role });
        // a viewer does not keep the room in memory (`held`): with nobody else in it, it leaves as an empty room does
        if (role === "view") unloadLater(l);
        for (let i = 0; i < waiting.length; i++) {
          if (ws.readyState !== ws.OPEN) return;
          // (a second join with a session among them waits again, and what came after it with it)
          if (pending) return void (pending as { msg: ClientMsg; bytes: number }[]).push(...waiting.slice(i));
          dispatch(waiting[i].msg, waiting[i].bytes);
        }
      } catch (error) {
        pending = null;
        console.error(`Craftly could not look up a session for the room ${l.id}`, error);
        deny(ws, "server-error");
      }
    };

    /** What a message of a connection does, once it has been counted and read (`handle`). */
    const dispatch = (msg: ClientMsg, size: number) => {
      if (l.removed || closing || ws.readyState !== ws.OPEN) return;
      if (msg.t === "join") {
        const shown = joinCredential(msg);
        if (!shown) return void deny(ws, "no-access");
        const bound = l.record.bound;
        if ("session" in shown) {
          // a session is for a bound room only, and only with accounts on: never a way into a room of a link
          if (!bound || !accounts) {
            metrics.count("session_joins_refused_total");
            return void deny(ws, "no-access");
          }
          return void joinBySession(msg, shown.session, bound.space);
        }
        // a bound room's keys were never handed out: no key lets anybody in, whatever it is
        if (bound) return void deny(ws, "no-access");
        const role = roleOf(l, shown.key);
        if (!role) return void deny(ws, "no-access");
        admit(msg, role);
      } else if (msg.t === "ops" && l.members.has(ws)) {
        // saved with whatever else arrives meanwhile, in one write (`accept`); a room that cannot keep up sends the sender away for a moment
        if (!accept(l, peer, msg, size)) {
          metrics.countBy("connections_closed_total", "queue");
          return void ws.close(1013, "try again later");
        }
      } else if (msg.t === "presence" && l.members.has(ws)) {
        // Where a person is (src/collab/presence.ts) is said many times a second by a pointer that moves, and none of it
        // matters for long. It has an allowance of its own. Within it a presence message does not count as a message at all
        // (the count taken above is given back), so that moving the pointer never uses up what a person may send in edits.
        // Over it the message is dropped without a word, the connection stays, and the message does count: a connection
        // that floods presence is closed by `rate` like any other that floods. Its bytes always count (`byteRate`); a
        // presence message is small. Nothing is saved and nothing waits, so this does not go through the room's queue.
        if (presences < 1) return void metrics.count("presence_dropped_total");
        presences--;
        tokens++;
        void l.room.receive(peer, msg);
      } else if (msg.t === "ping") void l.room.receive(peer, msg);
    };

    handle = (data) => {
      if (l.removed || closing || ws.readyState !== ws.OPEN) return;
      const at = Date.now();
      const seconds = (at - refilled) / 1000;
      tokens = Math.min(o.rate.burst, tokens + seconds * o.rate.perSecond);
      bytes = Math.min(o.byteRate.burst, bytes + seconds * o.byteRate.perSecond) - sizeOf(data);
      joins = Math.min(o.joinRate.burst, joins + seconds * o.joinRate.perSecond);
      presences = Math.min(o.presenceRate.burst, presences + seconds * o.presenceRate.perSecond);
      refilled = at;
      if (--tokens < 0 || bytes < 0) {
        metrics.countBy("connections_closed_total", "rate");
        return void ws.close(1008, "slow down");
      }
      let msg: ClientMsg;
      try {
        msg = JSON.parse(data.toString()) as ClientMsg;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "join") {
        // every join is answered with the whole design, megabytes of it for a few bytes, so it has a small allowance of its own
        if (--joins < 0) {
          metrics.countBy("connections_closed_total", "join_rate");
          return void ws.close(1008, "slow down");
        }
      }
      if (pending) {
        // a session is being looked up: this waits for the answer (`joinBySession`), and only so much may wait
        if (pending.length >= PENDING_MAX) {
          metrics.countBy("connections_closed_total", "rate");
          return void ws.close(1008, "slow down");
        }
        return void pending.push({ msg, bytes: sizeOf(data) });
      }
      dispatch(msg, sizeOf(data));
    };
    for (const data of early.splice(0)) handle(data);
  };

  // a connection that stopped answering is dropped (the browser's own pings keep a live one busy as well)
  // What waits to be sent to all connections together: past the limit, those with the most waiting go first. Looked at once a
  // second; a burst between two looks is bounded by each connection's own limit (maxBufferedBytes).
  const buffers = setInterval(() => {
    for (const ws of overBudget(sockets, o.maxTotalBufferedBytes)) {
      metrics.countBy("connections_closed_total", "slow_reader");
      ws.terminate();
    }
  }, 1000);
  buffers.unref();

  const heartbeat = setInterval(() => {
    for (const ws of sockets) {
      if (answered.get(ws) === false) {
        metrics.countBy("connections_closed_total", "silent");
        ws.terminate();
      } else {
        answered.set(ws, false);
        ws.ping();
      }
    }
  }, o.heartbeatMs);
  heartbeat.unref();

  return {
    http,
    listen: (port, host = "127.0.0.1") =>
      new Promise((resolve, reject) => {
        http.once("error", reject);
        http.listen(port, host, () => {
          sweepNow();
          resolve(http.address() as AddressInfo);
        });
      }),
    async close() {
      closing = true;
      clearInterval(heartbeat);
      clearInterval(buffers);
      clearInterval(sweeper);
      clearInterval(seatChecker);
      await sweeping;
      for (const l of loaded.values()) if (l.idleTimer) clearTimeout(l.idleTimer);
      // a room's inbox job puts itself in the queue again while edits wait (`drain`); nothing new arrives now, so this ends
      do await Promise.all([roomCreation, ...[...loaded.values()].map((l) => l.work)]);
      while ([...loaded.values()].some((l) => l.draining));
      for (const ws of sockets) ws.close(1001, "the server is going away");
      // every bound room goes back to its space, as when it leaves memory; one that cannot keeps its copy on the disk
      await Promise.all(
        [...boundLoaded.values()].map((l) =>
          enqueue(l, async () => {
            if (l.removed || !(await writeBack(l))) return;
            await o.storage.remove(l.id);
            l.removed = true;
          }).catch((error: unknown) => console.error(`Craftly wrote the live design of the room ${l.id} back to its space, and could not remove the room`, error)),
        ),
      );
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
    rooms: () => loaded.size,
  };
}

/**
 * Closes a server and waits for that no longer than `ms`: whether it closed in time. Closing waits for every save and every
 * request that is at work, and one of those may hang (a disk that does not answer, an upload that never ends), so whoever stops
 * the process needs an end to the wait. Nothing that was acknowledged is lost by not waiting: an edit is saved before it is
 * acknowledged. Rejects when closing fails.
 */
export function closeWithin(server: Pick<LiveServer, "close">, ms: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const late = setTimeout(() => resolve(false), ms);
    server
      .close()
      .then(() => resolve(true), reject)
      .finally(() => clearTimeout(late));
  });
}
