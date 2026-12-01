const botChat = require("./botChat");
const { PHRASES, QUIET_HANDS } = botChat;

// A small table: two bots and one player. random() returns the values given, then repeats the last.
function makeTable({ random = [0], bots = ["Bot Riley", "Bot Jules"] } = {}) {
  const seats = new Map();
  bots.forEach((name, i) => seats.set(`bot:${i + 1}`, { username: name, isBot: true, result: null }));
  seats.set("Will", { username: "Will", isBot: false, result: null });
  const table = { lobbyId: "T", phase: "waiting", handId: null, seats };
  const values = [...random];
  botChat.chatState(table).random = () => (values.length > 1 ? values.shift() : values[0]);
  return table;
}

const bot = (table, name) => [...table.seats.values()].find((seat) => seat.username === name);

// Plays a fake hand: counts it and marks it finished with the given results
function finishHand(table, results = {}) {
  botChat.countHand(table);
  table.handId = `hand${botChat.chatState(table).handCount}`;
  table.phase = "done";
  for (const seat of table.seats.values()) seat.result = results[seat.username] ?? null;
}

describe("welcome", () => {
  test("a bot welcomes a new player with a welcome phrase after a short delay", () => {
    const table = makeTable({ random: [0] });
    const lines = botChat.welcome(table, "Will");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(PHRASES.welcome).toContain(lines[0].text);
    expect(lines[0].delayMs).toBeGreaterThanOrEqual(1500);
    expect(lines[0].delayMs).toBeLessThanOrEqual(3500);
  });

  test("sometimes nobody says anything", () => {
    const table = makeTable({ random: [0.99] });
    expect(botChat.welcome(table, "Will")).toEqual([]);
  });

  test("at most two bots reply, and the second waits until after the first", () => {
    const table = makeTable({ random: [0], bots: ["Bot A", "Bot B", "Bot C", "Bot D"] });
    const lines = botChat.welcome(table, "Will");
    expect(lines).toHaveLength(2);
    expect(lines[0].username).not.toBe(lines[1].username);
    expect(lines[1].delayMs).toBeGreaterThan(lines[0].delayMs);
    expect(lines[1].text).not.toBe(lines[0].text);
  });

  test("the second bot only joins in some of the time", () => {
    // shuffle, first-reply roll, delay and phrase all get 0, then the second-speaker roll fails
    const table = makeTable({ random: [0, 0, 0, 0, 0.99] });
    expect(botChat.welcome(table, "Will")).toHaveLength(1);
  });

  test("a table with no bots stays quiet", () => {
    const table = makeTable({ bots: [] });
    expect(botChat.welcome(table, "Will")).toEqual([]);
  });
});

describe("quiet period", () => {
  test(`a bot that speaks stays quiet for the next ${QUIET_HANDS} hands`, () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    expect(botChat.welcome(table, "Will")).toHaveLength(1); // before hand 1

    for (let hand = 1; hand <= QUIET_HANDS; hand++) {
      finishHand(table, { "Bot Riley": "loss" });
      expect(botChat.handEnded(table)).toEqual([]);
    }

    finishHand(table, { "Bot Riley": "loss" });
    expect(botChat.handEnded(table)).toHaveLength(1);
  });

  test("while one bot is quiet another can still talk", () => {
    const table = makeTable({ random: [0, 0, 0, 0, 0.99, 0] });
    const [first] = botChat.welcome(table, "Will");
    finishHand(table, { "Bot Riley": "loss", "Bot Jules": "loss" });
    const lines = botChat.handEnded(table);
    expect(lines).toHaveLength(1);
    expect(lines[0].username).not.toBe(first.username);
  });
});

describe("hand end", () => {
  test("only reacts once per hand", () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    finishHand(table, { "Bot Riley": "loss" });
    expect(botChat.handEnded(table)).toHaveLength(1);
    expect(botChat.handEnded(table)).toEqual([]);
  });

  test("says nothing while a hand is still being played", () => {
    const table = makeTable({ random: [0] });
    table.phase = "decision";
    expect(botChat.handEnded(table)).toEqual([]);
  });

  test.each([
    ["win", PHRASES.botWon],
    ["loss", PHRASES.botLost],
    ["dealer_not_qualified", PHRASES.dealerMissed],
  ])("a bot whose result is %s talks about it", (result, pool) => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    finishHand(table, { "Bot Riley": result });
    expect(pool).toContain(botChat.handEnded(table)[0].text);
  });

  test("bots compliment a player who won", () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    finishHand(table, { Will: "win", "Bot Riley": "fold" });
    expect(PHRASES.niceHand).toContain(botChat.handEnded(table)[0].text);
  });

  test("a bot that folded with nothing to say stays quiet", () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    finishHand(table, { "Bot Riley": "fold" });
    expect(botChat.handEnded(table)).toEqual([]);
  });
});

describe("phrases", () => {
  test("a phrase used recently isn't picked again right away", () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley"] });
    const said = [];
    for (let hand = 0; hand < 4; hand++) {
      finishHand(table, { "Bot Riley": "loss" });
      for (let i = 0; i <= QUIET_HANDS; i++) finishHand(table, { "Bot Riley": "loss" });
      said.push(...botChat.handEnded(table).map((line) => line.text));
    }
    expect(said).toHaveLength(4);
    expect(new Set(said).size).toBe(4);
  });

  test("when every phrase was used recently, it still avoids the last one", () => {
    const table = makeTable({ random: [0] });
    const state = botChat.chatState(table);
    state.recent = [...PHRASES.playerLeft];
    const [line] = botChat.playerLeft(table);
    expect(line.text).not.toBe(PHRASES.playerLeft[PHRASES.playerLeft.length - 1]);
  });
});

describe("bots swapped and players leaving", () => {
  test("a broke bot says gg on its way out even if it spoke recently, then the table says hi", () => {
    const table = makeTable({ random: [0], bots: ["Bot Riley", "Bot Jules"] });
    botChat.chatState(table).lastSpoke.set("Bot Casey", 0);
    bot(table, "Bot Riley").username = "Bot Quinn"; // Quinn took Casey's seat
    const lines = botChat.botsSwapped(table, [{ left: "Bot Casey", joined: "Bot Quinn" }]);
    expect(lines[0]).toMatchObject({ username: "Bot Casey" });
    expect(PHRASES.botLeaving).toContain(lines[0].text);
    expect(lines).toHaveLength(2);
    expect([...PHRASES.newBotHello, ...PHRASES.greetNewBot]).toContain(lines[1].text);
  });

  test("bots may say goodbye when a player leaves", () => {
    const table = makeTable({ random: [0] });
    const [line] = botChat.playerLeft(table);
    expect(PHRASES.playerLeft).toContain(line.text);
  });
});
