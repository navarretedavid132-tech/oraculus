const fs = require("node:fs/promises");
const path = require("node:path");

const DATA_DIRECTORY = process.env.ORACULUS_DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIRECTORY, "forecast-learning.json");
const BUCKET_SIZE = 10;
const PRIOR_STRENGTH = 20;
const MIN_BUCKET_SAMPLE = 12;
const MAX_RESOLVED = 12000;

let statePromise;
let writeQueue = Promise.resolve();

function emptyState() {
  return { version: 1, pending: [], resolved: [], ignored: 0, updatedAt: null };
}

async function getState() {
  if (!statePromise) {
    statePromise = fs.readFile(DATA_FILE, "utf8").then(JSON.parse).catch(error => {
      if (error.code !== "ENOENT") console.error("No se pudo leer el historial de aprendizaje:", error.message);
      return emptyState();
    });
  }
  return statePromise;
}

async function saveState(state) {
  const operation = writeQueue.then(async () => {
    await fs.mkdir(DATA_DIRECTORY, { recursive: true });
    const tempFile = `${DATA_FILE}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }), "utf8");
    await fs.rename(tempFile, DATA_FILE);
    statePromise = Promise.resolve({ ...state, updatedAt: new Date().toISOString() });
  });
  writeQueue = operation.catch(error => console.error("No se pudo guardar el aprendizaje:", error.message));
  await operation;
}

function normalized(text) {
  return String(text || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

function pickCategory(sport, selection) {
  const value = normalized(selection);
  if (/mas de|menos de|over|under/.test(value) && /gol|punto|canasta|corner|tarjeta|set|round/.test(value)) return "total";
  if (/ambos equipos marcan|both teams to score/.test(value)) return "both-score";
  if (/anota al menos un gol|marca al menos un gol/.test(value)) return "team-score";
  if (/empate|\b1x\b|\bx2\b|sin empate|gana /.test(value)) return "winner";
  return sport === "UFC" || sport === "NBA" || sport === "Tenis" ? "winner" : "other";
}

function calibratePicks(sport, picks) {
  if (!Array.isArray(picks) || !picks.length) return picks;
  const state = getState();
  return state.then(data => picks.map(pick => {
    const original = Number(pick.probability);
    if (!Number.isFinite(original) || original <= 0 || original >= 100) return pick;
    const category = pickCategory(sport, pick.selection || pick.outcome);
    const bucket = Math.floor(original / BUCKET_SIZE);
    const samples = data.resolved.filter(result => result.sport === sport
      && result.category === category && result.bucket === bucket);
    if (samples.length < MIN_BUCKET_SAMPLE) return pick;
    const expected = bucket * BUCKET_SIZE + BUCKET_SIZE / 2;
    const hits = samples.filter(result => result.hit).length;
    const calibrated = Math.round((hits + expected * PRIOR_STRENGTH / 100)
      / (samples.length + PRIOR_STRENGTH) * 100);
    return {
      ...pick,
      probability: Math.max(1, Math.min(99, calibrated)),
      calibration: { sampleSize: samples.length, method: "frecuencia observada suavizada" }
    };
  }));
}

function serializablePicks(sport, picks) {
  return (Array.isArray(picks) ? picks : []).flatMap(pick => {
    const selection = String(pick.selection || pick.outcome || "").trim();
    const probability = Number(pick.probability);
    if (!selection || !Number.isFinite(probability) || probability <= 0 || probability >= 100) return [];
    return [{
      selection,
      probability,
      category: pickCategory(sport, selection),
      support: String(pick.support || "")
    }];
  });
}

async function recordForecasts(items, model = "principal") {
  const state = await getState();
  let changed = false;
  for (const item of items || []) {
    const provider = item.espn
      ? { type: "espn", baseUrl: item.espn.baseUrl, eventId: item.espn.eventId }
      : item.learningSource;
    if (!provider || !item.quickForecast || !item.quickForecast.picks) continue;
    const picks = serializablePicks(item.sport, item.quickForecast.picks);
    if (!picks.length) continue;
    let entry = state.pending.find(candidate => candidate.eventId === item.id);
    if (!entry) {
      entry = {
        eventId: item.id,
        sport: item.sport,
        league: item.league || "",
        timestamp: item.timestamp,
        home: item.participants?.home?.name || "",
        away: item.participants?.away?.name || "",
        provider,
        forecasts: [],
        lastCheckedAt: 0
      };
      state.pending.push(entry);
      changed = true;
    }
    if (!entry.forecasts.some(forecast => forecast.model === model)) {
      entry.forecasts.push({ model, picks });
      changed = true;
    }
  }
  if (state.pending.length > 2500) state.pending.splice(0, state.pending.length - 2500);
  if (changed) await saveState(state);
}

function extractEspnResult(summary) {
  const competition = summary?.header?.competitions?.[0]
    || summary?.boxscore?.competitions?.[0];
  const status = competition?.status?.type || summary?.header?.competitions?.[0]?.status?.type;
  if (!status || (status.state !== "post" && status.completed !== true)) return null;
  const competitors = competition.competitors || [];
  const home = competitors.find(team => team.homeAway === "home") || competitors[0];
  const away = competitors.find(team => team.homeAway === "away") || competitors[1];
  if (!home || !away) return null;
  const scoreOf = team => Number(team.score?.displayValue ?? team.score);
  const homeScore = scoreOf(home);
  const awayScore = scoreOf(away);
  const winner = competitors.find(team => team.winner === true);
  return {
    homeScore: Number.isFinite(homeScore) ? homeScore : null,
    awayScore: Number.isFinite(awayScore) ? awayScore : null,
    winner: winner && (winner.athlete?.displayName || winner.team?.displayName || winner.displayName || winner.name) || null
  };
}

async function resolveFromEspn(provider) {
  const url = `${provider.baseUrl}/summary?event=${encodeURIComponent(provider.eventId)}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`ESPN HTTP ${response.status}`);
  return extractEspnResult(await response.json());
}

async function resolveFromAnfp(entry) {
  const provider = entry.provider;
  const response = await fetch(provider.url, { signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error(`ANFP HTTP ${response.status}`);
  const html = await response.text();
  const chunks = String(html).split(/<div class="anwp-fl-game\b/).slice(1);
  const card = chunks.find(chunk => new RegExp(`data-anwp-match="${provider.matchId}"`).test(chunk));
  if (!card || !/\bgame-status-1\b/.test(card)) return null;
  const home = card.match(/class="[^\"]*match-slim__scores-home[^\"]*"[^>]*>([\s\S]*?)<\/span>/);
  const away = card.match(/class="[^\"]*match-slim__scores-away[^\"]*"[^>]*>([\s\S]*?)<\/span>/);
  if (!home || !away) return null;
  const homeScore = Number(home[1].replace(/<[^>]+>/g, "").trim());
  const awayScore = Number(away[1].replace(/<[^>]+>/g, "").trim());
  if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) return null;
  return { homeScore, awayScore, winner: null };
}

function gradePick(entry, pick, result) {
  const selection = normalized(pick.selection);
  const home = normalized(entry.home);
  const away = normalized(entry.away);
  const hasScore = Number.isFinite(result.homeScore) && Number.isFinite(result.awayScore);
  const winner = result.winner ? normalized(result.winner) : hasScore
    ? result.homeScore > result.awayScore ? home
      : result.awayScore > result.homeScore ? away : "empate"
    : null;
  let actual;
  const namedWin = selection.match(/^gana\s+(.+)$/);
  if (namedWin) {
    const team = namedWin[1];
    if (winner === null) return null;
    actual = winner === team || team.includes(winner) || winner.includes(team);
  } else if (selection === "empate") {
    if (!hasScore) return null;
    actual = result.homeScore === result.awayScore;
  } else if (/sin empate|gana alguno/.test(selection)) {
    if (!hasScore) return null;
    actual = result.homeScore !== result.awayScore;
  } else if (/\b1x\b/.test(selection)) {
    if (!hasScore) return null;
    actual = result.homeScore >= result.awayScore;
  } else if (/\bx2\b/.test(selection)) {
    if (!hasScore) return null;
    actual = result.awayScore >= result.homeScore;
  } else if (/ambos equipos marcan|both teams to score/.test(selection)) {
    if (!hasScore) return null;
    actual = result.homeScore > 0 && result.awayScore > 0;
  } else if (/mas de|over/.test(selection) && /gol|punto|corner|tarjeta|set|round/.test(selection)) {
    if (!hasScore) return null;
    const line = Number((selection.match(/(?:mas de|over)\s*(\d+(?:\.\d+)?)/) || [])[1]);
    if (!Number.isFinite(line) || !/gol/.test(selection)) return null;
    actual = result.homeScore + result.awayScore > line;
  } else if (/menos de|under/.test(selection) && /gol/.test(selection)) {
    if (!hasScore) return null;
    const line = Number((selection.match(/(?:menos de|under)\s*(\d+(?:\.\d+)?)/) || [])[1]);
    if (!Number.isFinite(line)) return null;
    actual = result.homeScore + result.awayScore < line;
  } else if (/anota al menos un gol|marca al menos un gol/.test(selection)) {
    if (!hasScore) return null;
    if (home && selection.includes(home)) actual = result.homeScore > 0;
    else if (away && selection.includes(away)) actual = result.awayScore > 0;
    else return null;
  } else return null;
  return actual ? 1 : 0;
}

async function syncPendingForecasts() {
  const state = await getState();
  const now = Date.now();
  const due = state.pending.filter(entry => entry.timestamp < now - 90 * 60 * 1000
    && now - entry.lastCheckedAt > 15 * 60 * 1000).slice(0, 20);
  if (!due.length) return;
  let changed = false;
  for (let index = 0; index < due.length; index += 4) {
    const batch = due.slice(index, index + 4);
    await Promise.all(batch.map(async entry => {
      try {
        const result = entry.provider.type === "anwp"
          ? await resolveFromAnfp(entry)
          : await resolveFromEspn(entry.provider);
        entry.lastCheckedAt = now;
        changed = true;
        if (!result) return;
        let graded = 0;
        for (const forecast of entry.forecasts) {
          for (const pick of forecast.picks) {
            const hit = gradePick(entry, pick, result);
            if (hit === null) continue;
            state.resolved.push({
              sport: entry.sport,
              category: pick.category,
              bucket: Math.floor(pick.probability / BUCKET_SIZE),
              probability: pick.probability,
              hit,
              model: forecast.model,
              resolvedAt: new Date(now).toISOString()
            });
            graded++;
          }
        }
        state.ignored += entry.forecasts.reduce((count, forecast) => count + forecast.picks.length, 0) - graded;
        state.pending = state.pending.filter(candidate => candidate.eventId !== entry.eventId);
      } catch (error) {
        entry.lastCheckedAt = now;
        changed = true;
        console.warn(`No se pudo evaluar ${entry.eventId}: ${error.message}`);
      }
    }));
  }
  if (state.resolved.length > MAX_RESOLVED) state.resolved.splice(0, state.resolved.length - MAX_RESOLVED);
  if (changed) await saveState(state);
}

async function learningSummary() {
  const state = await getState();
  const correct = state.resolved.filter(result => result.hit).length;
  return {
    pending: state.pending.length,
    evaluatedPredictions: state.resolved.length,
    correct,
    incorrect: state.resolved.length - correct,
    ignored: state.ignored,
    accuracyPercent: state.resolved.length ? Math.round(correct / state.resolved.length * 100) : null,
    updatedAt: state.updatedAt
  };
}

module.exports = { calibratePicks, learningSummary, recordForecasts, syncPendingForecasts };
