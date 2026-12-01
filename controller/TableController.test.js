jest.mock("../model/LobbyDao", () => ({
  findById: jest.fn(),
  removePlayer: jest.fn(),
  deleteById: jest.fn(),
  findAll: jest.fn(),
}));
jest.mock('../util/AuthSession', () => ({ authenticate: jest.fn() }));
jest.mock('./LeaderboardController', () => ({ recordHand: jest.fn() }));
jest.mock("../model/UserDao", () => ({ applyHandResult: jest.fn() }));

const LobbyDao = require("../model/LobbyDao");
const tableGame = require("../tableGame");
const TableController = require("./TableController");
const sessions = require('../util/AuthSession');
const leaderboard = require('./LeaderboardController');
const UserDao = require("../model/UserDao");

// On Node 26, jest.useRealTimers() can delete the global timer functions instead of
// restoring them: inside Jest's sandbox hasOwnProperty says they aren't on the global,
// so @sinonjs/fake-timers removes them. Every later test then fails on clearTimeout.
// Keep the real functions and put back any that went missing.
const realTimers = { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate };
function useRealTimers() {
  jest.useRealTimers();
  for (const [name, fn] of Object.entries(realTimers)) {
    if (typeof globalThis[name] !== "function") globalThis[name] = fn;
  }
}

function fakeIo() {
  const emit = jest.fn();
  const rooms = new Map();
  const sockets = new Map();
  return {
    emit,
    to: jest.fn(() => ({ emit })),
    sockets: { adapter: { rooms }, sockets },
    // Test helper: connect a fake socket the way socket.io would
    connect(socket, id = `sock${sockets.size + 1}`) {
      sockets.set(id, socket);
      const originalJoin = socket.join;
      socket.join = (room) => {
        originalJoin(room);
        if (!rooms.has(room)) rooms.set(room, new Set());
        rooms.get(room).add(id);
      };
    },
  };
}

function fakeSocket() {
  const handlers = {};
  return {
    data: {},
    handlers,
    on: (event, fn) => { handlers[event] = fn; },
    emit: jest.fn(),
    join: jest.fn(),
    leave: jest.fn(),
  };
}

const lobby = (id, players = ["a"]) => ({ _id: id, ante: 10, turnTimer: 30, players });

beforeEach(() => {
  jest.resetAllMocks();
  leaderboard.recordHand.mockResolvedValue();
  UserDao.applyHandResult.mockResolvedValue();
});
afterEach(() => { for (const id of tableGame.tableIds()) tableGame.deleteTable(id); });

