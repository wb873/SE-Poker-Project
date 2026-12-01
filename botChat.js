// Bots at the shared table say a few friendly things in the table chat.
// This module only decides who says what and when; TableController sends the lines.
//
// To keep the chat from getting noisy:
// - Each event only gets a reply some of the time (see CHANCE)
// - Usually one bot answers, at most two, and the second one answers a few seconds later
// - A bot that speaks stays quiet for the next QUIET_HANDS hands
// - A phrase used recently at the table isn't picked again right away

const QUIET_HANDS = 2;
const RECENT_PHRASES = 8; // how many recent phrases to avoid repeating
const MAX_SPEAKERS = 2;

// How likely an event gets any reply, and how likely a second bot joins in
const CHANCE = {
  welcome: { first: 0.8, second: 0.3 },
  handEnd: { first: 0.5, second: 0.2 },
  botSwap: { first: 0.7, second: 0.3 },
  playerLeft: { first: 0.6, second: 0.2 },
};

// When a reply arrives after the event, and how far behind the second one is
const FIRST_DELAY_MS = [1500, 3500];
const SECOND_DELAY_MS = [2000, 3500];

const PHRASES = {
  welcome: ["welcome!", "hey, good luck", "pull up a chair", "hi there", "welcome to the table", "good luck tonight", "hey!"],
  greetNewBot: ["welcome aboard", "hey, new face", "hi, good luck", "welcome in"],
  newBotHello: ["hey all", "hi everyone", "mind if I sit?", "good luck all"],
  niceHand: ["nice hand", "well played", "wow, nice", "good hand", "nicely done", "that's a big one"],
  botWon: ["I'll take it", "finally", "lucky one", "the cards like me today", "nice, that'll help"],
  botLost: ["ugh", "next one", "can't win them all", "dealer's hot", "oof", "that hurt"],
  dealerMissed: ["dealer didn't qualify, I'll take it", "free money", "dealer whiffed"],
  botLeaving: ["gg", "gg, I'm out of chips", "that's me done, gg", "gg all"],
  playerLeft: ["gg", "gg, see ya", "later!", "take care", "gg, come back soon"],
};

// The chat state lives on the table, with its own random so bot moves stay predictable in tests
function chatState(table) {
  if (!table.botChat) {
    table.botChat = { random: Math.random, handCount: 0, lastSpoke: new Map(), recent: [], reactedTo: null };
  }
  return table.botChat;
}

// Call when a new hand is dealt, so the quiet period counts hands
function countHand(table) {
  chatState(table).handCount++;
}

function between(random, [low, high]) {
  return Math.round(low + random() * (high - low));
}

function shuffle(random, items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// A bot that spoke during hand N can speak again from hand N + QUIET_HANDS + 1
function canSpeak(state, username) {
  const last = state.lastSpoke.get(username);
  return last === undefined || state.handCount - last > QUIET_HANDS;
}

// Picks a phrase from the pool that wasn't used recently (falls back to any but the last one)
function pickPhrase(state, pool) {
  const fresh = pool.filter((text) => !state.recent.includes(text));
  const lastUsed = state.recent[state.recent.length - 1];
  const options = fresh.length ? fresh : pool.filter((text) => text !== lastUsed);
  const text = options[Math.floor(state.random() * options.length)] ?? pool[0];
  state.recent.push(text);
  if (state.recent.length > RECENT_PHRASES) state.recent.shift();
  return text;
}

function botsAtTable(table) {
  return [...table.seats.values()].filter((seat) => seat.isBot && !seat.leaving);
}

// Turns a list of candidate { username, pool } replies into timed lines.
// Candidates are tried in order, skipping bots that are quiet or already spoke here.
function speak(table, chance, candidates) {
  const state = chatState(table);
  const lines = [];
  if (state.random() >= chance.first) return lines;

  let delay = between(state.random, FIRST_DELAY_MS);
  for (const { username, pool, ignoreQuiet } of candidates) {
    if (lines.length >= MAX_SPEAKERS) break;
    if (lines.some((line) => line.username === username)) continue;
    if (!ignoreQuiet && !canSpeak(state, username)) continue;
    if (lines.length === 1) {
      if (state.random() >= chance.second) break;
      delay += between(state.random, SECOND_DELAY_MS);
    }
    lines.push({ username, text: pickPhrase(state, pool), delayMs: delay });
    state.lastSpoke.set(username, state.handCount);
  }
  return lines;
}

// A player sat down at the table
function welcome(table, playerName) {
  const state = chatState(table);
  const bots = shuffle(state.random, botsAtTable(table));
  return speak(table, CHANCE.welcome, bots.map((bot) => ({ username: bot.username, pool: PHRASES.welcome })));
}

// The hand just ended. Bots react to their own result, or compliment a player's win.
// Returns nothing if this hand already got its reactions.
function handEnded(table) {
  const state = chatState(table);
  if (table.phase !== "done" || state.reactedTo === table.handId) return [];
  state.reactedTo = table.handId;

  const seats = [...table.seats.values()].filter((seat) => seat.result);
  const bots = shuffle(state.random, botsAtTable(table));
  const playerWon = seats.some((seat) => !seat.isBot && seat.result === "win");

  const candidates = [];
  for (const bot of bots) {
    if (playerWon && state.random() < 0.6) {
      candidates.push({ username: bot.username, pool: PHRASES.niceHand });
    } else if (bot.result === "win") {
      candidates.push({ username: bot.username, pool: PHRASES.botWon });
    } else if (bot.result === "dealer_not_qualified") {
      candidates.push({ username: bot.username, pool: PHRASES.dealerMissed });
    } else if (bot.result === "loss") {
      candidates.push({ username: bot.username, pool: PHRASES.botLost });
    } else if (playerWon) {
      candidates.push({ username: bot.username, pool: PHRASES.niceHand });
    }
  }
  return speak(table, CHANCE.handEnd, candidates);
}

// Broke bots were replaced at the start of a hand: the one leaving says gg,
// and the new bot or someone else at the table may say hi
function botsSwapped(table, changes) {
  const state = chatState(table);
  const lines = [];
  for (const { left, joined } of changes) {
    const others = shuffle(state.random, botsAtTable(table).filter((bot) => bot.username !== joined));
    lines.push(
      ...speak(table, CHANCE.botSwap, [
        // A bot that's leaving for good says goodbye even if it spoke recently
        { username: left, pool: PHRASES.botLeaving, ignoreQuiet: true },
        { username: joined, pool: PHRASES.newBotHello },
        ...others.map((bot) => ({ username: bot.username, pool: PHRASES.greetNewBot })),
      ]),
    );
  }
  return lines;
}

// A player left the table
function playerLeft(table) {
  const state = chatState(table);
  const bots = shuffle(state.random, botsAtTable(table));
  return speak(table, CHANCE.playerLeft, bots.map((bot) => ({ username: bot.username, pool: PHRASES.playerLeft })));
}

module.exports = { welcome, handEnded, botsSwapped, playerLeft, countHand, chatState, PHRASES, QUIET_HANDS };
