(() => {
  const API = "https://moodm-accounts.societext.workers.dev";
  const native = m => window.webkit.messageHandlers.native.postMessage(m);
  const call = async (path, { method = "GET", body, token, url } = {}) => {
    const headers = { Origin: API };
    if (body) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = "Bearer " + token;
    const r = await native({ op: "http", url: url || API + path, method, headers: url ? {} : headers, body: body && JSON.stringify(body) });
    let data = null; try { data = JSON.parse(r.text); } catch {}
    return { ok: r.status >= 200 && r.status < 300, status: r.status, data, token: r.token };
  };
  const enc = v => encodeURIComponent((v || "").trim());
  async function account(n) {
    let token = await native({ op: "getToken" });
    const a = n.action;
    const reply = (r, extra) => ({ ok: r.ok, status: r.status, code: r.data?.code, message: r.data?.message, ...extra });
    try {
      if (a === "session") {
        if (!token) return { ok: true, status: 200, user: null };
        const r = await call("/api/auth/get-session", { token });
        if (r.status === 401) await native({ op: "setToken", value: "" });
        return r.ok || r.status === 401 ? { ok: true, status: 200, user: r.data?.user || null } : reply(r);
      }
      if (a === "login" || a === "register") {
        const body = { email: n.email.trim().toLowerCase(), password: n.password };
        if (a === "register") body.name = n.name.trim();
        const r = await call(a === "login" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email", { method: "POST", body });
        if (r.status === 202) return reply(r, { ok: false, code: "MESH_APPROVAL_REQUIRED", challenge: r.data, message: "Confirma este acceso en tu dispositivo MESH con el código " + (r.data?.matchCode || "") });
        token = r.token || r.data?.token;
        if (!r.ok || !token) return reply(r, { ok: false, code: r.status === 401 ? "INVALID_CREDENTIALS" : r.data?.code });
        await native({ op: "setToken", value: token });
        return { ok: true, status: 200, user: r.data.user || (await call("/api/auth/get-session", { token })).data?.user };
      }
      if (a === "logout") {
        await native({ op: "setToken", value: "" });
        if (token) await call("/api/auth/sign-out", { method: "POST", body: {}, token });
        return { ok: true, status: 200, user: null };
      }
      if (a === "providers") { const r = await call("/v1/auth/providers"); return reply(r, { providers: [], emailResetAvailable: !!r.data?.emailResetAvailable }); }
      if (a === "profile-get" || a === "sync") { const r = await call("/v1/social/me", { token }); return reply(r, { profile: r.data, synced: r.ok }); }
      if (a === "profile-save") { const r = await call("/v1/social/me", { method: "PUT", body: n.profile, token }); return reply(r, { profile: r.data }); }
      if (a === "people-search") { const r = await call("/v1/social/people?q=" + enc(n.query || "ul"), { token }); return reply(r, { people: Array.isArray(r.data) ? r.data : [] }); }
      if (a === "person-get") { const r = await call("/v1/social/users/" + enc(n.username), { token }); return reply(r, { profile: r.data }); }
      if (a === "person-follow") { const r = await call("/v1/social/users/" + enc(n.username) + "/follow", { method: n.follow === false ? "DELETE" : "POST", token }); return reply(r, { following: r.data?.following }); }
      return { ok: false, status: 501, code: "UNSUPPORTED", message: "Todavía no disponible en iPhone." };
    } catch { return { ok: false, status: 0, code: "SERVER_UNAVAILABLE" }; }
  }
  async function lyrics(title, artist, ms) {
    const empty = reason => ({ syncedLyrics: null, plainLyrics: null, instrumental: false, reason });
    try {
      let u = "https://lrclib.net/api/get?track_name=" + enc(title) + "&artist_name=" + enc(artist);
      if (ms > 0) u += "&duration=" + Math.round(ms / 1000);
      const r = await call("", { url: u });
      return r.ok && r.data ? { syncedLyrics: r.data.syncedLyrics || null, plainLyrics: r.data.plainLyrics || null, instrumental: !!r.data.instrumental, reason: "ok" } : empty("not_found");
    } catch { return empty("network"); }
  }
  const impl = { isElectron: true, platform: "ios", isHyprland: false, moodmAccount: account, moodmLyrics: lyrics,
    getAppVersion: async () => "15.13.11", vaultListTracks: async () => [] };
  window.moodmElectron = new Proxy(impl, { get: (t, k) => k in t ? t[k] :
    typeof k === "string" && k.startsWith("on") ? () => () => {} : /^moodm[A-Z]\w*$/.test(k) && /(Nemotron|Spotify|ServiceLogin|LyricsAsr|Audits|Sonora)$/.test(k) ? undefined : async () => null });

  document.addEventListener("DOMContentLoaded", () => {
    const _vp = document.querySelector('meta[name="viewport"]'); if (_vp) _vp.content = "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
    const s = document.createElement("style");
    s.textContent = `
      html{-webkit-text-size-adjust:100%;-webkit-touch-callout:none}
      button,a,[role=button]{touch-action:manipulation}
      .moodm-window-controls{display:none!important}
      .moodm-titlebar{padding-top:env(safe-area-inset-top)!important;height:auto!important;min-height:calc(44px + env(safe-area-inset-top))}
      input,textarea,select{font-size:16px!important}
      @media (max-width:720px){
        .moodm-sidebar-rail{position:fixed!important;inset:auto 0 0 0!important;width:100%!important;height:auto!important;flex-direction:row!important;z-index:60;padding:4px 4px env(safe-area-inset-bottom)!important;background:#0b0c0e}
        .moodm-rail-nav{flex-direction:row!important;overflow-x:auto;width:100%}
        .moodm-rail-btn{flex:0 0 auto;min-width:56px;min-height:48px}
        .moodm-rail-brand,.moodm-rail-toggle-btn,.moodm-rail-tooltip{display:none!important}
        .moodm-rail-bottom{flex-direction:row!important;margin:0!important}
        .moodm-player-dock{bottom:calc(58px + env(safe-area-inset-bottom))!important;left:6px!important;right:6px!important;width:auto!important}
      }`;
    document.head.appendChild(s);
  });
})();