describe('authenticated leaderboard settlement', () => {
  const user = { _id: '507f1f77bcf86cd799439011', username: 'a' };
  async function join(id, token) {
    LobbyDao.findById.mockResolvedValue(lobby(id));
    sessions.authenticate.mockResolvedValue(user);
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);
    await socket.handlers['table:join']({ lobbyId: id, username: 'a', token });
    return socket;
  }
  test('a logged-in table fold records net chips against the verified account', async () => {
    const socket = await join('LB1', 'valid-token');
    socket.handlers['table:deal']();
    socket.handlers['table:action']({ action: 'fold' });
    expect(sessions.authenticate).toHaveBeenCalledWith('valid-token');
    expect(leaderboard.recordHand).toHaveBeenCalledTimes(1);
    expect(leaderboard.recordHand).toHaveBeenCalledWith(expect.objectContaining({
      ownerId: user._id, phase: 'done', balance: 990, handStartBalance: 1000, result: 'fold', handId: expect.any(String),
    }));
  });
  test('a guest using a registered-looking name never records an account result', async () => {
    const socket = await join('LB2');
    socket.handlers['table:deal']();
    socket.handlers['table:action']({ action: 'fold' });
    expect(leaderboard.recordHand).not.toHaveBeenCalled();
  });
  test('timer folds record registered players', async () => {
    jest.useFakeTimers();
    try {
      const socket = await join('LB3', 'valid-token');
      socket.handlers['table:deal']();
      await jest.advanceTimersByTimeAsync(30000);
      expect(leaderboard.recordHand).toHaveBeenCalledWith(expect.objectContaining({ result: 'fold', balance: 990 }));
    } finally { useRealTimers(); }
  });
  test('leaving mid-hand records the fold before the seat disappears', async () => {
    const socket = await join('LB4', 'valid-token');
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });
    socket.handlers['table:deal']();
    await socket.handlers['table:leave']();
    expect(leaderboard.recordHand).toHaveBeenCalledTimes(1);
    expect(leaderboard.recordHand).toHaveBeenCalledWith(expect.objectContaining({ ownerId: user._id, result: 'fold' }));
  });
  test('an invalid session is rejected before joining a table', async () => {
    LobbyDao.findById.mockResolvedValue(lobby('LB5'));
    sessions.authenticate.mockRejectedValue(Object.assign(new Error('Please log in again.'), { status: 401 }));
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);
    await socket.handlers['table:join']({ lobbyId: 'LB5', username: 'a', token: 'forged' });
    expect(socket.emit).toHaveBeenCalledWith('table:error', 'Please log in again.');
    expect(tableGame.getTable('LB5')).toBeUndefined();
  });
  test('anonymous joins cannot take over a registered seat', async () => {
    await join('LB6', 'valid-token');
    const socket = await join('LB6');
    expect(socket.emit).toHaveBeenCalledWith('table:error', expect.stringContaining('Sign in'));
  });
});

describe("table:join", () => {
  test("seats a lobby member", async () => {
    LobbyDao.findById.mockResolvedValue(lobby("T1"));
    const io = fakeIo();
    const socket = fakeSocket();
    io.connect(socket);
    TableController.registerTableHandlers(io, socket);

    await socket.handlers["table:join"]({ lobbyId: "T1", username: "a" });

    expect(tableGame.getTable("T1").seats.has("a")).toBe(true);
    expect(socket.emit).toHaveBeenCalledWith("table:state", expect.any(Object));
  });

  test("rejects someone who is not in the lobby", async () => {
    LobbyDao.findById.mockResolvedValue(lobby("T2"));
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);

    await socket.handlers["table:join"]({ lobbyId: "T2", username: "intruder" });

    expect(socket.emit).toHaveBeenCalledWith("table:error", "Join this lobby before sitting at its table.");
    expect(tableGame.getTable("T2")).toBeUndefined();
  });

  test("a missing lobby sends an error", async () => {
    LobbyDao.findById.mockResolvedValue(null);
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);

    await socket.handlers["table:join"]({ lobbyId: "nope", username: "a" });

    expect(socket.emit).toHaveBeenCalledWith("table:error", "Lobby not found.");
  });
});

describe("table:leave", () => {
  async function seatedSocket(id, players) {
    LobbyDao.findById.mockResolvedValue(lobby(id, players));
    const io = fakeIo();
    const socket = fakeSocket();
    TableController.registerTableHandlers(io, socket);
    await socket.handlers["table:join"]({ lobbyId: id, username: "a" });
    return { io, socket };
  }

  test("the last player leaving deletes the lobby and its table", async () => {
    const { io, socket } = await seatedSocket("T3", ["a"]);
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });

    await socket.handlers["table:leave"]();

    expect(LobbyDao.removePlayer).toHaveBeenCalledWith("T3", "a");
    expect(LobbyDao.deleteById).toHaveBeenCalledWith("T3");
    expect(tableGame.getTable("T3")).toBeUndefined();
    expect(io.to).toHaveBeenCalledWith("table:T3");
  });

  test("the lobby survives while other players remain", async () => {
    const { socket } = await seatedSocket("T4", ["a", "b"]);
    LobbyDao.removePlayer.mockResolvedValue({ players: ["b"] });

    await socket.handlers["table:leave"]();

    expect(LobbyDao.deleteById).not.toHaveBeenCalled();
    expect(tableGame.getTable("T4")).toBeDefined();
  });
});

