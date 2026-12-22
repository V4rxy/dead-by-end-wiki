const SITE = "https://deadbyend.com";
const WORKER = "https://dead-by-end-live-checker.kayxz0000.workers.dev";
const CLIENT_ID = "1584857907609083946";
const COOKIE = "deadbybot_session";
const SETTINGS_KEY = "deadbybot/settings.json";
const STREAM_KEY = "deadbybot/last-stream.json";

function api(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": SITE,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

function cookieValue(request) {
  const raw = request.headers.get("Cookie") || "";
  const match = raw.match(new RegExp("(?:^|;\\s*)" + COOKIE + "=([^;]+)"));
  return match ? match[1] : null;
}

async function getSession(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const id = auth.startsWith("Bearer ") ? auth.slice(7).trim() : cookieValue(request);
  if (!id || !/^[a-f0-9-]{36}$/i.test(id)) return null;
  const object = await env.FAN_PICS.get("deadbybot/sessions/" + id);
  if (!object) return null;
  const session = await object.json();
  if (!session.expiresAt || Date.now() > session.expiresAt) {
    await env.FAN_PICS.delete("deadbybot/sessions/" + id);
    return null;
  }
  return session;
}

async function discordRequest(path, token, method = "GET", body) {
  const response = await fetch("https://discord.com/api/v10" + path, {
    method,
    headers: {
      Authorization: token.startsWith("Bot ") ? token : "Bearer " + token,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data = response.status === 204 ? null : await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.message || "Discord API error (" + response.status + ").");
  return data;
}

async function adminGuilds(session) {
  const guilds = await discordRequest("/users/@me/guilds", session.accessToken);
  return (guilds || []).filter(guild =>
    guild.owner || ((BigInt(guild.permissions || "0") & (0x20n | 0x8n)) !== 0n)
  );
}

async function adminChannels(session, env) {
  const manageable = await adminGuilds(session);
  const channels = [];
  for (const guild of manageable) {
    try {
      const list = await discordRequest("/guilds/" + guild.id + "/channels", "Bot " + env.DISCORD_BOT_TOKEN);
      for (const channel of list || []) {
        if (channel.type === 0 || channel.type === 5) {
          channels.push({ id: channel.id, name: channel.name, guild: guild.name, guildId: guild.id });
        }
      }
    } catch (error) {
      // Bot is not in this server, or it cannot view its channels.
    }
  }
  return channels;
}

async function readSettings(env) {
  const object = await env.FAN_PICS.get(SETTINGS_KEY);
  return object ? await object.json() : {
    enabled: true, channelId: "", channelIds: [], everyone: true, showGame: true, showViewers: true, offlineAlerts: false
  };
}

async function sendDiscordMessage(env, channelId, content, embed) {
  return discordRequest("/channels/" + channelId + "/messages", "Bot " + env.DISCORD_BOT_TOKEN, "POST", {
    content,
    embeds: [embed],
    allowed_mentions: { parse: content.includes("@everyone") ? ["everyone"] : [] }
  });
}

export async function handleDiscordBotRequest(request, env) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/discord/bot") && url.pathname !== "/discord/oauth/callback") return null;

  if (request.method === "OPTIONS") return api({});
  if (url.pathname === "/discord/bot/login" && request.method === "GET") {
    if (!env.DISCORD_CLIENT_SECRET || !env.DISCORD_BOT_TOKEN) {
      return api({ error: "Discord setup is incomplete. Add DISCORD_CLIENT_SECRET and DISCORD_BOT_TOKEN as Worker secrets." }, 503);
    }
    const state = crypto.randomUUID();
    await env.FAN_PICS.put("deadbybot/oauth-state/" + state, JSON.stringify({ createdAt: Date.now() }));
    const redirectUri = WORKER + "/discord/oauth/callback";
    const params = new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID || CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "identify guilds bot applications.commands",
      permissions: "8",
      state,
    });
    return Response.redirect("https://discord.com/oauth2/authorize?" + params.toString(), 302);
  }

  if (url.pathname === "/discord/oauth/callback" && request.method === "GET") {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state || !/^[a-f0-9-]{36}$/i.test(state)) {
      return Response.redirect(SITE + "/discord/bot/?login=failed", 302);
    }
    const stateObject = await env.FAN_PICS.get("deadbybot/oauth-state/" + state);
    if (!stateObject) return Response.redirect(SITE + "/discord/bot/?login=expired", 302);
    await env.FAN_PICS.delete("deadbybot/oauth-state/" + state);
    const stateData = await stateObject.json();
    if (Date.now() - stateData.createdAt > 10 * 60 * 1000) {
      return Response.redirect(SITE + "/discord/bot/?login=expired", 302);
    }

    const tokenResponse = await fetch("https://discord.com/api/v10/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID || CLIENT_ID,
        client_secret: env.DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: WORKER + "/discord/oauth/callback"
      })
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      return Response.redirect(SITE + "/discord/bot/?login=failed", 302);
    }

    let user;
    try {
      user = await discordRequest("/users/@me", tokenData.access_token);
      const session = {
        userId: user.id,
        username: user.global_name || user.username,
        accessToken: tokenData.access_token,
        expiresAt: Date.now() + Math.min(tokenData.expires_in || 3600, 3600) * 1000
      };
      const sessionId = crypto.randomUUID();
      const channels = await adminChannels(session, env);
      if (!channels.length) return Response.redirect(SITE + "/discord/bot/?login=no-admin-server", 302);
      await env.FAN_PICS.put("deadbybot/sessions/" + sessionId, JSON.stringify(session));
      return Response.redirect(SITE + "/discord/bot/#session=" + encodeURIComponent(sessionId), 302);
    } catch (error) {
      return Response.redirect(SITE + "/discord/bot/?login=failed", 302);
    }
  }

  if (url.pathname === "/discord/bot/logout" && request.method === "POST") {
    const auth = request.headers.get("Authorization") || "";
    const id = auth.startsWith("Bearer ") ? auth.slice(7).trim() : cookieValue(request);
    if (id && /^[a-f0-9-]{36}$/i.test(id)) await env.FAN_PICS.delete("deadbybot/sessions/" + id);
    return new Response(JSON.stringify({ success: true }), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": SITE,
        "Access-Control-Allow-Credentials": "true",
        "Set-Cookie": COOKIE + "=; Path=/discord/bot; Max-Age=0; HttpOnly; Secure; SameSite=None"
      }
    });
  }

  const session = await getSession(request, env);
  if (!session) return api({ authenticated: false, error: "Sign in with Discord to manage DEADBYBOT." }, 401);

  if (url.pathname === "/discord/bot/state" && request.method === "GET") {
    try {
      const [channels, settings] = await Promise.all([adminChannels(session, env), readSettings(env)]);
      return api({
        authenticated: true,
        user: session.username,
        channels,
        settings,
        botReady: !!env.DISCORD_BOT_TOKEN
      });
    } catch (error) {
      return api({ error: error.message || "Could not load Discord servers." }, 502);
    }
  }

  if (url.pathname === "/discord/bot/settings" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return api({ error: "Invalid settings." }, 400); }
    const channels = await adminChannels(session, env);
    const channelIds = Array.isArray(data.channelIds) ? [...new Set(data.channelIds.map(String))].slice(0, 20) : [String(data.channelId || "")].filter(Boolean);
    if (!channelIds.length || channelIds.some(id => !channels.some(channel => channel.id === id))) {
      return api({ error: "Add at least one channel where you have Manage Server permissions and DEADBYBOT is installed." }, 403);
    }
    const settings = {
      enabled: data.enabled === true,
      channelId: channelIds[0],
      channelIds,
      everyone: data.everyone === true,
      showGame: data.showGame === true,
      showViewers: data.showViewers === true,
      offlineAlerts: data.offlineAlerts === true
    };
    await env.FAN_PICS.put(SETTINGS_KEY, JSON.stringify(settings));
    return api({ success: true, settings });
  }

  if (url.pathname === "/discord/bot/server-data" && request.method === "GET") {
    const guildId = url.searchParams.get("guildId") || "";
    const guilds = await adminGuilds(session);
    if (!guilds.some(guild => guild.id === guildId)) return api({ error: "You do not have Manage Server access to this server." }, 403);
    try {
      const roles = await discordRequest("/guilds/" + guildId + "/roles", "Bot " + env.DISCORD_BOT_TOKEN);
      const channels = await discordRequest("/guilds/" + guildId + "/channels", "Bot " + env.DISCORD_BOT_TOKEN);
      return api({
        roles: (roles || []).filter(role => !role.managed && role.name !== "@everyone").map(role => ({ id: role.id, name: role.name, color: role.color, position: role.position })),
        categories: (channels || []).filter(channel => channel.type === 4).map(channel => ({ id: channel.id, name: channel.name }))
      });
    } catch (error) {
      return api({ error: error.message || "Could not load server roles and channels." }, 502);
    }
  }

  if (url.pathname === "/discord/bot/role" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return api({ error: "Invalid role details." }, 400); }
    const guildId = String(data.guildId || "");
    const name = String(data.name || "").trim();
    if (!/^[0-9]{17,20}$/.test(guildId) || name.length < 2 || name.length > 100) return api({ error: "Enter a valid server and a role name between 2 and 100 characters." }, 400);
    const guilds = await adminGuilds(session);
    if (!guilds.some(guild => guild.id === guildId)) return api({ error: "You do not have Manage Server access to this server." }, 403);
    const hex = String(data.color || "").replace(/^#/, "");
    const color = /^[0-9a-f]{6}$/i.test(hex) ? parseInt(hex, 16) : 0;
    try {
      const role = await discordRequest("/guilds/" + guildId + "/roles", "Bot " + env.DISCORD_BOT_TOKEN, "POST", {
        name, color, hoist: data.hoist === true, mentionable: data.mentionable === true, permissions: "0"
      });
      return api({ success: true, role: { id: role.id, name: role.name }, message: "Created role @" + role.name + "." });
    } catch (error) {
      return api({ error: error.message || "Could not create the role." }, 502);
    }
  }

  if (url.pathname === "/discord/bot/role/assign" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return api({ error: "Invalid role assignment." }, 400); }
    const guildId = String(data.guildId || ""), userId = String(data.userId || ""), roleId = String(data.roleId || "");
    if (!/^[0-9]{17,20}$/.test(guildId) || !/^[0-9]{17,20}$/.test(userId) || !/^[0-9]{17,20}$/.test(roleId)) return api({ error: "Enter valid server, member and role IDs." }, 400);
    const guilds = await adminGuilds(session);
    if (!guilds.some(guild => guild.id === guildId)) return api({ error: "You do not have Manage Server access to this server." }, 403);
    try {
      const roles = await discordRequest("/guilds/" + guildId + "/roles", "Bot " + env.DISCORD_BOT_TOKEN);
      if (!(roles || []).some(role => role.id === roleId && !role.managed && role.name !== "@everyone")) return api({ error: "That role does not belong to this server or cannot be assigned." }, 400);
      const method = data.add === false ? "DELETE" : "PUT";
      await discordRequest("/guilds/" + guildId + "/members/" + userId + "/roles/" + roleId, "Bot " + env.DISCORD_BOT_TOKEN, method);
      return api({ success: true, message: (data.add === false ? "Removed" : "Assigned") + " the role successfully." });
    } catch (error) {
      return api({ error: error.message || "Could not update the member's role." }, 502);
    }
  }

  if (url.pathname === "/discord/bot/channel" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return api({ error: "Invalid channel details." }, 400); }
    const guildId = String(data.guildId || ""), name = String(data.name || "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
    const types = { text: 0, voice: 2, category: 4 };
    const type = types[String(data.type || "text")];
    if (!/^[0-9]{17,20}$/.test(guildId) || !name || name.length > 100 || type === undefined) return api({ error: "Enter a valid channel name and type." }, 400);
    const guilds = await adminGuilds(session);
    if (!guilds.some(guild => guild.id === guildId)) return api({ error: "You do not have Manage Server access to this server." }, 403);
    const topic = String(data.topic || "").trim().slice(0, 1024);
    const parentId = String(data.parentId || "");
    try {
      if (parentId) {
        const existing = await discordRequest("/guilds/" + guildId + "/channels", "Bot " + env.DISCORD_BOT_TOKEN);
        if (!(existing || []).some(channel => channel.id === parentId && channel.type === 4)) return api({ error: "Choose a category from this server." }, 400);
      }
      const payload = { name, type };
      if (type === 0 && topic) payload.topic = topic;
      if (parentId && type !== 4) payload.parent_id = parentId;
      const channel = await discordRequest("/guilds/" + guildId + "/channels", "Bot " + env.DISCORD_BOT_TOKEN, "POST", payload);
      return api({ success: true, message: "Created #" + channel.name + ".", channel: { id: channel.id, name: channel.name } });
    } catch (error) {
      return api({ error: error.message || "Could not create the channel." }, 502);
    }
  }

  if (url.pathname === "/discord/bot/message" && request.method === "POST") {
    let data;
    try { data = await request.json(); } catch { return api({ error: "Invalid message." }, 400); }
    const content = String(data.content || "").trim();
    if (!content || content.length > 2000) return api({ error: "Messages must be between 1 and 2000 characters." }, 400);
    const available = await adminChannels(session, env);
    const requested = Array.isArray(data.channelIds) ? [...new Set(data.channelIds.map(String))].slice(0, 20) : [];
    if (!requested.length || requested.some(id => !available.some(channel => channel.id === id))) return api({ error: "Choose valid channels from your connected server list." }, 403);
    const results = await Promise.allSettled(requested.map(id => discordRequest("/channels/" + id + "/messages", "Bot " + env.DISCORD_BOT_TOKEN, "POST", { content, allowed_mentions: { parse: [] } })));
    const sent = results.filter(r => r.status === "fulfilled").length;
    if (!sent) return api({ error: results[0]?.reason?.message || "Could not send the message." }, 502);
    return api({ success: true, message: "Message sent to " + sent + " of " + requested.length + " channel(s)." });
  }

  if (url.pathname === "/discord/bot/test" && request.method === "POST") {
    const settings = await readSettings(env);
    const destinations = Array.isArray(settings.channelIds) && settings.channelIds.length
      ? settings.channelIds
      : [settings.channelId].filter(Boolean);
    if (!destinations.length) return api({ error: "Select and save a Discord channel first." }, 400);
    const results = await Promise.allSettled(destinations.map(channelId =>
      sendDiscordMessage(
        env,
        channelId,
        (settings.everyone ? "@everyone " : "") + "🧪 **DEADBYBOT test alert** — this channel is connected.",
        {
          title: "DEADBYBOT · TEST",
          description: "This channel is ready for stream notifications. [Open the Twitch channel](https://www.twitch.tv/dead_by_end)",
          color: 16734269
        }
      )
    ));
    const sent = results.filter(result => result.status === "fulfilled").length;
    if (!sent) return api({ error: results[0]?.reason?.message || "Could not send the test notification." }, 502);
    return api({ success: true, message: "Test alert sent to " + sent + " of " + destinations.length + " channel(s)." });
  }

  return api({ error: "Not found." }, 404);
}

