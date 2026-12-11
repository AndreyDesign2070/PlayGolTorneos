import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import mqtt from "mqtt";

const MQTT_BROKER = "wss://broker.hivemq.com:8884/mqtt";
const APP_ID = "184d974d-929a-4d47-812c-35e4e28a3f4a";
const TOPIC_ACTION = `playgol/v4/action/${APP_ID}`;
const TOPIC_SYNC = `playgol/v4/sync/${APP_ID}`;
const TOPIC_NOTIF = `playgol/v4/notif/${APP_ID}`;
const TOPIC_REQ = `playgol/v4/req/${APP_ID}`;

async function startServer() {
  const app = express();
  const PORT = 3000;
  const DATA_FILE = path.join(process.cwd(), "data.json");
  const UPLOAD_DIR = path.join(process.cwd(), "uploads");

  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }

  // Middlewares
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.use("/uploads", express.static(UPLOAD_DIR));

  // Helper to read state
  const readState = () => {
    try {
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, "utf-8");
        const parsed = JSON.parse(raw);
        return {
          teams: parsed.teams || [],
          tournaments: parsed.tournaments || [],
          matches: parsed.matches || [],
          notifications: parsed.notifications || [],
          deletedTeamIds: Array.isArray(parsed.deletedTeamIds) ? parsed.deletedTeamIds : [],
          deletedTournamentIds: Array.isArray(parsed.deletedTournamentIds) ? parsed.deletedTournamentIds : [],
          deletedMatchIds: Array.isArray(parsed.deletedMatchIds) ? parsed.deletedMatchIds : []
        };
      }
    } catch (e) {
      console.error("Error reading data file:", e);
    }
    return {
      teams: [],
      tournaments: [],
      matches: [],
      notifications: [],
      deletedTeamIds: [],
      deletedTournamentIds: [],
      deletedMatchIds: []
    };
  };

  // Helper to write state
  const writeState = (state: any) => {
    try {
      const delTeams = new Set<string>(Array.isArray(state.deletedTeamIds) ? state.deletedTeamIds : []);
      const delTours = new Set<string>(Array.isArray(state.deletedTournamentIds) ? state.deletedTournamentIds : []);
      const delMatches = new Set<string>(Array.isArray(state.deletedMatchIds) ? state.deletedMatchIds : []);

      const sanitized = {
        ...state,
        teams: (state.teams || []).filter((t: any) => t && t.id && !delTeams.has(t.id)),
        tournaments: (state.tournaments || [])
          .filter((t: any) => t && t.id && !delTours.has(t.id))
          .map((t: any) => ({
            ...t,
            teams: Array.isArray(t.teams) ? t.teams.filter((tt: any) => tt && !delTeams.has(tt.teamId)) : []
          })),
        matches: (state.matches || []).filter(
          (m: any) =>
            m &&
            m.id &&
            !delMatches.has(m.id) &&
            !delTours.has(m.tournamentId) &&
            (!m.teamAId || !delTeams.has(m.teamAId)) &&
            (!m.teamBId || !delTeams.has(m.teamBId))
        ),
        deletedTeamIds: Array.from(delTeams).slice(-500),
        deletedTournamentIds: Array.from(delTours).slice(-500),
        deletedMatchIds: Array.from(delMatches).slice(-1500)
      };
      fs.writeFileSync(DATA_FILE, JSON.stringify(sanitized, null, 2), "utf-8");
      return true;
    } catch (e) {
      console.error("Error writing data file:", e);
      return false;
    }
  };

  // Active SSE Clients for 1:1 real-time sync across computers, mobile, admins and visitors
  const sseClients = new Set<express.Response>();

  const broadcastState = (state: any, specificNotification?: any) => {
    const payload = JSON.stringify({ state, notification: specificNotification, timestamp: Date.now() });
    for (const client of sseClients) {
      try {
        client.write(`data: ${payload}\n\n`);
      } catch (err) {
        sseClients.delete(client);
      }
    }
  };

  // Connect to Cloud Realtime MQTT broker for universal 1:1 cross-device synchronization
  let mqttClient: mqtt.MqttClient | null = null;
  try {
    mqttClient = mqtt.connect(MQTT_BROKER, {
      clientId: `server-${Date.now()}`,
      clean: true,
      reconnectPeriod: 2000,
      keepalive: 30
    });

    mqttClient.on("connect", () => {
      console.log("Server connected to MQTT Cloud Broker");
      mqttClient?.subscribe([TOPIC_ACTION, TOPIC_NOTIF], { qos: 1 });
    });

    mqttClient.on("message", (topic, msg) => {
      try {
        const payload = JSON.parse(msg.toString());
        if (topic === TOPIC_ACTION && payload && payload.action) {
          const action = payload.action;
          const current = readState();
          let modified = false;
          let notifToSend = null;

          const delTeams = new Set<string>(current.deletedTeamIds || []);
          const delTours = new Set<string>(current.deletedTournamentIds || []);
          const delMatches = new Set<string>(current.deletedMatchIds || []);

          if (action.type === "MATCH_SCORE_UPDATE") {
            if (!delMatches.has(action.matchId)) {
              current.matches = current.matches.map((m: any) => {
                if (m.id === action.matchId) {
                  return {
                    ...m,
                    scoreA: action.scoreA,
                    scoreB: action.scoreB,
                    penaltiesA: action.penaltiesA ?? m.penaltiesA,
                    penaltiesB: action.penaltiesB ?? m.penaltiesB,
                    played: action.played
                  };
                }
                return m;
              });
              modified = true;
            }
          } else if (action.type === "MATCHES_UPDATE" && Array.isArray(action.matches)) {
            const validIncoming = action.matches.filter((m: any) => m && m.id && !delMatches.has(m.id));
            if (action.tournamentId && !delTours.has(action.tournamentId)) {
              const otherMatches = current.matches.filter((m: any) => m.tournamentId !== action.tournamentId);
              current.matches = [...otherMatches, ...validIncoming];
            } else {
              const updateMap = new Map(validIncoming.map((m: any) => [m.id, m]));
              current.matches = current.matches.map((m: any) => updateMap.get(m.id) || m);
              validIncoming.forEach((m: any) => {
                if (!current.matches.some((cm: any) => cm.id === m.id)) {
                  current.matches.push(m);
                }
              });
            }
            modified = true;
          } else if (action.type === "MATCH_ADD" && action.match) {
            if (!delMatches.has(action.match.id) && !delTours.has(action.match.tournamentId)) {
              if (!current.matches.some((m: any) => m.id === action.match.id)) {
                current.matches = [...current.matches, action.match];
                modified = true;
              }
            }
          } else if (action.type === "MATCH_DELETE" && action.matchId) {
            delMatches.add(action.matchId);
            current.deletedMatchIds = Array.from(delMatches).slice(-1500);
            current.matches = current.matches.filter((m: any) => m.id !== action.matchId);
            modified = true;
          } else if (action.type === "TOURNAMENT_CREATE" && action.tournament) {
            if (!delTours.has(action.tournament.id) && !current.tournaments.some((t: any) => t.id === action.tournament.id)) {
              current.tournaments = [action.tournament, ...current.tournaments];
              if (Array.isArray(action.matches)) {
                const validNewMatches = action.matches.filter((m: any) => m && m.id && !delMatches.has(m.id));
                current.matches = [...current.matches, ...validNewMatches];
              }
              modified = true;
            }
          } else if (action.type === "TOURNAMENT_UPDATE" && action.tournament) {
            if (!delTours.has(action.tournament.id)) {
              current.tournaments = current.tournaments.map((t: any) => t.id === action.tournament.id ? action.tournament : t);
              modified = true;
            }
          } else if (action.type === "TOURNAMENT_DELETE" && action.tournamentId) {
            delTours.add(action.tournamentId);
            current.deletedTournamentIds = Array.from(delTours).slice(-500);
            current.matches
              .filter((m: any) => m.tournamentId === action.tournamentId)
              .forEach((m: any) => delMatches.add(m.id));
            current.deletedMatchIds = Array.from(delMatches).slice(-1500);
            current.tournaments = current.tournaments.filter((t: any) => t.id !== action.tournamentId);
            current.matches = current.matches.filter((m: any) => m.tournamentId !== action.tournamentId);
            modified = true;
          } else if (action.type === "TEAM_CREATE" && action.team) {
            if (!delTeams.has(action.team.id) && !current.teams.some((t: any) => t.id === action.team.id)) {
              current.teams = [...current.teams, action.team];
              modified = true;
            }
          } else if (action.type === "TEAM_UPDATE" && action.team) {
            if (!delTeams.has(action.team.id)) {
              current.teams = current.teams.map((t: any) => t.id === action.team.id ? action.team : t);
              modified = true;
            }
          } else if (action.type === "TEAM_DELETE" && action.teamId) {
            delTeams.add(action.teamId);
            current.deletedTeamIds = Array.from(delTeams).slice(-500);
            current.matches
              .filter((m: any) => m.teamAId === action.teamId || m.teamBId === action.teamId)
              .forEach((m: any) => delMatches.add(m.id));
            current.deletedMatchIds = Array.from(delMatches).slice(-1500);
            current.teams = current.teams.filter((t: any) => t.id !== action.teamId);
            current.tournaments = current.tournaments.map((t: any) => ({
              ...t,
              teams: Array.isArray(t.teams) ? t.teams.filter((tt: any) => tt.teamId !== action.teamId) : []
            }));
            current.matches = current.matches.filter((m: any) => m.teamAId !== action.teamId && m.teamBId !== action.teamId);
            modified = true;
          }

          if (action.notifText) {
            notifToSend = {
              id: `notif-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
              text: action.notifText,
              timestamp: Date.now(),
              tournamentId: action.tournamentId
            };
            current.notifications = [notifToSend, ...(current.notifications || [])].slice(0, 30);
            modified = true;
          }

          if (modified) {
            writeState(current);
            broadcastState(current, notifToSend);
          }
        }
      } catch (err) {}
    });
  } catch (err) {
    console.warn("MQTT server init:", err);
  }

  // Heartbeat every 15 seconds to keep SSE streams alive on mobile networks
  setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(`: heartbeat\n\n`);
      } catch (err) {
        sseClients.delete(client);
      }
    }
  }, 15000);

  // Static Assets for PWA and Standalone App shortcut icon
  app.get("/logo-pg.svg", (req, res) => {
    res.setHeader("Content-Type", "image/svg+xml");
    res.send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512">
  <rect width="512" height="512" rx="100" fill="#020617" stroke="#1e293b" stroke-width="12"/>
  <text x="50%" y="63%" font-family="system-ui, -apple-system, sans-serif" font-weight="900" font-size="250" text-anchor="middle" letter-spacing="-15">
    <tspan fill="#ffffff">P</tspan><tspan fill="#10b981">G</tspan>
  </text>
</svg>`);
  });

  app.get("/manifest.json", (req, res) => {
    res.json({
      "name": "PlayGol",
      "short_name": "PlayGol",
      "description": "Administración Profesional de Torneos de Fútbol",
      "start_url": "/",
      "display": "standalone",
      "background_color": "#020617",
      "theme_color": "#020617",
      "orientation": "portrait-primary",
      "icons": [
        {
          "src": "/logo-pg.svg",
          "sizes": "512x512",
          "type": "image/svg+xml"
        }
      ]
    });
  });

  // API Routes
  // 1. Real-time Server-Sent Events (SSE) stream for instant 1:1 sync across devices
  app.get("/api/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    // Send initial state immediately upon connection
    const initialState = readState();
    res.write(`data: ${JSON.stringify({ state: initialState, timestamp: Date.now() })}\n\n`);

    sseClients.add(res);

    req.on("close", () => {
      sseClients.delete(res);
    });
  });

  // 2. Read full state
  app.get("/api/state", (req, res) => {
    const state = readState();
    res.json(state);
  });

  // Image upload endpoint for persistent shields and tournament logos
  app.post("/api/upload-image", (req, res) => {
    try {
      const { image } = req.body;
      if (!image || typeof image !== "string") {
        return res.status(400).json({ error: "Missing image data" });
      }

      // Return the base64 data url directly so it can be stored permanently in Firestore/state
      return res.json({ success: true, url: image });
    } catch (err: any) {
      console.error("Error saving uploaded image:", err);
      return res.status(500).json({ error: "Failed to save image" });
    }
  });

  // 3. Write and broadcast full state
  app.post("/api/state", (req, res) => {
    const {
      teams,
      tournaments,
      matches,
      notifications,
      notification,
      deletedTeamIds,
      deletedTournamentIds,
      deletedMatchIds
    } = req.body;
    if (!Array.isArray(teams) || !Array.isArray(tournaments) || !Array.isArray(matches)) {
      return res.status(400).json({ error: "Invalid state structure" });
    }
    const existing = readState();
    const fullState = {
      teams,
      tournaments,
      matches,
      notifications: Array.isArray(notifications) ? notifications : [],
      deletedTeamIds: Array.from(new Set([...(existing.deletedTeamIds || []), ...(Array.isArray(deletedTeamIds) ? deletedTeamIds : [])])).slice(-500),
      deletedTournamentIds: Array.from(new Set([...(existing.deletedTournamentIds || []), ...(Array.isArray(deletedTournamentIds) ? deletedTournamentIds : [])])).slice(-500),
      deletedMatchIds: Array.from(new Set([...(existing.deletedMatchIds || []), ...(Array.isArray(deletedMatchIds) ? deletedMatchIds : [])])).slice(-1500)
    };
    const success = writeState(fullState);
    if (success) {
      // Broadcast real-time 1:1 update to all active devices/visitors immediately
      broadcastState(fullState, notification);

      if (mqttClient && mqttClient.connected) {
        mqttClient.publish(
          TOPIC_SYNC,
          JSON.stringify({
            ...fullState,
            notification,
            timestamp: Date.now(),
            senderId: "server"
          }),
          { retain: false, qos: 1 }
        );
      }

      res.json({ success: true, timestamp: Date.now() });
    } else {
      res.status(500).json({ error: "Failed to save state" });
    }
  });

  // 4. Send specific notification
  app.post("/api/notify", (req, res) => {
    const { notification } = req.body;
    if (!notification || !notification.text) {
      return res.status(400).json({ error: "Invalid notification payload" });
    }
    const state = readState();
    const existingNotifs = Array.isArray(state.notifications) ? state.notifications : [];
    const updatedNotifs = [notification, ...existingNotifs.filter((n: any) => n.id !== notification.id)].slice(0, 50);
    state.notifications = updatedNotifs;
    writeState(state);
    broadcastState(state, notification);

    if (mqttClient && mqttClient.connected) {
      mqttClient.publish(
        TOPIC_SYNC,
        JSON.stringify({
          ...state,
          notification,
          timestamp: Date.now(),
          senderId: "server"
        }),
        { retain: false, qos: 1 }
      );
      mqttClient.publish(TOPIC_NOTIF, JSON.stringify(notification), { qos: 1 });
    }

    res.json({ success: true, notifications: updatedNotifs });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