describe("sweeper", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => useRealTimers());

  test("removes a player who stays offline past the grace period, then deletes the empty lobby", async () => {
    LobbyDao.findAll.mockResolvedValue([lobby("S1", ["ghost"])]);
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });
    tableGame.sitDown(tableGame.getOrCreateTable(lobby("S1", ["ghost"])), "ghost");
    TableController.startSweeper(fakeIo());

    await jest.advanceTimersByTimeAsync(20 * 1000); // clock starts, still inside the grace period
    expect(LobbyDao.removePlayer).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(40 * 1000);
    expect(LobbyDao.removePlayer).toHaveBeenCalledWith("S1", "ghost");
    expect(LobbyDao.deleteById).toHaveBeenCalledWith("S1");
  });

  test("deletes a lobby that already has no players", async () => {
    LobbyDao.findAll.mockResolvedValue([lobby("S2", [])]);
    TableController.startSweeper(fakeIo());

    await jest.advanceTimersByTimeAsync(10 * 1000);

    expect(LobbyDao.deleteById).toHaveBeenCalledWith("S2");
  });

  test("leaves alone a lobby whose table runs on another server", async () => {
    LobbyDao.findAll.mockResolvedValue([lobby("S4", ["elsewhere"])]);
    TableController.startSweeper(fakeIo());

    await jest.advanceTimersByTimeAsync(120 * 1000);

    expect(LobbyDao.removePlayer).not.toHaveBeenCalled();
    expect(LobbyDao.deleteById).not.toHaveBeenCalled();
  });

  test("keeps a player who is still connected", async () => {
    LobbyDao.findAll.mockResolvedValue([lobby("S3", ["a"])]);
    const io = fakeIo();
    io.sockets.sockets.set("sock1", { data: { tableLobby: "S3", tableUser: "a" } });
    TableController.startSweeper(io);

    await jest.advanceTimersByTimeAsync(120 * 1000);

    expect(LobbyDao.removePlayer).not.toHaveBeenCalled();
  });
});

describe("account balances at the table", () => {
  const account = { _id: "507f1f77bcf86cd799439022", username: "a", balance: 5000 };

  async function joinWithToken(id, players = ["a"]) {
    LobbyDao.findById.mockResolvedValue(lobby(id, players));
    sessions.authenticate.mockResolvedValue(account);
    const io = fakeIo();
    const socket = fakeSocket();
    io.connect(socket);
    TableController.registerTableHandlers(io, socket);
    await socket.handlers["table:join"]({ lobbyId: id, username: "a", token: "good" });
    return socket;
  }

  test("a logged-in player sits down with their account balance", async () => {
    await joinWithToken("B1");
    expect(tableGame.getTable("B1").seats.get("a").balance).toBe(5000);
  });

  test("a guest without a token gets the starting 1,000", async () => {
    LobbyDao.findById.mockResolvedValue(lobby("B2"));
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);
    await socket.handlers["table:join"]({ lobbyId: "B2", username: "a" });
    expect(tableGame.getTable("B2").seats.get("a").balance).toBe(1000);
  });

  test("finishing a hand saves the win or loss to the account", async () => {
    const socket = await joinWithToken("B3");
    socket.handlers["table:deal"]();
    socket.handlers["table:action"]({ action: "fold" });
    expect(UserDao.applyHandResult).toHaveBeenCalledTimes(1);
    expect(UserDao.applyHandResult).toHaveBeenCalledWith(account._id, -10);
    expect(leaderboard.recordHand).toHaveBeenCalledTimes(1); // the leaderboard still gets the hand
  });

  test("a guest's hand is never saved", async () => {
    LobbyDao.findById.mockResolvedValue(lobby("B4"));
    const socket = fakeSocket();
    TableController.registerTableHandlers(fakeIo(), socket);
    await socket.handlers["table:join"]({ lobbyId: "B4", username: "a" });
    socket.handlers["table:deal"]();
    socket.handlers["table:action"]({ action: "fold" });
    expect(UserDao.applyHandResult).not.toHaveBeenCalled();
  });

  test("the last player leaving mid-hand still has the loss saved", async () => {
    const socket = await joinWithToken("B5");
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });
    socket.handlers["table:deal"]();
    await socket.handlers["table:leave"]();
    expect(UserDao.applyHandResult).toHaveBeenCalledWith(account._id, -10);
    expect(tableGame.getTable("B5")).toBeUndefined();
  });

  test("a failed save is logged and doesn't break the table", async () => {
    const socket = await joinWithToken("B6");
    UserDao.applyHandResult.mockRejectedValue(new Error("db down"));
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    socket.handlers["table:deal"]();
    socket.handlers["table:action"]({ action: "fold" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(log).toHaveBeenCalledWith("Could not save hand result:", "db down");
    expect(tableGame.getTable("B6").phase).toBe("done");
    log.mockRestore();
  });
});