export async function runDiscordBotCron(env) {
  try {
    if (!env.DISCORD_BOT_TOKEN || !env.TWITCH_CLIENT_ID || !env.TWITCH_CLIENT_SECRET) return;
    const settings = await readSettings(env);
    if (!settings.enabled || !settings.channelId) return;

    const tokenResponse = await fetch("https://id.twitch.tv/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: env.TWITCH_CLIENT_ID,
        client_secret: env.TWITCH_CLIENT_SECRET,
        grant_type: "client_credentials"
      })
    });
    if (!tokenResponse.ok) throw new Error("Twitch app authentication failed.");
    const token = await tokenResponse.json();

    const streamResponse = await fetch("https://api.twitch.tv/helix/streams?user_login=dead_by_end", {
      headers: {
        "Client-ID": env.TWITCH_CLIENT_ID,
        Authorization: "Bearer " + token.access_token
      }
    });
    if (!streamResponse.ok) throw new Error("Could not check Twitch live status.");
    const streamData = await streamResponse.json();
    const stream = streamData.data?.[0];
    const savedObject = await env.FAN_PICS.get(STREAM_KEY);
    const saved = savedObject ? await savedObject.json() : { streamId: null };

    const destinations = Array.isArray(settings.channelIds) && settings.channelIds.length
      ? settings.channelIds
      : [settings.channelId].filter(Boolean);

    if (!stream) {
      if (saved.streamId) {
        if (settings.offlineAlerts) {
          await Promise.allSettled(destinations.map(channelId => sendDiscordMessage(
            env,
            channelId,
            "⚫ **DEADBYEND has ended the stream.** Thanks for watching!",
            {
              title: "STREAM ENDED",
              description: "The live stream has ended. Check back for the next one: [twitch.tv/dead_by_end](https://www.twitch.tv/dead_by_end)",
              color: 7829367,
              footer: { text: "DEADBYBOT · Stream status" }
            }
          )));
        }
        await env.FAN_PICS.put(STREAM_KEY, JSON.stringify({ streamId: null }));
      }
      return;
    }
    if (saved.streamId === stream.id) return;

    const lines = ["**" + (stream.title || "Come hang out!") + "**"];
    if (settings.showGame) lines.push("🎮 **Playing:** " + (stream.game_name || "Just Chatting"));
    if (settings.showViewers) lines.push("👀 **Viewers:** " + (stream.viewer_count ?? 0));
    lines.push("[▶ WATCH THE STREAM](https://www.twitch.tv/dead_by_end)");
    await Promise.all(destinations.filter(Boolean).map(channelId => sendDiscordMessage(
      env,
      channelId,
      (settings.everyone ? "@everyone " : "") + "🔴 **DEADBYEND JUST WENT LIVE!**",
      {
        title: "🔴 DEADBYEND IS LIVE!",
        description: lines.join("\n\n"),
        url: "https://www.twitch.tv/dead_by_end",
        color: 16734269,
        footer: { text: "Automatic Twitch live notification · DEADBYBOT" }
      }
    )));
    await env.FAN_PICS.put(STREAM_KEY, JSON.stringify({ streamId: stream.id, title: stream.title || "Live stream" }));
  } catch (error) {
    console.error("DEADBYBOT scheduled check failed:", error);
  }
}
