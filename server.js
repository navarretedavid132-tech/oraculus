const express = require("express");
const path = require("path");
const { CACHE_TTL_MS, listLeagues, loadAnalysis, loadEvents, searchItems, searchSuggestions } = require("./sports-service");
const { calibratePicks, learningSummary, recordForecasts, syncPendingForecasts } = require("./learning-store");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const publicDirectory = path.join(__dirname, "public");
const eventCaches = new Map();
const refreshPromises = new Map();

app.disable("x-powered-by");
app.use(express.static(publicDirectory));

function cacheKey(query) {
  const searchTerm = String(query.q || "").trim().toLowerCase().replace(/\s+/g, " ");
  const expandsSearchWindow = Boolean(searchTerm && (!query.rg || query.rg === "today"));
  return [query.sp || "", query.lg || "", query.rg || "today", expandsSearchWindow ? "search" : "calendar", searchTerm].join("|");
}
async function getEvents(forceRefresh, query) {
  const key = cacheKey(query);
  for (const [cacheId, snapshot] of eventCaches) {
    if (Date.now() - snapshot.cachedAt > 10 * CACHE_TTL_MS) eventCaches.delete(cacheId);
  }
  const previous = eventCaches.get(key);
  const isFresh = previous && Date.now() - previous.cachedAt < CACHE_TTL_MS;
  if (!forceRefresh && isFresh) return previous;
  if (refreshPromises.has(key)) return refreshPromises.get(key);

  const refresh = loadEvents(new Date(), query).then(data => {
    if (!data.hasSuccessfulProvider && previous) {
      return {
        ...previous,
        stale: true,
        providers: data.providers,
        warning: "No se pudo actualizar; se muestran datos previamente obtenidos."
      };
    }
    if (!data.hasSuccessfulProvider) {
      const error = new Error("No fue posible consultar ninguna fuente deportiva.");
      error.providers = data.providers;
      throw error;
    }
    const snapshot = { ...data, cachedAt: Date.now() };
    if (eventCaches.size >= 100) eventCaches.delete(eventCaches.keys().next().value);
    eventCaches.set(key, snapshot);
    return snapshot;
  }).finally(() => {
    refreshPromises.delete(key);
  });
  refreshPromises.set(key, refresh);
  return refresh;
}

app.get("/api/health", (_request, response) => {
  response.json({ status: "ok", service: "ORACULUS", timestamp: new Date().toISOString() });
});

app.get("/api/ligas", (_request, response) => {
  response.json({ leagues: listLeagues() });
});

app.get("/api/buscar", async (request, response) => {
  try {
    const query = {
      q: request.query.q,
      sp: request.query.sp,
      lg: request.query.lg,
      rg: request.query.rg || "today"
    };
    const data = await getEvents(request.query.refresh === "1", query);
    const foundResults = searchItems(data.items, query);
    const results = await Promise.all(foundResults.map(async item => {
      if (!item.quickForecast || !Array.isArray(item.quickForecast.picks)) return item;
      return {
        ...item,
        quickForecast: {
          ...item.quickForecast,
          picks: await calibratePicks(item.sport, item.quickForecast.picks)
        }
      };
    }));
    await recordForecasts(results, "principal");
    syncPendingForecasts().catch(error => console.warn("No se pudo actualizar el aprendizaje:", error.message));
    const suggestions = searchSuggestions(data.items, query);
    response.json({
      total: results.length,
      results,
      suggestions,
      sourcesUsed: [...new Set(results.flatMap(item => item.sources))],
      providers: data.providers,
      updatedAt: data.updatedAt,
      stale: Boolean(data.stale),
      ...(data.coverageNote ? { coverageNote: data.coverageNote } : {}),
      ...(data.warning ? { warning: data.warning } : {})
    });
  } catch (error) {
    console.error("Error consultando eventos deportivos:", error.message);
    response.status(502).json({
      error: "No se pudieron consultar las fuentes deportivas.",
      providers: error.providers || []
    });
  }
});

app.get("/api/analisis/:eventId", async (request, response) => {
  try {
    const event = [...eventCaches.values()]
      .flatMap(data => data.items)
      .find(item => item.id === request.params.eventId);
    if (!event) {
      response.status(404).json({ error: "Evento no encontrado en la consulta actual." });
      return;
    }
    const analysis = await loadAnalysis(event);
    if (analysis.markets && Array.isArray(analysis.markets.recommendedPicks)) {
      analysis.markets.recommendedPicks = await calibratePicks(event.sport, analysis.markets.recommendedPicks);
      await recordForecasts([{
        ...event,
        quickForecast: { picks: analysis.markets.recommendedPicks }
      }], "multi-mercado");
    }
    response.json(analysis);
  } catch (error) {
    console.error("Error generando análisis deportivo:", error.message);
    response.status(502).json({ error: "No se pudo obtener el análisis verificable del evento." });
  }
});

app.get("/api/aprendizaje", async (_request, response) => {
  response.json(await learningSummary());
});

app.use((error, _request, response, _next) => {
  console.error("Error interno del servidor:", error.message);
  response.status(500).json({ error: "Error interno del servidor." });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`ORACULUS corriendo en http://${HOST}:${PORT}`);
});
const learningTimer = setInterval(() => {
  syncPendingForecasts().catch(error => console.warn("No se pudo actualizar el aprendizaje:", error.message));
}, 15 * 60 * 1000);
learningTimer.unref();
setTimeout(() => {
  syncPendingForecasts().catch(error => console.warn("No se pudo iniciar el aprendizaje:", error.message));
}, 1000).unref();

module.exports = { app, server };