describe("bot chat", () => {
  const botLobby = (id, players = ["a"]) => ({ ...lobby(id, players), bots: { enabled: true, amount: 2, difficulties: ["medium", "medium"] } });
  const chatLines = (io) => io.emit.mock.calls.filter(([event]) => event === "chat:message").map(([, line]) => line);

  async function join(id, { players = ["a"], spectate = false, socket = fakeSocket(), io = fakeIo() } = {}) {
    LobbyDao.findById.mockResolvedValue(botLobby(id, players));
    io.connect(socket);
    TableController.registerTableHandlers(io, socket);
    await socket.handlers["table:join"]({ lobbyId: id, username: "a", spectate });
    return { io, socket, table: tableGame.getTable(id) };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0); // bots always choose to talk
  });
  afterEach(() => {
    Math.random.mockRestore();
    useRealTimers();
  });

  test("a bot welcomes a player who sits down, after a short pause", async () => {
    const { io } = await join("C1");
    expect(chatLines(io)).toEqual([]);
    await jest.advanceTimersByTimeAsync(8000);
    const lines = chatLines(io);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines[0].user).toMatch(/^Bot /);
    expect(io.to).toHaveBeenCalledWith("table:C1");
  });

  test("spectators and players coming back to their seat aren't welcomed", async () => {
    const { io, socket } = await join("C2", { spectate: true });
    await jest.advanceTimersByTimeAsync(8000);
    expect(chatLines(io)).toEqual([]);

    await join("C2", { io, socket });
    await jest.advanceTimersByTimeAsync(8000);
    io.emit.mockClear();
    await socket.handlers["table:join"]({ lobbyId: "C2", username: "a" });
    await jest.advanceTimersByTimeAsync(8000);
    expect(chatLines(io)).toEqual([]);
  });

  test("bots react once when a hand ends", async () => {
    const { io, socket, table } = await join("C3");
    await jest.advanceTimersByTimeAsync(8000);
    table.botChat.lastSpoke.clear(); // let the bots that said welcome speak again
    io.emit.mockClear();

    socket.handlers["table:deal"]();
    await jest.advanceTimersByTimeAsync(2500);
    socket.handlers["table:action"]({ action: "fold" });
    await jest.advanceTimersByTimeAsync(2500 + 8000);
    expect(table.phase).toBe("done");
    const lines = chatLines(io);
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(2);
  });

  test("bots say goodbye when a player leaves", async () => {
    const { io, socket, table } = await join("C4", { players: ["a", "b"] });
    await jest.advanceTimersByTimeAsync(8000);
    table.botChat.lastSpoke.clear();
    io.emit.mockClear();

    LobbyDao.removePlayer.mockResolvedValue({ players: ["b"] });
    await socket.handlers["table:leave"]();
    await jest.advanceTimersByTimeAsync(8000);
    expect(chatLines(io).length).toBeGreaterThanOrEqual(1);
  });

  test("chat waiting to be sent is dropped when the table closes", async () => {
    const { io, socket } = await join("C5");
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });
    await socket.handlers["table:leave"]();
    await jest.advanceTimersByTimeAsync(8000);
    expect(chatLines(io)).toEqual([]);
  });
});

