import { handleDiscordBotRequest, runDiscordBotCron } from "./discord-bot.js";
let cachedToken = null;
let tokenExpiresAt = 0;

const corsOrigin = "https://deadbyend.com";
const maxSize = 25 * 1024 * 1024;
const CHAT_COOLDOWN_MS = 10000;

const BOT_REDIRECT_URI =
  "https://dead-by-end-live-checker.kayxz0000.workers.dev/twitch/callback";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json",
      "Cache-Control": "no-store"
    }
  });
}

function authorized(request, env) {
  return !!env.FAN_ADMIN_TOKEN &&
    request.headers.get("Authorization") ===
    `Bearer ${env.FAN_ADMIN_TOKEN}`;
}

function validId(id) {
  return /^[a-f0-9-]{36}$/i.test(id || "");
}

function redirectToSite(status) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: `${corsOrigin}/?bot=${encodeURIComponent(status)}`
    }
  });
}

async function getAppToken(env) {
  if (cachedToken && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  const result = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.TWITCH_CLIENT_ID,
      client_secret: env.TWITCH_CLIENT_SECRET,
      grant_type: "client_credentials"
    })
  });

  if (!result.ok) throw new Error("Twitch app authentication failed.");

  const data = await result.json();
  cachedToken = data.access_token;
  tokenExpiresAt = Date.now() + Math.max(60, data.expires_in - 300) * 1000;
  return cachedToken;
}

function defaultBracket() {
  return {
    rounds: [
      {
        name: "Quarter-finals",
        matches: [
          ["Team 1", "Team 2"],
          ["Team 3", "Team 4"],
          ["Team 5", "Team 6"],
          ["Team 7", "Team 8"]
        ]
      },
      {
        name: "Semi-finals",
        matches: [
          ["Winner QF1", "Winner QF2"],
          ["Winner QF3", "Winner QF4"]
        ]
      },
      {
        name: "Final",
        matches: [["Winner SF1", "Winner SF2"]]
      }
    ]
  };
}

function validBracket(bracket) {
  return (
    bracket &&
    Array.isArray(bracket.rounds) &&
    bracket.rounds.length >= 1 &&
    bracket.rounds.length <= 8 &&
    bracket.rounds.every(round =>
      typeof round.name === "string" &&
      round.name.length <= 50 &&
      Array.isArray(round.matches) &&
      round.matches.length <= 16 &&
      round.matches.every(match =>
        Array.isArray(match) &&
        match.length === 2 &&
        match.every(team =>
          typeof team === "string" &&
          team.length <= 60
        )
      )
    )
  );
}

async function broadcastTournamentBracket(env, bracket) {
  if (!env.TOURNAMENT_LIVE) {
    throw new Error("TOURNAMENT_LIVE Durable Object binding is missing.");
  }

  const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
  const stub = env.TOURNAMENT_LIVE.get(id);
  const result = await stub.fetch("https://tournament-live.internal/broadcast", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ bracket })
  });

  if (!result.ok) throw new Error("Live bracket broadcast failed.");
}

async function getBotToken(env) {
  const key = "twitch/bot-token.json";
  const object = await env.FAN_PICS.get(key);
  if (!object) throw new Error("Bot account is not connected.");

  let token = await object.json();
  if (Date.now() < token.expiresAt - 60000) return token;

  const refreshResponse = await fetch("https://id.twitch.tv/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: token.refreshToken,
      client_id: env.BOT_TWITCH_CLIENT_ID,
      client_secret: env.BOT_TWITCH_CLIENT_SECRET
    })
  });

  if (!refreshResponse.ok) {
    throw new Error("Bot login expired. Reconnect the bot account.");
  }

  const refreshed = await refreshResponse.json();
  token = {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token || token.refreshToken,
    expiresAt: Date.now() + refreshed.expires_in * 1000,
    userId: token.userId
  };

  await env.FAN_PICS.put(key, JSON.stringify(token));
  return token;
}