describe("bots", () => {
  const botLobby = (id, players = ["a"]) => ({ ...lobby(id, players), bots: { enabled: true, amount: 2, difficulties: ["medium", "medium"] } });
  async function seatWithBots(id) {
    LobbyDao.findById.mockResolvedValue(botLobby(id));
    const io = fakeIo();
    const socket = fakeSocket();
    io.connect(socket);
    TableController.registerTableHandlers(io, socket);
    await socket.handlers["table:join"]({ lobbyId: id, username: "a" });
    return { io, socket, table: tableGame.getTable(id) };
  }
  const botSeats = (table) => [...table.seats.values()].filter((seat) => seat.isBot);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => useRealTimers());

  test("joining a lobby with bots shows them at the table", async () => {
    const { socket } = await seatWithBots("B1");
    const state = socket.emit.mock.calls.filter(([event]) => event === "table:state").pop()[1];
    expect(state.seats.filter((seat) => seat.isBot)).toHaveLength(2);
  });

  // Seat order at these tables: a bot, then the player, then the other bot
  const turnOrder = (table) =>
    [...table.seats].sort(([, x], [, y]) => x.seatNumber - y.seatNumber).map(([key]) => key);

  test("bots take their turns on their own, and the hand waits for the player", async () => {
    const { socket, table } = await seatWithBots("B2");
    const [firstBot, player, lastBot] = turnOrder(table);
    expect(player).toBe("a");

    socket.handlers["table:deal"]();
    expect(table.currentTurn).toBe(firstBot);

    socket.emit.mockClear();
    await jest.advanceTimersByTimeAsync(2500);
    expect(table.seats.get(firstBot).status).not.toBe("deciding");
    expect(table.currentTurn).toBe("a");
    expect(socket.emit).toHaveBeenCalledWith("table:state", expect.anything());

    await jest.advanceTimersByTimeAsync(10000); // the bot after the player is still waiting
    expect(table.seats.get(lastBot).status).toBe("deciding");

    socket.handlers["table:action"]({ action: "fold" });
    expect(table.currentTurn).toBe(lastBot);
    await jest.advanceTimersByTimeAsync(2500);
    expect(table.phase).toBe("done");
  });

  test("acting before your turn shows an error", async () => {
    const { socket, table } = await seatWithBots("B3");
    socket.handlers["table:deal"]();
    expect(table.currentTurn).not.toBe("a");
    socket.handlers["table:action"]({ action: "raise" });
    expect(socket.emit).toHaveBeenCalledWith("table:error", "It's not your turn yet.");
  });

  test("when the player's turn times out they fold and the bots carry on", async () => {
    const { socket, table } = await seatWithBots("B5");
    socket.handlers["table:deal"]();
    await jest.advanceTimersByTimeAsync(2500 + 30000 + 2500);
    expect(table.seats.get("a").status).toBe("folded");
    expect(table.phase).toBe("done");
  });

  test("bots don't keep a table open once the last player leaves", async () => {
    const { socket } = await seatWithBots("B4");
    socket.handlers["table:deal"]();
    LobbyDao.removePlayer.mockResolvedValue({ players: [] });
    await socket.handlers["table:leave"]();
    expect(LobbyDao.deleteById).toHaveBeenCalledWith("B4");
    expect(tableGame.getTable("B4")).toBeUndefined();
    await jest.advanceTimersByTimeAsync(5000); // pending bot moves were cancelled
  });
});

test("a seat's avatar is sent to every viewer", () => {
  const table = tableGame.getOrCreateTable({ _id: "AVTST", ante: 10, turnTimer: 30, bots: { enabled: false } });
  tableGame.sitDown(table, "Will", "acct1", 500, "😎");
  const state = tableGame.publicState(table, "Someone");
  expect(state.seats.find((s) => s.username === "Will").avatar).toBe("😎");
});