export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runDiscordBotCron(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);

    const discordBotResponse = await handleDiscordBotRequest(request, env);
    if (discordBotResponse) return discordBotResponse;

    if (request.method === "OPTIONS") return response({});

    if (url.pathname === "/vods" && request.method === "GET") {
      try {
        const appToken = await getAppToken(env);
        const headers = {
          "Client-ID": env.TWITCH_CLIENT_ID,
          Authorization: `Bearer ${appToken}`
        };
        const userResponse = await fetch(
          "https://api.twitch.tv/helix/users?login=dead_by_end",
          { headers }
        );
        if (!userResponse.ok) throw new Error("Could not look up the Twitch channel.");
        const userData = await userResponse.json();
        const broadcaster = userData.data?.[0];
        if (!broadcaster?.id) return response({ error: "Twitch channel was not found." }, 404);

        const params = new URLSearchParams({
          user_id: broadcaster.id,
          type: "archive",
          sort: "time",
          first: "20"
        });
        const cursor = url.searchParams.get("after");
        if (cursor) params.set("after", cursor);
        const videosResponse = await fetch(
          `https://api.twitch.tv/helix/videos?${params.toString()}`,
          { headers }
        );
        if (!videosResponse.ok) throw new Error("Twitch could not load the VOD archive.");
        const videosData = await videosResponse.json();
        return response({
          success: true,
          videos: (videosData.data || []).map(video => ({
            id: video.id,
            title: video.title,
            createdAt: video.created_at,
            duration: video.duration,
            views: video.view_count,
            thumbnail: video.thumbnail_url,
            url: video.url
          })),
          cursor: videosData.pagination?.cursor || null
        });
      } catch (error) {
        return response({ error: error.message || "Could not load the VOD archive." }, 502);
      }
    }

    if (url.pathname === "/clips/random" && request.method === "GET") {
      try {
        const appToken = await getAppToken(env);
        const broadcasterResponse = await fetch(
          "https://api.twitch.tv/helix/users?login=dead_by_end",
          {
            headers: {
              "Client-ID": env.TWITCH_CLIENT_ID,
              Authorization: `Bearer ${appToken}`
            }
          }
        );
        if (!broadcasterResponse.ok) throw new Error("Could not find the Twitch channel.");

        const broadcasterData = await broadcasterResponse.json();
        const broadcaster = broadcasterData.data?.[0];
        if (!broadcaster?.id) throw new Error("Twitch channel was not found.");

        const clipsResponse = await fetch(
          `https://api.twitch.tv/helix/clips?broadcaster_id=${encodeURIComponent(broadcaster.id)}&first=100`,
          {
            headers: {
              "Client-ID": env.TWITCH_CLIENT_ID,
              Authorization: `Bearer ${appToken}`
            }
          }
        );
        if (!clipsResponse.ok) throw new Error("Could not load Twitch clips.");

        const clipsData = await clipsResponse.json();
        const clips = clipsData.data || [];
        if (clips.length === 0) {
          return response({ error: "No clips were found for dead_by_end yet." }, 404);
        }

        const clip = clips[Math.floor(Math.random() * clips.length)];
        const embedUrl =
          `https://clips.twitch.tv/embed?clip=${encodeURIComponent(clip.id)}` +
          `&parent=deadbyend.com&parent=v4rxy.github.io`;

        return response({
          success: true,
          id: clip.id,
          title: clip.title,
          creator: clip.creator_name,
          views: clip.view_count,
          thumbnail: clip.thumbnail_url,
          url: clip.url,
          embedUrl
        });
      } catch (error) {
        return response({ error: error.message || "Could not find a random clip." }, 502);
      }
    }

    if (url.pathname === "/twitch/login" && request.method === "POST") {
      if (!authorized(request, env)) return response({ error: "Unauthorized." }, 401);
      if (!env.BOT_TWITCH_CLIENT_ID || !env.BOT_TWITCH_CLIENT_SECRET) {
        return response({ error: "Bot Twitch credentials are missing." }, 500);
      }

      const state = crypto.randomUUID();
      await env.FAN_PICS.put(
        `twitch/oauth-state/${state}`,
        JSON.stringify({ createdAt: Date.now() }),
        { httpMetadata: { contentType: "application/json" } }
      );

      const params = new URLSearchParams({
        client_id: env.BOT_TWITCH_CLIENT_ID,
        redirect_uri: BOT_REDIRECT_URI,
        response_type: "code",
        scope: "user:write:chat",
        state,
        force_verify: "true"
      });

      return response({
        authorizeUrl: `https://id.twitch.tv/oauth2/authorize?${params}`
      });
    }

    if (url.pathname === "/twitch/callback" && request.method === "GET") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const oauthError = url.searchParams.get("error");

      // Twitch returns either code + state, or an error. Keep callback
      // diagnostics visible so a failed OAuth round-trip can be identified.
      if (oauthError) {
        console.error("Twitch OAuth callback returned an error:", {
          error: oauthError,
          errorDescription: url.searchParams.get("error_description")
        });
        return redirectToSite("connection-failed");
      }

      if (!code || !state || !/^[a-f0-9-]{36}$/i.test(state)) {
        console.error("Invalid Twitch OAuth callback:", {
          hasCode: Boolean(code),
          hasState: Boolean(state),
          stateFormatValid: Boolean(state && /^[a-f0-9-]{36}$/i.test(state)),
          queryKeys: [...url.searchParams.keys()]
        });

        return new Response(
          "Twitch callback is missing required authorization data. Start a fresh login from the website's Connect Twitch page. Do not open this callback URL manually. Check Cloudflare Worker logs for callback diagnostics.",
          {
            status: 400,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Cache-Control": "no-store"
            }
          }
        );
      }

      const stateKey = `twitch/oauth-state/${state}`;
      const savedState = await env.FAN_PICS.get(stateKey);
      if (!savedState) return redirectToSite("expired-login");
      const stateData = await savedState.json();
      await env.FAN_PICS.delete(stateKey);
      if (!stateData?.createdAt || Date.now() - stateData.createdAt > 10 * 60 * 1000) {
        return redirectToSite("expired-login");
      }

      try {
        const tokenResponse = await fetch("https://id.twitch.tv/oauth2/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.BOT_TWITCH_CLIENT_ID,
            client_secret: env.BOT_TWITCH_CLIENT_SECRET,
            code,
            grant_type: "authorization_code",
            redirect_uri: BOT_REDIRECT_URI
          })
        });
        if (!tokenResponse.ok) return redirectToSite("token-failed");

        const tokenData = await tokenResponse.json();
        if (!tokenData.access_token || !tokenData.refresh_token) {
          return redirectToSite("token-failed");
        }

        const userResponse = await fetch("https://api.twitch.tv/helix/users", {
          headers: {
            "Client-ID": env.BOT_TWITCH_CLIENT_ID,
            Authorization: `Bearer ${tokenData.access_token}`
          }
        });
        if (!userResponse.ok) return redirectToSite("account-check-failed");

        const userData = await userResponse.json();
        const botUser = userData.data?.[0];
        if (!botUser?.id) return redirectToSite("account-check-failed");

        await env.FAN_PICS.put(
          "twitch/bot-token.json",
          JSON.stringify({
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresAt: Date.now() + tokenData.expires_in * 1000,
            userId: botUser.id
          })
        );

        return redirectToSite("connected");
      } catch {
        return redirectToSite("connection-failed");
      }
    }

    if (url.pathname === "/chat/count" && request.method === "GET") {
      try {
        const object = await env.FAN_PICS.get("twitch/chat-count");
        const savedCount = object ? Number(await object.text()) : 0;
        return response({
          count: Number.isSafeInteger(savedCount) && savedCount >= 0 ? savedCount : 0
        });
      } catch {
        return response({ error: "Could not load the chat count." }, 500);
      }
    }

    if (url.pathname === "/chat/send" && request.method === "POST") {
      try {
        const cooldownKey = "twitch/chat-cooldown";
        const previous = await env.FAN_PICS.get(cooldownKey);
        if (previous) {
          const lastSent = Number(await previous.text());
          const remaining = CHAT_COOLDOWN_MS - (Date.now() - lastSent);
          if (remaining > 0) {
            return response({
              error: "Please wait before sending the next number.",
              retryAfterMs: remaining
            }, 429);
          }
        }

        const countKey = "twitch/chat-count";
        const countObject = await env.FAN_PICS.get(countKey);
        const currentCount = countObject ? Number(await countObject.text()) : 0;
        if (
          !Number.isSafeInteger(currentCount) ||
          currentCount < 0 ||
          currentCount >= Number.MAX_SAFE_INTEGER
        ) {
          return response({ error: "The counter needs to be reset." }, 500);
        }

        const nextNumber = currentCount + 1;
        const botToken = await getBotToken(env);
        const appToken = await getAppToken(env);

        const broadcasterResponse = await fetch(
          "https://api.twitch.tv/helix/users?login=dead_by_end",
          {
            headers: {
              "Client-ID": env.TWITCH_CLIENT_ID,
              Authorization: `Bearer ${appToken}`
            }
          }
        );
        if (!broadcasterResponse.ok) throw new Error("Could not find the Twitch channel.");

        const broadcasterData = await broadcasterResponse.json();
        const broadcaster = broadcasterData.data?.[0];
        if (!broadcaster?.id) throw new Error("Twitch channel was not found.");

        const sendResponse = await fetch("https://api.twitch.tv/helix/chat/messages", {
          method: "POST",
          headers: {
            "Client-ID": env.BOT_TWITCH_CLIENT_ID,
            Authorization: `Bearer ${botToken.accessToken}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            broadcaster_id: broadcaster.id,
            sender_id: botToken.userId,
            message: String(nextNumber)
          })
        });

        const sendData = await sendResponse.json();
        if (!sendResponse.ok) {
          return response({
            error: sendData.message || "Twitch could not send the number."
          }, sendResponse.status);
        }

        await env.FAN_PICS.put(countKey, String(nextNumber));
        await env.FAN_PICS.put(cooldownKey, String(Date.now()), { expirationTtl: 60 });
        return response({ success: true, count: nextNumber });
      } catch (error) {
        return response({ error: error.message || "Could not send number." }, 502);
      }
    }

    if (url.pathname === "/submit" && request.method === "POST") {
      const form = await request.formData();
      const file = form.get("picture");
      if (!file || typeof file.arrayBuffer !== "function") {
        return response({ error: "Choose a file first." }, 400);
      }
      if (file.size > maxSize) {
        return response({ error: "Maximum file size is 25 MB." }, 400);
      }

      const allowed = [
        "image/jpeg", "image/png", "image/webp", "image/gif",
        "video/mp4", "video/webm"
      ];
      if (!allowed.includes(file.type)) {
        return response({ error: "Use JPG, PNG, WEBP, GIF, MP4 or WEBM." }, 400);
      }

      const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
      const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
      const isWebp =
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
      const isGif = bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
      const isMp4 = bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
      const isWebm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;

      const valid =
        (file.type === "image/jpeg" && isJpeg) ||
        (file.type === "image/png" && isPng) ||
        (file.type === "image/webp" && isWebp) ||
        (file.type === "image/gif" && isGif) ||
        (file.type === "video/mp4" && isMp4) ||
        (file.type === "video/webm" && isWebm);
      if (!valid) return response({ error: "Invalid media file." }, 400);

      const id = crypto.randomUUID();
      const mediaType = file.type.startsWith("video/") ? "video" : "image";
      await env.FAN_PICS.put(`pending/${id}`, file.stream(), {
        httpMetadata: { contentType: file.type },
        customMetadata: {
          filename: String(file.name || "fan-media").slice(0, 100),
          mediaType
        }
      });
      return response({ success: true, message: "Media submitted for approval!" });
    }

    if (url.pathname === "/gallery" && request.method === "GET") {
      const listed = await env.FAN_PICS.list({ prefix: "approved/" });
      return response({
        pictures: listed.objects.map(obj => {
          const id = obj.key.slice("approved/".length);
          return {
            id,
            type: obj.customMetadata?.mediaType || "image",
            url: `${url.origin}/image?id=${encodeURIComponent(id)}`
          };
        })
      });
    }

    if (url.pathname === "/image" && request.method === "GET") {
      const id = url.searchParams.get("id");
      if (!validId(id)) return new Response("Not found", { status: 404 });
      const object = await env.FAN_PICS.get(`approved/${id}`);
      if (!object) return new Response("Not found", { status: 404 });
      const headers = new Headers();
      object.writeHttpMetadata(headers);
      headers.set("Cache-Control", "public, max-age=300");
      headers.set("X-Content-Type-Options", "nosniff");
      return new Response(object.body, { headers });
    }

    if (url.pathname === "/tournament/live" && request.method === "GET") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return response({ error: "WebSocket upgrade required." }, 426);
      }

      try {
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        return stub.fetch(new Request("https://tournament-live.internal/tournament/live", request));
      } catch (error) {
        return response({ error: error.message || "Live connection failed." }, 500);
      }
    }

    if (url.pathname === "/tournament" && request.method === "GET") {
      const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
      const stub = env.TOURNAMENT_LIVE.get(id);
      const result = await stub.fetch("https://tournament-live.internal/get");
      const data = await result.json();
      return response({ bracket: data.bracket || defaultBracket(), visible: data.visible !== false, currency: data.currency || { balances: {}, history: [] }, mode: data.mode || "bracket", leaderboard: data.leaderboard || [] });
    }

    if (url.pathname.startsWith("/admin/")) {
      if (!authorized(request, env)) return response({ error: "Unauthorized." }, 401);

      if (url.pathname === "/admin/tournament" && request.method === "GET") {
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        const result = await stub.fetch("https://tournament-live.internal/get");
        const data = await result.json();
        return response({ bracket: data.bracket || defaultBracket(), visible: data.visible !== false, currency: data.currency || { balances: {}, history: [] }, mode: data.mode || "bracket", leaderboard: data.leaderboard || [] });
      }

      if (url.pathname === "/admin/tournament/mode" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return response({ error: "Invalid JSON." }, 400); }
        if (!["bracket", "leaderboard"].includes(data.mode)) return response({ error: "Choose bracket or leaderboard mode." }, 400);
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        const result = await stub.fetch("https://tournament-live.internal/mode", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: data.mode })
        });
        if (!result.ok) return response({ error: "Could not change tournament mode." }, 502);
        return response(await result.json());
      }

      if (url.pathname === "/admin/tournament/leaderboard" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return response({ error: "Invalid JSON." }, 400); }
        const leaderboard = data.leaderboard;
        if (!Array.isArray(leaderboard) || leaderboard.length > 100 ||
          !leaderboard.every(entry => entry && typeof entry.name === "string" && entry.name.trim().length > 0 &&
            entry.name.trim().length <= 60 && Number.isSafeInteger(entry.points) && entry.points >= 0 && entry.points <= 1000000000)) {
          return response({ error: "Leaderboard entries need a name and a whole-number score from 0 to 1,000,000,000." }, 400);
        }
        const seen = new Set();
        for (const entry of leaderboard) {
          const key = entry.name.trim().toLowerCase();
          if (seen.has(key)) return response({ error: "Participant names must be unique." }, 400);
          seen.add(key);
        }
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        const result = await stub.fetch("https://tournament-live.internal/leaderboard", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leaderboard: leaderboard.map(entry => ({ name: entry.name.trim(), points: entry.points })) })
        });
        if (!result.ok) return response({ error: "Could not save leaderboard." }, 502);
        return response(await result.json());
      }

      if (url.pathname === "/admin/tournament/currency" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return response({ error: "Invalid JSON." }, 400); }
        const team = typeof data.team === "string" ? data.team.trim() : "";
        const reason = typeof data.reason === "string" ? data.reason.trim() : "";
        if (!team || team.length > 60) return response({ error: "A valid team name is required." }, 400);
        if (!Number.isSafeInteger(data.amount) || data.amount < 1 || data.amount > 1000000000) return response({ error: "Amount must be a whole number between 1 and 1,000,000,000." }, 400);
        if (!["credit", "debit"].includes(data.action)) return response({ error: "Choose add or subtract." }, 400);
        if (!["Tournament reward", "Penalty", "Loan issued", "Loan repayment", "Bid", "Other"].includes(reason)) return response({ error: "Invalid transaction reason." }, 400);
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        const result = await stub.fetch("https://tournament-live.internal/currency", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ team, amount: data.amount, action: data.action, reason })
        });
        if (!result.ok) return response({ error: "Could not update team currency." }, 502);
        return response(await result.json());
      }

      if (url.pathname === "/admin/tournament/visibility" && request.method === "POST") {
        let data;
        try { data = await request.json(); } catch { return response({ error: "Invalid JSON." }, 400); }
        if (typeof data.visible !== "boolean") return response({ error: "A visible boolean is required." }, 400);
        const id = env.TOURNAMENT_LIVE.idFromName("global-tournament");
        const stub = env.TOURNAMENT_LIVE.get(id);
        const result = await stub.fetch("https://tournament-live.internal/visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ visible: data.visible })
        });
        if (!result.ok) return response({ error: "Could not update tournament visibility." }, 502);
        return response({ success: true, visible: data.visible });
      }

      if (url.pathname === "/admin/tournament" && request.method === "POST") {
        let data;
        try {
          data = await request.json();
        } catch {
          return response({ error: "Invalid JSON." }, 400);
        }
        if (!validBracket(data.bracket)) {
          return response({ error: "Invalid tournament bracket." }, 400);
        }

        try {
          await broadcastTournamentBracket(env, data.bracket);
          return response({
            success: true,
            liveBroadcast: true,
            message: "Bracket saved and live updates sent."
          });
        } catch (error) {
          console.error("Tournament broadcast error:", error);
          return response({
            success: true,
            liveBroadcast: false,
            message: "Bracket saved, but live broadcasting failed."
          });
        }
      }

      if (url.pathname === "/admin/pending" && request.method === "GET") {
        const listed = await env.FAN_PICS.list({ prefix: "pending/" });
        return response({
          pictures: listed.objects.map(obj => ({
            id: obj.key.slice("pending/".length),
            filename: obj.customMetadata?.filename || "Fan media",
            type: obj.customMetadata?.mediaType || "image"
          }))
        });
      }

      if (url.pathname === "/admin/preview" && request.method === "GET") {
        const id = url.searchParams.get("id");
        if (!validId(id)) return response({ error: "Invalid media ID." }, 400);
        const object = await env.FAN_PICS.get(`pending/${id}`);
        if (!object) return response({ error: "Media not found." }, 404);
        const headers = new Headers();
        object.writeHttpMetadata(headers);
        headers.set("Access-Control-Allow-Origin", corsOrigin);
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(object.body, { headers });
      }

      if (url.pathname === "/admin/approve" && request.method === "POST") {
        let data;
        try {
          data = await request.json();
        } catch {
          return response({ error: "Invalid JSON." }, 400);
        }
        const id = data.id;
        if (!validId(id)) return response({ error: "Invalid media ID." }, 400);
        const key = `pending/${id}`;
        const object = await env.FAN_PICS.get(key);
        if (!object) return response({ error: "Media not found." }, 404);
        await env.FAN_PICS.put(`approved/${id}`, object.body, {
          httpMetadata: object.httpMetadata,
          customMetadata: object.customMetadata
        });
        await env.FAN_PICS.delete(key);
        return response({ success: true });
      }

      if (url.pathname === "/admin/reject" && request.method === "POST") {
        let data;
        try {
          data = await request.json();
        } catch {
          return response({ error: "Invalid JSON." }, 400);
        }
        const id = data.id;
        if (!validId(id)) return response({ error: "Invalid media ID." }, 400);
        await env.FAN_PICS.delete(`pending/${id}`);
        return response({ success: true });
      }

      if (url.pathname === "/admin/delete" && request.method === "POST") {
        let data;
        try {
          data = await request.json();
        } catch {
          return response({ error: "Invalid JSON." }, 400);
        }
        const id = data.id;
        if (!validId(id)) return response({ error: "Invalid media ID." }, 400);
        const key = `approved/${id}`;
        const object = await env.FAN_PICS.get(key);
        if (!object) return response({ error: "Media not found." }, 404);
        await env.FAN_PICS.delete(key);
        return response({ success: true, message: "Media deleted." });
      }

      return response({ error: "Not found." }, 404);
    }

    if (url.pathname === "/" && request.method === "GET") {
      try {
        const appToken = await getAppToken(env);
        const streamResponse = await fetch(
          "https://api.twitch.tv/helix/streams?user_login=dead_by_end",
          {
            headers: {
              "Client-ID": env.TWITCH_CLIENT_ID,
              Authorization: `Bearer ${appToken}`
            }
          }
        );
        if (!streamResponse.ok) {
          const detail = await streamResponse.text();
          throw new Error(`Twitch Streams API HTTP ${streamResponse.status}: ${detail.slice(0, 300)}`);
        }
        const streamData = await streamResponse.json();
        const stream = streamData.data?.[0];
        return response({ live: !!stream, title: stream?.title ?? null });
      } catch (error) {
        console.error("Twitch status check failed:", error);
        return response({ error: error.message || "Twitch status check failed." }, 502);
      }
    }

    return response({ error: "Not found." }, 404);
  }
};

export class TournamentLive {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/get" && request.method === "GET") {
      const bracket = await this.state.storage.get("bracket");
      const visible = await this.state.storage.get("visible");
      const currency = await this.state.storage.get("currency") || { balances: {}, history: [] };
      const mode = await this.state.storage.get("mode") || "bracket";
      const leaderboard = await this.state.storage.get("leaderboard") || [];
      return Response.json({ bracket: bracket || defaultBracket(), visible: visible !== false, currency, mode, leaderboard });
    }

    if (url.pathname === "/mode" && request.method === "POST") {
      const data = await request.json();
      if (!["bracket", "leaderboard"].includes(data.mode)) return new Response("Invalid tournament mode", { status: 400 });
      await this.state.storage.put("mode", data.mode);
      for (const socket of this.state.getWebSockets()) {
        try { socket.send(JSON.stringify({ type: "tournament:mode", mode: data.mode })); } catch (error) { console.error("WebSocket send failed:", error); }
      }
      return Response.json({ success: true, mode: data.mode });
    }

    if (url.pathname === "/leaderboard" && request.method === "POST") {
      const data = await request.json();
      if (!Array.isArray(data.leaderboard) || data.leaderboard.length > 100 ||
        !data.leaderboard.every(entry => entry && typeof entry.name === "string" && entry.name.trim().length > 0 &&
          entry.name.trim().length <= 60 && Number.isSafeInteger(entry.points) && entry.points >= 0 && entry.points <= 1000000000)) {
        return new Response("Invalid leaderboard", { status: 400 });
      }
      const leaderboard = data.leaderboard.map(entry => ({ name: entry.name.trim(), points: entry.points }))
        .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name));
      await this.state.storage.put("leaderboard", leaderboard);
      for (const socket of this.state.getWebSockets()) {
        try { socket.send(JSON.stringify({ type: "leaderboard:update", leaderboard })); } catch (error) { console.error("WebSocket send failed:", error); }
      }
      return Response.json({ success: true, leaderboard });
    }

    if (url.pathname === "/currency" && request.method === "POST") {
      const data = await request.json();
      const team = typeof data.team === "string" ? data.team.trim() : "";
      const reason = typeof data.reason === "string" ? data.reason.trim() : "";
      if (!team || team.length > 60 || !Number.isSafeInteger(data.amount) || data.amount < 1 || data.amount > 1000000000 || !["credit", "debit"].includes(data.action) || !["Tournament reward", "Penalty", "Loan issued", "Loan repayment", "Bid", "Other"].includes(reason)) return new Response("Invalid currency adjustment", { status: 400 });
      const delta = data.action === "credit" ? data.amount : -data.amount;
      const currency = await this.state.storage.transaction(async txn => {
        const current = await txn.get("currency") || { balances: {}, history: [] };
        const balances = { ...(current.balances || {}) };
        const nextBalance = (Number(balances[team]) || 0) + delta;
        if (!Number.isSafeInteger(nextBalance) || Math.abs(nextBalance) > 1000000000000) throw new Error("Team balance limit reached.");
        balances[team] = nextBalance;
        const history = [{ team, delta, reason, at: Date.now() }, ...(Array.isArray(current.history) ? current.history : [])].slice(0, 100);
        const next = { balances, history };
        await txn.put("currency", next);
        return next;
      });
      const message = JSON.stringify({ type: "currency:update", currency });
      for (const socket of this.state.getWebSockets()) {
        try { socket.send(message); } catch (error) { console.error("WebSocket send failed:", error); }
      }
      return Response.json({ success: true, currency });
    }

    if (url.pathname === "/visibility" && request.method === "POST") {
      const data = await request.json();
      if (typeof data.visible !== "boolean") return new Response("Invalid visibility", { status: 400 });
      await this.state.storage.put("visible", data.visible);
      const message = JSON.stringify({ type: "tournament:visibility", visible: data.visible });
      for (const socket of this.state.getWebSockets()) {
        try { socket.send(message); } catch (error) { console.error("WebSocket send failed:", error); }
      }
      return Response.json({ visible: data.visible });
    }

    if (url.pathname === "/sync" && request.method === "POST") {
      const data = await request.json();
      if (!validBracket(data.bracket)) {
        return new Response("Invalid bracket", { status: 400 });
      }
      await this.state.storage.put("bracket", data.bracket);
      return new Response("Synced");
    }

    if (url.pathname === "/broadcast" && request.method === "POST") {
      const data = await request.json();
      if (!validBracket(data.bracket)) {
        return new Response("Invalid bracket", { status: 400 });
      }
      await this.state.storage.put("bracket", data.bracket);
      const message = JSON.stringify({
        type: "bracket:update",
        bracket: data.bracket
      });

      for (const socket of this.state.getWebSockets()) {
        try {
          socket.send(message);
        } catch (error) {
          console.error("WebSocket send failed:", error);
        }
      }
      return new Response("Broadcast sent");
    }

    if (
      url.pathname === "/tournament/live" &&
      request.headers.get("Upgrade")?.toLowerCase() === "websocket"
    ) {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.state.acceptWebSocket(server);

      const bracket = await this.state.storage.get("bracket");
      const visible = await this.state.storage.get("visible");
      const currency = await this.state.storage.get("currency") || { balances: {}, history: [] };
      const mode = await this.state.storage.get("mode") || "bracket";
      const leaderboard = await this.state.storage.get("leaderboard") || [];
      if (bracket) server.send(JSON.stringify({ type: "bracket:update", bracket }));
      server.send(JSON.stringify({ type: "tournament:visibility", visible: visible !== false }));
      server.send(JSON.stringify({ type: "currency:update", currency }));
      server.send(JSON.stringify({ type: "tournament:mode", mode }));
      server.send(JSON.stringify({ type: "leaderboard:update", leaderboard }));

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Not found", { status: 404 });
  }

  async webSocketMessage(socket, message) {}

  async webSocketClose(socket, code, reason, wasClean) {
    socket.close(code, reason);
  }

  async webSocketError(socket, error) {
    console.error("Tournament WebSocket error:", error);
  }
}
