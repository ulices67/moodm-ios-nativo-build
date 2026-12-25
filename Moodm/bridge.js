(() => {
  const API = "https://moodm-accounts.societext.workers.dev";
  const native = (m) => window.webkit.messageHandlers.native.postMessage(m);
  const oauthListeners = new Set();

  const emitOAuth = (payload) => {
    oauthListeners.forEach((cb) => {
      try { cb(payload); } catch {}
    });
  };

  const call = async (path, { method = "GET", body, token, url } = {}) => {
    const headers = url ? {} : { Origin: API };
    if (!url && body !== undefined) headers["Content-Type"] = "application/json";
    if (!url && token) headers.Authorization = "Bearer " + token;
    const r = await native({
      op: "http",
      url: url || API + path,
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = JSON.parse(r.text); } catch {}
    return { ok: r.status >= 200 && r.status < 300, status: r.status, data, token: r.token };
  };

  const enc = (v) => encodeURIComponent((v || "").trim());

  const normalizeChallenge = (d) => ({
    challengeId: String(d?.challengeId || ""),
    matchCode: String(d?.matchCode || ""),
    pollingToken: String(d?.pollingToken || ""),
    expiresAt: String(d?.expiresAt || new Date(Date.now() + 180_000).toISOString()),
  });

  async function saveTokenAndFetchUser(token, fallbackUser) {
    if (!token) return fallbackUser || null;
    await native({ op: "setToken", value: token });
    let resolved = fallbackUser || null;
    if (!resolved?.id) {
      const sess = await call("/api/auth/get-session", { token });
      resolved = sess.ok && sess.data?.user?.id ? sess.data.user : fallbackUser || null;
    }
    if (resolved?.id) {
      void loadNativeCache(String(resolved.id)).then(() => syncLibraryFromCloud(true));
    }
    return resolved;
  }

  // ============================================================================
  // SHARED CLOUDFLARE D1 DATABASE & LIVE SYNC (Windows <-> iPhone)
  // Exact same database: moodm-accounts-20260924 via moodm-accounts worker
  // ============================================================================
  const syncState = {
    userId: "",
    revision: "",
    sessions: [],
    favorites: [],
    playlists: [],
    nowPlaying: null,
    lastCheckAt: 0,
    lastSyncAt: 0,
    loadedFromCache: false,
    syncing: false,
    inFlight: null,
    playlistPushTimer: 0,
    applyingRemotePlaylists: false,
  };

  const cacheKeyFor = (userId) => "lib_v1_" + String(userId || "anon").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);

  const readLocalFavs = () => {
    try {
      const keys = Object.keys(localStorage).filter((k) => k.startsWith("moodm_user_favorites"));
      const merged = new Set();
      for (const k of keys) {
        const arr = JSON.parse(localStorage.getItem(k) || "[]");
        if (Array.isArray(arr)) arr.forEach((id) => id && merged.add(String(id)));
      }
      return Array.from(merged);
    } catch {
      return [];
    }
  };

  const writeLocalFavs = (list, userId) => {
    try {
      const json = JSON.stringify(list);
      localStorage.setItem("moodm_user_favorites", json);
      if (userId) localStorage.setItem("moodm_user_favorites_" + userId, json);
    } catch {}
  };

  const origSetItem = Storage.prototype.setItem;
  const rawSetLocal = (k, v) => {
    try { origSetItem.call(localStorage, k, v); } catch {}
  };

  function applyRemotePlaylists(playlists, userId) {
    if (!userId || !Array.isArray(playlists)) return;
    syncState.applyingRemotePlaylists = true;
    try {
      rawSetLocal(`moodm:collections:v1:${userId}`, JSON.stringify(playlists));
      window.dispatchEvent(new CustomEvent("moodm:collections-updated", { detail: { owner: userId } }));
    } catch {} finally {
      syncState.applyingRemotePlaylists = false;
    }
  }

  // Intercept playlist mutations on iPhone and push them straight to D1
  Storage.prototype.setItem = function (key, value) {
    origSetItem.call(this, key, value);
    if (
      this === localStorage &&
      !syncState.applyingRemotePlaylists &&
      typeof key === "string" &&
      key.startsWith("moodm:collections:v1:") &&
      syncState.userId
    ) {
      if (syncState.playlistPushTimer) clearTimeout(syncState.playlistPushTimer);
      syncState.playlistPushTimer = setTimeout(() => {
        void pushPlaylistsToCloud(key);
      }, 900);
    }
  };

  async function pushPlaylistsToCloud(storageKey) {
    try {
      const token = await native({ op: "getToken" });
      if (!token) return;
      const raw = localStorage.getItem(storageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) return;
      const prevIds = new Set((syncState.playlists || []).map((p) => p?.id).filter(Boolean));
      const nextIds = new Set(parsed.map((p) => p?.id).filter(Boolean));
      const deletedIds = Array.from(prevIds).filter((id) => !nextIds.has(id));
      const r = await call("/v1/library/playlists", {
        method: "PUT",
        token,
        body: { playlists: parsed, deletedIds },
      });
      if (r.ok) {
        syncState.playlists = parsed;
        if (r.data?.revision) syncState.revision = String(r.data.revision);
        void persistNativeCache();
      }
    } catch {}
  }

  async function loadNativeCache(userId) {
    if (!userId) return false;
    if (syncState.userId === userId && syncState.loadedFromCache) return true;
    try {
      const raw = await native({ op: "readCache", key: cacheKeyFor(userId) });
      if (raw && typeof raw === "string") {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.userId === userId) {
          syncState.userId = userId;
          syncState.revision = String(parsed.revision || "");
          syncState.sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
          syncState.favorites = Array.isArray(parsed.favorites) ? parsed.favorites : [];
          syncState.playlists = Array.isArray(parsed.playlists) ? parsed.playlists : [];
          syncState.lastSyncAt = Number(parsed.lastSyncAt || 0);
          syncState.loadedFromCache = true;
          if (syncState.favorites.length) writeLocalFavs(syncState.favorites, userId);
          if (syncState.playlists.length) applyRemotePlaylists(syncState.playlists, userId);
          window.dispatchEvent(new Event("library:changed"));
          return true;
        }
      }
    } catch {}
    syncState.userId = userId;
    syncState.loadedFromCache = true;
    return false;
  }

  async function persistNativeCache() {
    if (!syncState.userId) return;
    try {
      await native({
        op: "writeCache",
        key: cacheKeyFor(syncState.userId),
        value: JSON.stringify({
          userId: syncState.userId,
          revision: syncState.revision,
          sessions: syncState.sessions,
          favorites: syncState.favorites,
          playlists: syncState.playlists,
          lastSyncAt: syncState.lastSyncAt,
        }),
      });
    } catch {}
  }

  async function resetSyncForLogout() {
    syncState.userId = "";
    syncState.revision = "";
    syncState.sessions = [];
    syncState.favorites = [];
    syncState.playlists = [];
    syncState.nowPlaying = null;
    syncState.lastCheckAt = 0;
    syncState.loadedFromCache = false;
  }

  async function syncLibraryFromCloud(force = false) {
    if (syncState.inFlight) return syncState.inFlight;
    const now = Date.now();
    if (!force && now - syncState.lastCheckAt < 20_000) return;

    syncState.inFlight = (async () => {
      syncState.syncing = true;
      syncState.lastCheckAt = Date.now();
      try {
        const token = await native({ op: "getToken" });
        if (!token) return;

        // Ensure we know who is logged in
        if (!syncState.userId) {
          const sess = await call("/api/auth/get-session", { token });
          const uid = sess.ok ? String(sess.data?.user?.id || "") : "";
          if (!uid) return;
          await loadNativeCache(uid);
        }

        const st = await call("/v1/library/state", { token });
        if (!st.ok || !st.data?.ok) return;

        syncState.nowPlaying = st.data.nowPlaying || null;
        const remoteRev = String(st.data.revision || "0");
        const uid = String(st.data.userId || syncState.userId);
        if (uid && uid !== syncState.userId) {
          await loadNativeCache(uid);
        }

        const needPull =
          force ||
          !syncState.revision ||
          syncState.revision !== remoteRev ||
          (Number(st.data.sessionCount || 0) > 0 && syncState.sessions.length === 0);

        if (!needPull) return;

        // Download all consolidated sessions from D1 in parallel pages
        const allSessions = [];
        let offset = 0;
        const limit = 4000;
        let hasMore = true;
        let guard = 0;
        while (hasMore && guard < 20) {
          guard++;
          const page = await call(`/v1/library/sessions?limit=${limit}&offset=${offset}`, { token });
          if (!page.ok || !Array.isArray(page.data?.Sessions)) break;
          allSessions.push(...page.data.Sessions);
          hasMore = Boolean(page.data.hasMore) && page.data.nextOffset != null;
          offset = page.data.nextOffset ?? offset + page.data.Sessions.length;
        }

        const [favRes, plRes] = await Promise.all([
          call("/v1/library/favorites", { token }),
          call("/v1/library/playlists", { token }),
        ]);

        if (allSessions.length > 0 || Number(st.data.sessionCount || 0) === 0) {
          syncState.sessions = allSessions;
        }
        if (favRes.ok && Array.isArray(favRes.data?.Favorites)) {
          syncState.favorites = favRes.data.Favorites.map(String);
          writeLocalFavs(syncState.favorites, uid);
        }
        if (plRes.ok && Array.isArray(plRes.data?.Playlists)) {
          syncState.playlists = plRes.data.Playlists;
          applyRemotePlaylists(syncState.playlists, uid);
        }

        syncState.revision = remoteRev;
        syncState.lastSyncAt = Date.now();
        await persistNativeCache();
        window.dispatchEvent(new Event("library:changed"));
      } catch {} finally {
        syncState.syncing = false;
        syncState.inFlight = null;
      }
    })();

    return syncState.inFlight;
  }

  function snapshotFromNowPlaying() {
    const np = syncState.nowPlaying;
    if (np && np.Title) {
      return {
        Tracking: Boolean(np.Tracking ?? true),
        Status: np.Playback === "Playing" ? "Playing" : "Paused",
        Playback: np.Playback === "Playing" ? "Playing" : "Paused",
        Current: np.Current || null,
        Observed: {
          TrackId: String(np.TrackId || ""),
          Title: String(np.Title || ""),
          Artist: String(np.Artist || ""),
          Album: String(np.Album || ""),
          Source: String(np.Source || "Windows"),
          DurationMs: Number(np.DurationMs || 0),
          PositionMs: Number(np.PositionMs || 0),
          Utc: String(np.Utc || new Date().toISOString()),
        },
        History: [],
        TotalListenedMs: 0,
      };
    }
    return {
      Tracking: false,
      Status: "Synced",
      Playback: "Stopped",
      Current: null,
      Observed: null,
      History: [],
      TotalListenedMs: 0,
    };
  }

  async function iosAgent(cmd) {
    const c = String(cmd || "");
    if (c === "status" || c === "pause-tracking" || c === "resume-tracking") {
      // Opportunistic lightweight cloud state check (throttled every 20s)
      if (Date.now() - syncState.lastCheckAt >= 20_000) {
        void syncLibraryFromCloud(false);
      }
      return snapshotFromNowPlaying();
    }
    if (c === "library") {
      if (!syncState.loadedFromCache) {
        const token = await native({ op: "getToken" });
        if (token) await syncLibraryFromCloud(true);
      } else {
        void syncLibraryFromCloud(false);
      }
      const favs = syncState.favorites.length > 0 ? syncState.favorites : readLocalFavs();
      return {
        Sessions: syncState.sessions,
        Favorites: favs,
        revision: syncState.revision || "d1-0",
      };
    }
    if (c === "library:check") {
      if (Date.now() - syncState.lastCheckAt >= 20_000) {
        void syncLibraryFromCloud(false);
      }
      return {
        unchanged: true,
        revision: syncState.revision || "d1-0",
      };
    }
    if (c.startsWith("favorite:")) {
      const id = c.slice("favorite:".length).trim();
      const favs = new Set(syncState.favorites.length ? syncState.favorites : readLocalFavs());
      if (id) {
        if (favs.has(id)) favs.delete(id);
        else favs.add(id);
      }
      const next = Array.from(favs);
      syncState.favorites = next;
      writeLocalFavs(next, syncState.userId);
      void (async () => {
        try {
          const token = await native({ op: "getToken" });
          if (!token || !id) return;
          const r = await call("/v1/library/favorites/toggle", {
            method: "POST",
            token,
            body: { trackId: id },
          });
          if (r.ok && Array.isArray(r.data?.Favorites)) {
            syncState.favorites = r.data.Favorites.map(String);
            if (r.data.revision) syncState.revision = String(r.data.revision);
            writeLocalFavs(syncState.favorites, syncState.userId);
            void persistNativeCache();
          }
        } catch {}
      })();
      return { Favorites: next };
    }
    if (c.startsWith("exclude:")) {
      const id = c.slice("exclude:".length).trim();
      if (id) {
        syncState.sessions = syncState.sessions.map((s) => (s.Id === id ? { ...s, Excluded: true } : s));
        void persistNativeCache();
        void (async () => {
          try {
            const token = await native({ op: "getToken" });
            if (!token) return;
            const r = await call("/v1/library/sessions/exclude", {
              method: "POST",
              token,
              body: { id, excluded: true },
            });
            if (r.ok && r.data?.revision) {
              syncState.revision = String(r.data.revision);
              void persistNativeCache();
            }
          } catch {}
        })();
      }
      return { ok: true };
    }
    if (c.startsWith("volume:get:")) {
      return { volume: 1, muted: false };
    }
    if (c.startsWith("volume:set:")) {
      return { ok: true };
    }
    if (c === "media:toggle" || c === "media:previous" || c === "media:next" || c.startsWith("seek:")) {
      return "unavailable";
    }
    if (c === "export" || c.startsWith("spotify:resolve:")) {
      return null;
    }
    return null;
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      void syncLibraryFromCloud(false);
    }
  });

  async function account(n) {
    let token = await native({ op: "getToken" });
    const a = n?.action;
    const reply = (r, extra) => ({
      ok: r.ok,
      status: r.status,
      code: r.data?.code,
      message: r.data?.message,
      ...extra,
    });

    try {
      if (a === "session") {
        if (!token) return { ok: true, status: 200, user: null };
        const r = await call("/api/auth/get-session", { token });
        if (r.status === 401) {
          await native({ op: "setToken", value: "" });
          void resetSyncForLogout();
        } else if (r.ok && r.data?.user?.id) {
          const uid = String(r.data.user.id);
          void loadNativeCache(uid).then(() => syncLibraryFromCloud(false));
        }
        return r.ok || r.status === 401
          ? { ok: true, status: 200, user: r.data?.user || null }
          : reply(r);
      }

      if (a === "providers") {
        const r = await call("/v1/auth/providers");
        return reply(r, {
          providers: Array.isArray(r.data?.providers) ? r.data.providers : [],
          emailResetAvailable: Boolean(r.data?.emailResetAvailable),
        });
      }

      if (a === "oauth-start") {
        if (n.provider && n.provider !== "google") {
          return { ok: false, status: 400, code: "UNSUPPORTED_PROVIDER", message: "Proveedor no compatible." };
        }
        const avail = await call("/v1/auth/providers");
        const providers = Array.isArray(avail.data?.providers) ? avail.data.providers : [];
        if (!avail.ok || !providers.includes("google")) {
          return {
            ok: false,
            status: 503,
            code: "GOOGLE_UNAVAILABLE",
            message: "El acceso con Google aún no está disponible en el servidor.",
          };
        }

        const oauthRes = await native({ op: "oauthGoogle", apiBase: API });
        if (!oauthRes || !oauthRes.ok || !oauthRes.code || !oauthRes.verifier) {
          return {
            ok: false,
            status: oauthRes?.cancelled ? 0 : 400,
            message: oauthRes?.message || "No se pudo completar el acceso con Google.",
          };
        }

        const ex = await call("/v1/auth/exchange", {
          method: "POST",
          body: { code: oauthRes.code, codeVerifier: oauthRes.verifier },
        });
        if (ex.status === 202 && ex.data?.challengeId) {
          const challenge = normalizeChallenge(ex.data);
          const msg = `Confirma este acceso en tu dispositivo MESH con el código ${challenge.matchCode}.`;
          emitOAuth({ ok: false, message: msg, challenge });
          return { ok: false, status: 202, code: "MESH_APPROVAL_REQUIRED", message: msg, challenge };
        }
        const issued = ex.token || ex.data?.token;
        if (!ex.ok || !issued) {
          const msg = ex.data?.message || "No se pudo validar tu cuenta de Google.";
          emitOAuth({ ok: false, message: msg });
          return { ok: false, status: ex.status, message: msg };
        }
        const user = await saveTokenAndFetchUser(issued, ex.data?.user);
        if (!user) {
          const msg = "No se pudo obtener tu perfil de Google.";
          emitOAuth({ ok: false, message: msg });
          return { ok: false, status: 500, message: msg };
        }
        emitOAuth({ ok: true, user });
        return { ok: true, status: 200, user };
      }

      if (a === "login" || a === "register") {
        const body = { email: (n.email || "").trim().toLowerCase(), password: n.password };
        if (a === "register") body.name = (n.name || "").trim();
        const r = await call(
          a === "login" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email",
          { method: "POST", body },
        );
        if (r.status === 202 && r.data?.challengeId) {
          const challenge = normalizeChallenge(r.data);
          return reply(r, {
            ok: false,
            code: "MESH_APPROVAL_REQUIRED",
            challenge,
            message: `Confirma este acceso en tu dispositivo MESH con el código ${challenge.matchCode}.`,
          });
        }
        const issued = r.token || r.data?.token;
        if (!r.ok || !issued) {
          return reply(r, {
            ok: false,
            code: r.status === 401 ? "INVALID_CREDENTIALS" : r.data?.code,
          });
        }
        const user = await saveTokenAndFetchUser(issued, r.data?.user);
        return { ok: true, status: 200, user, isNewAccount: a === "register" };
      }

      if (a === "logout") {
        await native({ op: "setToken", value: "" });
        void resetSyncForLogout();
        if (token) await call("/api/auth/sign-out", { method: "POST", body: {}, token });
        return { ok: true, status: 200, user: null };
      }

      if (a === "send-verification-email") {
        const targetEmail = (n.email || "").trim().toLowerCase();
        if (!targetEmail) {
          return { ok: false, status: 400, code: "INVALID_INPUT", message: "Introduce un correo válido." };
        }
        const r = await call("/v1/auth/send-verification-email", {
          method: "POST",
          body: { email: targetEmail },
          token,
        });
        return {
          ok: r.ok && r.data?.status !== false,
          status: r.status,
          alreadyVerified: Boolean(r.data?.alreadyVerified),
          message: r.data?.message,
          code: r.data?.code,
        };
      }

      if (a === "verify-email-code") {
        const targetEmail = (n.email || "").trim().toLowerCase();
        const code = (n.code || "").trim().toUpperCase();
        if (!targetEmail || !code) {
          return { ok: false, status: 400, code: "INVALID_INPUT", message: "Introduce tu correo y el código de 6 caracteres." };
        }
        const r = await call("/v1/auth/verify-email-code", {
          method: "POST",
          body: { email: targetEmail, code },
          token,
        });
        return {
          ok: r.ok && r.data?.status !== false,
          status: r.status,
          emailVerified: Boolean(r.data?.emailVerified),
          message: r.data?.message,
          code: r.data?.code,
        };
      }

      if (a === "resend-email") {
        const targetEmail = (n.email || "").trim().toLowerCase();
        if (!targetEmail) return { ok: false, status: 400, code: "INVALID_INPUT" };
        const r = await call("/v1/auth/resend-recovery-email", {
          method: "POST",
          body: { email: targetEmail },
        });
        return {
          ok: r.ok && r.data?.status !== false,
          status: r.status,
          message: r.data?.message,
          code: r.data?.code,
        };
      }

      if (a === "complete-email-reset") {
        const targetEmail = (n.email || "").trim().toLowerCase();
        const code = (n.code || "").trim().toUpperCase();
        const newPassword = n.newPassword || "";
        if (!targetEmail || !code || newPassword.length < 8) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_INPUT",
            message: "Verifica tu correo, el código temporal y una contraseña de al menos 8 caracteres.",
          };
        }
        const r = await call("/v1/auth/complete-email-reset", {
          method: "POST",
          body: { email: targetEmail, code, newPassword },
        });
        return {
          ok: r.ok && r.data?.status !== false,
          status: r.status,
          message: r.data?.message,
          code: r.data?.code,
        };
      }

      if (a === "recover") {
        const cleanEmail = (n.email || "").trim().toLowerCase();
        const cleanKey = (n.recoveryKey || "").trim().toUpperCase();
        const newPassword = n.newPassword || "";
        if (!cleanEmail || !cleanKey || newPassword.length < 8) {
          return {
            ok: false,
            status: 400,
            code: "INVALID_INPUT",
            message: "La nueva contraseña debe tener al menos 8 caracteres.",
          };
        }
        const normalizedMeshKey = cleanKey.replace(/[\s-]+/g, "").replace(/^MESH/, "");
        const isMeshCode = cleanKey.startsWith("MESH-") || /^[A-HJ-NP-Z2-9]{20}$/.test(normalizedMeshKey);
        if (isMeshCode) {
          const r = await call("/v1/mesh/recovery/redeem", {
            method: "POST",
            body: { email: cleanEmail, recoveryCode: cleanKey, newPassword },
          });
          if (!r.ok || r.data?.status === false) {
            return {
              ok: false,
              status: r.status,
              code: r.data?.code || (r.status === 401 ? "INVALID_RECOVERY_KEY" : undefined),
              message: r.data?.message || "Código MESH inválido o ya utilizado.",
            };
          }
          const issued = r.token || r.data?.token;
          const user = issued ? await saveTokenAndFetchUser(issued, r.data?.user) : null;
          return {
            ok: true,
            status: 200,
            recoveredWithMesh: true,
            remainingRecoveryCodes: r.data?.remainingRecoveryCodes ?? null,
            user,
            message: r.data?.message || "Cuenta recuperada con código MESH.",
          };
        }
        const r = await call("/v1/auth/recover-with-key", {
          method: "POST",
          body: { email: cleanEmail, recoveryKey: cleanKey, newPassword },
        });
        return {
          ok: r.ok && r.data?.status !== false,
          status: r.status,
          code: r.ok ? undefined : r.status === 401 ? "INVALID_RECOVERY_KEY" : r.data?.code,
          message: r.data?.message,
          rotatedRecoveryKey: r.data?.rotatedRecoveryKey || null,
        };
      }

      if (a === "recovery-key-get" || a === "recovery-key-regenerate") {
        if (!token) return { ok: false, status: 401, code: "NOT_AUTHENTICATED" };
        const endpoint = a === "recovery-key-regenerate" ? "/v1/auth/recovery-key/regenerate" : "/v1/auth/recovery-key";
        const r = await call(endpoint, { method: a === "recovery-key-regenerate" ? "POST" : "GET", token });
        return {
          ok: r.ok,
          status: r.status,
          configured: Boolean(r.data?.configured),
          recoveryKey: r.data?.recoveryKey || null,
          message: r.data?.message,
        };
      }

      if (a === "change-password") {
        if (!token) return { ok: false, status: 401, code: "NOT_AUTHENTICATED" };
        const r = await call("/api/auth/change-password", {
          method: "POST",
          body: {
            currentPassword: n.currentPassword,
            newPassword: n.newPassword,
            revokeOtherSessions: Boolean(n.revokeOtherSessions),
          },
          token,
        });
        return reply(r);
      }

      if (a === "revoke-other-sessions") {
        if (!token) return { ok: false, status: 401, code: "NOT_AUTHENTICATED" };
        const r = await call("/api/auth/revoke-other-sessions", { method: "POST", body: {}, token });
        return reply(r);
      }

      if (a === "profile-get" || a === "sync") {
        const r = await call("/v1/social/me", { token });
        return reply(r, { profile: r.data, synced: r.ok });
      }
      if (a === "profile-save") {
        const r = await call("/v1/social/me", { method: "PUT", body: n.profile, token });
        return reply(r, { profile: r.data });
      }
      if (a === "people-search") {
        const r = await call("/v1/social/people?q=" + enc(n.query || "ul"), { token });
        return reply(r, { people: Array.isArray(r.data) ? r.data : [] });
      }
      if (a === "person-get") {
        const r = await call("/v1/social/users/" + enc(n.username), { token });
        return reply(r, { profile: r.data });
      }
      if (a === "person-follow") {
        const r = await call("/v1/social/users/" + enc(n.username) + "/follow", {
          method: n.follow === false ? "DELETE" : "POST",
          token,
        });
        return reply(r, { following: r.data?.following });
      }
      if (a === "accounts-list") {
        return { ok: true, status: 200, accounts: [] };
      }
      return { ok: false, status: 501, code: "UNSUPPORTED", message: "Todavía no disponible en iPhone." };
    } catch {
      return { ok: false, status: 0, code: "SERVER_UNAVAILABLE" };
    }
  }

  async function mesh(input) {
    try {
      const token = await native({ op: "getToken" });
      const action = input?.action;

      if (action === "startLoginChallenge") {
        const cleanEmail = (input.email || "").trim().toLowerCase();
        if (!cleanEmail) {
          return { ok: false, status: 400, code: "INVALID_EMAIL", message: "Introduce un correo válido." };
        }
        const r = await call("/v1/mesh/login/start", {
          method: "POST",
          body: { email: cleanEmail, platform: "ios", deviceLabel: "Moodm iPhone" },
        });
        if (!r.ok || !r.data?.challengeId) {
          return {
            ok: false,
            status: r.status,
            code: r.data?.code || "MESH_LOGIN_FAILED",
            message: r.data?.message || "No se pudo iniciar la solicitud de acceso MESH.",
          };
        }
        return {
          ok: true,
          status: 200,
          trustedDevices: Number(r.data.trustedDevices || 1),
          challenge: normalizeChallenge(r.data),
        };
      }

      if (action === "pollLoginChallenge") {
        if (!input.challengeId || !input.pollingToken) {
          return { ok: false, status: 400, code: "INVALID_INPUT" };
        }
        const r = await call(
          `/v1/mesh/challenges/${encodeURIComponent(input.challengeId)}/poll`,
          { method: "POST", body: { pollingToken: input.pollingToken } },
        );
        if (!r.ok) {
          return { ok: false, status: r.status, code: r.data?.code, message: r.data?.message };
        }
        if (r.data?.challengeStatus === "approved" && r.data?.token) {
          const issued = String(r.data.token);
          const user = await saveTokenAndFetchUser(issued, r.data?.user);
          if (user) {
            return { ok: true, status: 200, challengeStatus: "approved", user };
          }
        }
        return { ok: true, status: 200, challengeStatus: r.data?.challengeStatus || "pending" };
      }

      if (!token) {
        return { ok: false, status: 401, code: "NOT_AUTHENTICATED", enrolled: false, challenges: [] };
      }

      if (action === "status") {
        const r = await call("/v1/mesh/status", { token });
        return { ok: r.ok, status: r.status, enrolled: Boolean(r.data?.enrolled), ...r.data };
      }

      if (action === "pollChallenges") {
        const r = await call("/v1/mesh/challenges", { token });
        return {
          ok: r.ok,
          status: r.status,
          challenges: Array.isArray(r.data?.challenges) ? r.data.challenges : [],
        };
      }

      if (action === "resolveChallenge") {
        const r = await call(`/v1/mesh/challenges/${encodeURIComponent(input.challengeId || "")}/resolve`, {
          method: "POST",
          token,
          body: {
            decision: input.decision,
            matchCode: input.matchCode,
          },
        });
        return { ok: r.ok, status: r.status, code: r.data?.code, message: r.data?.message };
      }

      if (action === "getOverview") {
        const [st, dev, sess] = await Promise.all([
          call("/v1/mesh/status", { token }),
          call("/v1/mesh/devices", { token }),
          call("/v1/mesh/sessions", { token }),
        ]);
        return {
          ok: st.ok,
          status: st.status,
          portalUrl: "https://moodm-mesh-web.societext.workers.dev",
          meshStatus: st.data,
          devices: Array.isArray(dev.data?.devices) ? dev.data.devices : [],
          sessions: Array.isArray(sess.data?.sessions) ? sess.data.sessions : [],
        };
      }

      return { ok: false, status: 501, code: "UNSUPPORTED" };
    } catch {
      return { ok: false, status: 0, code: "SERVER_UNAVAILABLE" };
    }
  }

  async function lyrics(title, artist, ms) {
    const empty = (reason) => ({ syncedLyrics: null, plainLyrics: null, instrumental: false, reason });
    try {
      let u = "https://lrclib.net/api/get?track_name=" + enc(title) + "&artist_name=" + enc(artist);
      if (ms > 0) u += "&duration=" + Math.round(ms / 1000);
      const r = await call("", { url: u });
      return r.ok && r.data
        ? {
            syncedLyrics: r.data.syncedLyrics || null,
            plainLyrics: r.data.plainLyrics || null,
            instrumental: !!r.data.instrumental,
            reason: "ok",
          }
        : empty("not_found");
    } catch {
      return empty("network");
    }
  }

  const impl = {
    isElectron: true,
    platform: "ios",
    isHyprland: false,
    moodmAccount: account,
    moodmAgent: iosAgent,
    moodmMesh: mesh,
    moodmLyrics: lyrics,
    onOAuthCompleted: (cb) => {
      if (typeof cb !== "function") return () => {};
      oauthListeners.add(cb);
      return () => oauthListeners.delete(cb);
    },
    getAppVersion: async () => "15.13.11",
    vaultListTracks: async () => [],
    checkForUpdates: async () => ({ available: false }),
    downloadUpdate: async () => ({ success: false }),
    quitAndInstall: async () => ({ success: false }),
    bundleGetStatus: async () => null,
    openExternal: async (url) => {
      try { if (url) window.open(url, "_blank", "noopener,noreferrer"); } catch {}
      return true;
    },
    pulseGetState: async () => ({ entries: [], settings: {} }),
  };

  window.moodmElectron = new Proxy(impl, {
    get: (t, k) => {
      if (k in t) return t[k];
      if (typeof k === "string" && k.startsWith("on")) return () => () => {};
      if (
        typeof k === "string" &&
        /^moodm[A-Z]\w*$/.test(k) &&
        /(Nemotron|Spotify|ServiceLogin|LyricsAsr|Audits|Sonora)$/.test(k)
      ) {
        return undefined;
      }
      return async () => null;
    },
  });

  // Lock down pinch-zoom and multi-touch gestures so it feels 100% like a native iOS app
  document.addEventListener("gesturestart", (e) => e.preventDefault(), { passive: false });
  document.addEventListener("gesturechange", (e) => e.preventDefault(), { passive: false });
  document.addEventListener("gestureend", (e) => e.preventDefault(), { passive: false });
  document.addEventListener(
    "touchmove",
    (e) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false },
  );

  // ============================================================================
  // TAILORED iPHONE UI STYLESHEET (Overrides desktop refinement.css cleanly)
  // ============================================================================
  const IOS_CSS = `
    :root {
      --ios-safe-top: env(safe-area-inset-top, 0px);
      --ios-safe-bottom: env(safe-area-inset-bottom, 0px);
      --ios-topbar-h: 50px;
      --ios-tabbar-h: 62px;
      --ios-miniplayer-h: 58px;
      --ios-bg-obsidian: #07090d;
      --ios-surface: rgba(14, 17, 23, 0.82);
      --ios-surface-strong: rgba(17, 20, 27, 0.92);
      --ios-border: rgba(255, 255, 255, 0.12);
      --ios-border-soft: rgba(255, 255, 255, 0.08);
      --ios-text: #f5f7fa;
      --ios-text-muted: rgba(226, 232, 240, 0.72);
      --ios-text-dim: rgba(203, 213, 225, 0.56);
    }

    html, body {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      margin: 0 !important;
      padding: 0 !important;
      overflow: hidden !important;
      overscroll-behavior: none !important;
      -webkit-text-size-adjust: 100%;
      -webkit-touch-callout: none;
      -webkit-tap-highlight-color: transparent;
      -webkit-user-select: none;
      user-select: none;
      background: var(--ios-bg-obsidian) !important;
      color: var(--ios-text) !important;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Geist", system-ui, sans-serif !important;
    }

    #root {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      overflow: hidden !important;
      overscroll-behavior: none !important;
      background: var(--ios-bg-obsidian) !important;
    }

    /* Login screen scroll & safe-area polish */
    #root > main.login-moodm-root,
    #root > main {
      position: fixed !important;
      inset: 0 !important;
      height: 100% !important;
      width: 100% !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain !important;
      padding-top: var(--ios-safe-top) !important;
      padding-bottom: calc(20px + var(--ios-safe-bottom)) !important;
      box-sizing: border-box !important;
    }

    button, a, [role="button"] {
      touch-action: manipulation;
      -webkit-tap-highlight-color: transparent;
    }

    input, textarea, [contenteditable="true"], code {
      -webkit-user-select: text !important;
      user-select: text !important;
    }

    input, textarea, select {
      font-size: 16px !important;
    }

    /* Hide desktop-only window controls and Windows update banners */
    .moodm-window-controls,
    [role="region"][aria-label="Aviso de actualización"],
    .moodm-christmas-snow {
      display: none !important;
    }

    /* ── MAIN APP SHELL: single column full-bleed mobile layout ── */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      min-height: 100% !important;
      max-height: 100% !important;
      display: block !important;
      grid-template-columns: none !important;
      grid-template-rows: none !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      border-radius: 0 !important;
      overflow: hidden !important;
      overscroll-behavior: none !important;
      background: var(--ios-bg-obsidian) !important;
      color: var(--ios-text) !important;
    }

    /* Soft atmospheric backdrop with deep obsidian scrim for AAA contrast */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-atmosphere {
      position: fixed !important;
      inset: 0 !important;
      z-index: 0 !important;
      pointer-events: none !important;
      overflow: hidden !important;
      background: #07090d !important;
    }
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-atmosphere::after {
      content: "";
      position: absolute;
      inset: 0;
      z-index: 5;
      background:
        radial-gradient(ellipse at 50% 0%, rgba(7, 9, 13, 0.42) 0%, rgba(7, 9, 13, 0.72) 55%, rgba(6, 8, 12, 0.90) 100%),
        linear-gradient(180deg, rgba(6, 8, 12, 0.56) 0%, rgba(7, 9, 13, 0.48) 32%, rgba(6, 8, 12, 0.84) 100%);
      pointer-events: none;
    }
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-atmosphere-art {
      opacity: 0.28 !important;
      filter: saturate(1.05) brightness(0.56) blur(22px) !important;
    }

    /* Hide desktop vertical left rail visually (kept mounted for live routes & owner gating) */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-sidebar,
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-sidebar.moodm-sidebar-rail,
    html body .moodm-shell.is-rail-expanded:not(.moodm-immersive-lyrics-shell) > .moodm-sidebar {
      position: fixed !important;
      left: -9999px !important;
      top: 0 !important;
      width: 1px !important;
      min-width: 1px !important;
      max-width: 1px !important;
      height: 1px !important;
      opacity: 0 !important;
      pointer-events: none !important;
      overflow: hidden !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      z-index: -1 !important;
    }

    /* ── WORKSPACE & SCROLL CONTAINER ── */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-workspace {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      display: block !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      background: transparent !important;
      z-index: 2 !important;
      overflow: hidden !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-workspace-scroll {
      position: absolute !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      -webkit-overflow-scrolling: touch !important;
      overscroll-behavior: contain !important;
      padding-top: calc(var(--ios-safe-top) + var(--ios-topbar-h) + 6px) !important;
      padding-bottom: calc(var(--ios-tabbar-h) + var(--ios-miniplayer-h) + 34px + var(--ios-safe-bottom)) !important;
      box-sizing: border-box !important;
      display: flex !important;
      flex-direction: column !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-content {
      width: 100% !important;
      max-width: 100% !important;
      margin: 0 !important;
      padding: 10px 16px 28px !important;
      box-sizing: border-box !important;
      overflow-x: hidden !important;
      flex: 1 0 auto !important;
    }

    /* ── TOP HEADER BAR (Cleanly below Dynamic Island / clock) ── */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-titlebar {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      z-index: 55 !important;
      height: calc(var(--ios-safe-top) + var(--ios-topbar-h)) !important;
      min-height: calc(var(--ios-safe-top) + var(--ios-topbar-h)) !important;
      padding: var(--ios-safe-top) 16px 0 !important;
      margin: 0 !important;
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      gap: 10px !important;
      box-sizing: border-box !important;
      background: linear-gradient(180deg, rgba(7, 9, 13, 0.90) 0%, rgba(7, 9, 13, 0.68) 76%, rgba(7, 9, 13, 0) 100%) !important;
      backdrop-filter: blur(18px) saturate(140%) !important;
      -webkit-backdrop-filter: blur(18px) saturate(140%) !important;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06) !important;
      pointer-events: auto !important;
    }

    .ios-brand-mark,
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-titlebar button.ios-brand-mark {
      appearance: none !important;
      border: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
      color: #ffffff !important;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Geist", sans-serif !important;
      font-size: 22px !important;
      font-weight: 800 !important;
      letter-spacing: -0.055em !important;
      line-height: 1 !important;
      padding: 6px 2px !important;
      min-height: 32px !important;
      margin: 0 !important;
      display: inline-flex !important;
      align-items: center !important;
      gap: 4px !important;
      cursor: pointer !important;
      flex-shrink: 0 !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-titlebar > div {
      display: inline-flex !important;
      align-items: center !important;
      gap: 8px !important;
      margin-left: auto !important;
      margin-right: 0 !important;
      flex-shrink: 0 !important;
    }

    /* Neutralize the hardcoded desktop marginRight: 162 on NotificationsBell */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-titlebar > div > div {
      margin-right: 0 !important;
      margin-left: 0 !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) .moodm-titlebar button {
      min-height: 32px !important;
      padding: 0 11px !important;
      border-radius: 999px !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      background: rgba(255, 255, 255, 0.09) !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      color: #f8fafc !important;
      white-space: nowrap !important;
    }

    /* Clamp Notification Center dialog & Language menu cleanly inside iPhone viewport */
    [role="dialog"][aria-label="Centro de notificaciones"] {
      position: fixed !important;
      top: calc(var(--ios-safe-top) + var(--ios-topbar-h) + 6px) !important;
      left: 12px !important;
      right: 12px !important;
      width: auto !important;
      max-width: calc(100vw - 24px) !important;
      max-height: calc(100dvh - var(--ios-safe-top) - var(--ios-safe-bottom) - 140px) !important;
      border-radius: 20px !important;
      background: rgba(15, 18, 25, 0.96) !important;
      backdrop-filter: blur(28px) !important;
      -webkit-backdrop-filter: blur(28px) !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      z-index: 120 !important;
    }
    [role="dialog"][aria-label="Centro de notificaciones"] > div:first-child {
      flex-wrap: wrap !important;
      gap: 10px !important;
      padding: 14px 14px 12px !important;
    }
    [role="dialog"][aria-label="Centro de notificaciones"] > div:first-child strong {
      font-size: 14.5px !important;
    }

    /* ── FLOATING APPLE MUSIC MINI-PLAYER DOCK ── */
    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-player-dock {
      position: fixed !important;
      left: 10px !important;
      right: 10px !important;
      bottom: calc(var(--ios-tabbar-h) + var(--ios-safe-bottom) + 8px) !important;
      top: auto !important;
      width: auto !important;
      height: var(--ios-miniplayer-h) !important;
      min-height: var(--ios-miniplayer-h) !important;
      max-height: var(--ios-miniplayer-h) !important;
      margin: 0 !important;
      padding: 0 10px 0 9px !important;
      display: flex !important;
      flex-direction: row !important;
      align-items: center !important;
      justify-content: space-between !important;
      gap: 8px !important;
      border-radius: 16px !important;
      background: rgba(19, 22, 30, 0.88) !important;
      backdrop-filter: blur(28px) saturate(165%) !important;
      -webkit-backdrop-filter: blur(28px) saturate(165%) !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.08) !important;
      z-index: 65 !important;
      box-sizing: border-box !important;
      overflow: hidden !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-player-dock > .dock-track {
      flex: 1 1 auto !important;
      min-width: 0 !important;
      display: flex !important;
      align-items: center !important;
      gap: 10px !important;
      overflow: hidden !important;
    }

    html body .moodm-player-dock .dock-art-link {
      flex-shrink: 0 !important;
      width: 40px !important;
      height: 40px !important;
      border-radius: 9px !important;
      overflow: hidden !important;
      display: grid !important;
      place-items: center !important;
      position: relative !important;
    }

    html body .moodm-player-dock .dock-art-img,
    html body .moodm-player-dock .dock-art {
      width: 40px !important;
      height: 40px !important;
      border-radius: 9px !important;
      object-fit: cover !important;
      font-size: 16px !important;
      background: rgba(255, 255, 255, 0.09) !important;
      color: rgba(255, 255, 255, 0.8) !important;
    }

    html body .moodm-player-dock .dock-track-info {
      min-width: 0 !important;
      flex: 1 1 auto !important;
      display: flex !important;
      flex-direction: column !important;
      gap: 1px !important;
    }

    html body .moodm-player-dock .dock-track-info strong {
      font-size: 13px !important;
      font-weight: 650 !important;
      line-height: 1.25 !important;
      color: #f8fafc !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
      white-space: nowrap !important;
    }

    html body .moodm-player-dock .dock-track-info small {
      font-size: 11px !important;
      line-height: 1.2 !important;
      color: rgba(226, 232, 240, 0.66) !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
      white-space: nowrap !important;
    }

    /* Hide cluttering source badges & return buttons inside compact iPhone bar */
    html body .moodm-player-dock .dock-track-info > div > span,
    html body .moodm-player-dock .dock-live-lyric-link,
    html body .moodm-player-dock .dock-timeline,
    html body .moodm-player-dock .dock-mode-btn,
    html body .moodm-player-dock .dock-skip-btn[aria-label="Anterior"],
    html body .moodm-player-dock .dock-volume-wrap,
    html body .moodm-player-dock .dock-tool-btn[aria-label*="Velocidad"],
    html body .moodm-player-dock .dock-tool-btn[aria-label*="widget"],
    html body .moodm-player-dock .dock-tool-btn[aria-label*="favoritos"],
    html body .moodm-player-dock .dock-tool-btn[aria-label*="playlist"],
    html body .moodm-player-dock .dock-tool-btn[aria-label*="Cola"],
    html body .moodm-player-dock .dock-lyrics-pill span {
      display: none !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-player-dock > .dock-transport {
      flex: 0 0 auto !important;
      width: auto !important;
      min-width: 0 !important;
      display: flex !important;
      align-items: center !important;
      margin: 0 !important;
    }

    html body .moodm-player-dock .dock-buttons {
      display: flex !important;
      align-items: center !important;
      gap: 4px !important;
      margin: 0 !important;
    }

    html body .moodm-player-dock .dock-play {
      width: 36px !important;
      height: 36px !important;
      min-width: 36px !important;
      border-radius: 50% !important;
      background: #ffffff !important;
      color: #090a0e !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      padding: 0 !important;
      opacity: 1 !important;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35) !important;
    }
    html body .moodm-player-dock .dock-play:disabled {
      background: rgba(255, 255, 255, 0.14) !important;
      color: rgba(255, 255, 255, 0.55) !important;
      box-shadow: none !important;
    }
    html body .moodm-player-dock .dock-play svg {
      width: 16px !important;
      height: 16px !important;
    }

    html body .moodm-player-dock .dock-skip-btn {
      width: 32px !important;
      height: 32px !important;
      border-radius: 50% !important;
      color: rgba(255, 255, 255, 0.88) !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      padding: 0 !important;
    }
    html body .moodm-player-dock .dock-skip-btn:disabled {
      opacity: 0.35 !important;
    }

    html body .moodm-shell:not(.moodm-immersive-lyrics-shell) > .moodm-player-dock > .dock-tools {
      flex: 0 0 auto !important;
      display: flex !important;
      align-items: center !important;
      gap: 4px !important;
      margin: 0 !important;
    }

    html body .moodm-player-dock .dock-lyrics-pill {
      width: 34px !important;
      height: 34px !important;
      min-width: 34px !important;
      padding: 0 !important;
      border-radius: 50% !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      background: rgba(255, 255, 255, 0.08) !important;
      color: #ffffff !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      text-decoration: none !important;
      margin: 0 !important;
    }

    html body .dock-playlist-popover {
      position: fixed !important;
      left: 12px !important;
      right: 12px !important;
      bottom: calc(var(--ios-tabbar-h) + var(--ios-miniplayer-h) + 22px + var(--ios-safe-bottom)) !important;
      width: auto !important;
      max-width: calc(100vw - 24px) !important;
      max-height: 55dvh !important;
      border-radius: 18px !important;
      z-index: 120 !important;
    }

    /* ── NATIVE iOS BOTTOM TAB BAR ── */
    #moodm-ios-tabbar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 70;
      display: grid;
      grid-template-columns: repeat(5, minmax(0, 1fr));
      align-items: stretch;
      height: calc(var(--ios-tabbar-h) + var(--ios-safe-bottom));
      padding: 6px 6px var(--ios-safe-bottom);
      box-sizing: border-box;
      background: rgba(11, 13, 18, 0.90);
      backdrop-filter: blur(28px) saturate(160%);
      -webkit-backdrop-filter: blur(28px) saturate(160%);
      border-top: 1px solid rgba(255, 255, 255, 0.10);
    }

    #moodm-ios-tabbar[hidden] {
      display: none !important;
    }

    .ios-tab-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: rgba(203, 213, 225, 0.62);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 3px;
      padding: 4px 2px;
      border-radius: 12px;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: -0.01em;
      cursor: pointer;
      transition: color 0.16s ease, transform 0.12s ease, background-color 0.16s ease;
    }
    .ios-tab-btn:active {
      transform: scale(0.92);
    }
    .ios-tab-btn svg {
      width: 21px;
      height: 21px;
      stroke-width: 1.85;
    }
    .ios-tab-btn.is-active {
      color: #ffffff;
    }
    .ios-tab-btn.is-active svg {
      filter: drop-shadow(0 0 8px rgba(255, 255, 255, 0.35));
    }

    /* ── iOS "MÁS" BOTTOM SHEET MENU ── */
    /* Ensure bottom sheet & tabbar stay above floating app chrome */
    #moodm-ios-sheet-backdrop {
      position: fixed;
      inset: 0;
      z-index: 220;
      background: rgba(0, 0, 0, 0.56);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      display: flex;
      align-items: flex-end;
      justify-content: center;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
    }
    #moodm-ios-sheet-backdrop.is-open {
      opacity: 1;
      pointer-events: auto;
    }

    #moodm-ios-sheet {
      width: 100%;
      max-width: 520px;
      max-height: 78dvh;
      background: rgba(16, 19, 27, 0.96);
      backdrop-filter: blur(32px) saturate(160%);
      -webkit-backdrop-filter: blur(32px) saturate(160%);
      border-top: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 24px 24px 0 0;
      padding: 10px 16px calc(22px + var(--ios-safe-bottom));
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 14px;
      transform: translateY(100%);
      transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1);
      overflow: hidden;
    }
    #moodm-ios-sheet-backdrop.is-open #moodm-ios-sheet {
      transform: translateY(0);
    }

    .ios-sheet-handle {
      width: 38px;
      height: 4px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.24);
      margin: 0 auto 2px;
      flex-shrink: 0;
    }

    .ios-sheet-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 2px;
    }
    .ios-sheet-header strong {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: #ffffff;
    }
    .ios-sheet-close {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(255, 255, 255, 0.08);
      color: #f8fafc;
      width: 32px;
      height: 32px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }

    .ios-sheet-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      padding-bottom: 6px;
    }

    .ios-sheet-item {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.09);
      background: rgba(255, 255, 255, 0.05);
      color: #f1f5f9;
      border-radius: 15px;
      padding: 13px 14px;
      min-height: 52px;
      display: flex;
      align-items: center;
      gap: 10px;
      text-align: left;
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.12s ease;
    }
    .ios-sheet-item:active {
      transform: scale(0.97);
    }
    .ios-sheet-item svg {
      width: 19px;
      height: 19px;
      color: rgba(255, 255, 255, 0.85);
      flex-shrink: 0;
    }
    .ios-sheet-item.is-active {
      background: rgba(255, 255, 255, 0.16);
      border-color: rgba(255, 255, 255, 0.30);
      color: #ffffff;
    }
    .ios-sheet-item span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* ── TYPOGRAPHY & SURFACES FOR HIGH MOBILE READABILITY ── */
    html body .moodm-content h1 {
      font-size: clamp(27px, 7.5vw, 34px) !important;
      line-height: 1.08 !important;
      letter-spacing: -0.035em !important;
      margin: 4px 0 14px !important;
      color: #ffffff !important;
    }
    html body .moodm-content h2 {
      font-size: 19px !important;
      line-height: 1.25 !important;
      letter-spacing: -0.02em !important;
      color: #ffffff !important;
    }
    html body .moodm-content p,
    html body .moodm-content .muted {
      color: var(--ios-text-muted) !important;
      line-height: 1.48 !important;
    }
    html body .moodm-content .moodm-kicker,
    html body .moodm-content .music-eyebrow {
      color: rgba(226, 232, 240, 0.72) !important;
      font-size: 10.5px !important;
      letter-spacing: 0.12em !important;
    }

    html body .moodm-shell .moodm-card {
      background: var(--ios-surface) !important;
      backdrop-filter: blur(18px) !important;
      -webkit-backdrop-filter: blur(18px) !important;
      border: 1px solid var(--ios-border) !important;
      border-radius: 18px !important;
      padding: 18px !important;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.34) !important;
    }
    html body .moodm-shell .moodm-card-heading {
      margin-bottom: 14px !important;
      font-size: 12px !important;
      gap: 10px !important;
    }

    /* Stack all multi-column desktop grids cleanly on iPhone */
    html body .moodm-home-stage > .moodm-grid,
    html body .moodm-grid,
    html body .moodm-grid-extended,
    html body .moodm-album-rotation-grid,
    html body .moodm-top-tracks-grid-wide,
    html body .archive-replay-hero,
    html body .archive-playlist-cards-grid,
    html body .collection-layout,
    html body .profile-v74-form-grid,
    html body .profile-v74-fields {
      grid-template-columns: 1fr !important;
      gap: 14px !important;
    }

    html body .stats-kpi-grid,
    html body .moodm-profile-stats-3d-grid,
    html body .moodm-pulse-metrics-grid,
    html body .stats-mini-albums-grid,
    html body .artist-editorial .artist-album-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
      gap: 10px !important;
    }
    html body .stats-kpi-card,
    html body .profile-stat-tile {
      padding: 14px !important;
      border-radius: 14px !important;
    }

    /* Single clean search inputs across Artists, Playlists & Settings (no double borders) */
    html body .moodm-content input[type="search"],
    html body .moodm-content input[placeholder*="Buscar"] {
      border: 0 !important;
      background: transparent !important;
      box-shadow: none !important;
      padding: 10px 6px !important;
      font-size: 15px !important;
      min-width: 0 !important;
      flex: 1 1 auto !important;
      color: #f8fafc !important;
      outline: none !important;
    }
    html body .moodm-content input[aria-label="Buscar cualquier artista"] {
      font-size: 14.5px !important;
    }

    /* Evenly spaced period selector pills (Statistics, Connections) */
    html body .stats-chart-switch {
      width: 100% !important;
      display: grid !important;
      grid-template-columns: repeat(4, minmax(0, 1fr)) !important;
      gap: 6px !important;
      box-sizing: border-box !important;
    }
    html body .stats-chart-switch button {
      padding: 9px 4px !important;
      font-size: 12px !important;
      text-align: center !important;
      white-space: nowrap !important;
    }

    /* Touch-friendly controls across content */
    html body .moodm-content button:not(.music-record):not(.music-import):not(.ios-tab-btn):not(.ios-sheet-item) {
      min-height: 38px;
      border-radius: 11px !important;
    }
    html body .moodm-tabs {
      flex-wrap: nowrap !important;
      overflow-x: auto !important;
      -webkit-overflow-scrolling: touch !important;
      scrollbar-width: none !important;
      gap: 6px !important;
      padding: 4px !important;
    }
    html body .moodm-tabs::-webkit-scrollbar {
      display: none !important;
    }
    html body .moodm-tabs button {
      flex: 0 0 auto !important;
      white-space: nowrap !important;
      padding: 9px 14px !important;
      font-size: 12.5px !important;
    }

    /* Replay immersive safe-area & month strip polish */
    html body .immersive-replay-topbar {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      height: calc(var(--ios-safe-top) + 46px) !important;
      min-height: calc(var(--ios-safe-top) + 46px) !important;
      padding: calc(var(--ios-safe-top) + 6px) 16px 0 !important;
      box-sizing: border-box !important;
      display: flex !important;
      align-items: center !important;
      justify-content: flex-start !important;
      background: linear-gradient(180deg, rgba(7, 9, 13, 0.88) 0%, rgba(7, 9, 13, 0.45) 75%, transparent 100%) !important;
      z-index: 60 !important;
      opacity: 1 !important;
    }
    html body .immersive-replay-drag {
      display: none !important;
    }
    html body .immersive-replay-actions {
      display: flex !important;
      align-items: center !important;
      gap: 8px !important;
      margin: 0 !important;
    }
    html body .immersive-replay-actions > :not(.immersive-replay-pill-btn) {
      display: none !important;
    }
    html body .immersive-replay-pill-btn {
      background: rgba(18, 21, 28, 0.78) !important;
      border: 1px solid rgba(255, 255, 255, 0.18) !important;
      color: #f8fafc !important;
      height: 34px !important;
      padding: 0 13px 0 10px !important;
      border-radius: 999px !important;
      display: inline-flex !important;
      align-items: center !important;
      gap: 6px !important;
      font-size: 13px !important;
      font-weight: 600 !important;
    }
    html body .immersive-replay-main {
      padding-top: calc(var(--ios-safe-top) + 54px) !important;
      padding-bottom: calc(var(--ios-tabbar-h) + var(--ios-safe-bottom) + 32px) !important;
      box-sizing: border-box !important;
      overflow-y: auto !important;
      -webkit-overflow-scrolling: touch !important;
    }
    html body .moodm-content [aria-label="Meses del año"],
    html body .replay-months-row {
      overflow-x: auto !important;
      -webkit-overflow-scrolling: touch !important;
      scrollbar-width: none !important;
    }

    /* Profile mobile sizing */
    html body .moodm-shell .moodm-profile-banner-canvas {
      height: 170px !important;
      border-radius: 18px 18px 0 0 !important;
    }
    html body .moodm-shell .moodm-profile-info-deck {
      margin-top: 0 !important;
      padding: 0 16px 18px !important;
      border-radius: 0 0 18px 18px !important;
      background: linear-gradient(180deg, rgba(16, 19, 27, 0.85), rgba(11, 13, 19, 0.94)) !important;
    }
    html body .profile-deck-main-row {
      flex-direction: column !important;
      align-items: flex-start !important;
      gap: 10px !important;
    }
    html body .profile-deck-avatar-wrap {
      margin-top: -42px !important;
    }
    html body .moodm-shell .moodm-profile-avatar {
      width: 84px !important;
      height: 84px !important;
      font-size: 30px !important;
      border-width: 4px !important;
    }
    html body .profile-deck-identity {
      padding-top: 2px !important;
      width: 100% !important;
    }
    html body .profile-hero-name {
      font-size: 28px !important;
      letter-spacing: -0.03em !important;
    }
    html body .moodm-profile-account-actions {
      width: 100% !important;
      flex-wrap: wrap !important;
    }
    html body .moodm-profile-account-actions button {
      flex: 1 1 auto !important;
      justify-content: center !important;
    }

    /* Artist monograph & Artists directory mobile polish */
    html body .artist-editorial .artist-history-hero {
      margin: -10px -16px 0 !important;
      padding: 40px 18px 110px !important;
      min-height: 300px !important;
      border-radius: 0 !important;
    }
    html body .artist-editorial .artist-hero-copy {
      width: 100% !important;
    }
    html body .artist-editorial .artist-history-hero h1 {
      font-size: clamp(36px, 11vw, 52px) !important;
    }
    html body .artist-editorial .artist-stat-deck {
      grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
      margin: -72px 0 18px !important;
      gap: 8px !important;
    }
    html body .artist-editorial .artist-signature {
      display: none !important;
    }
    html body .artist-v12-metrics {
      flex-wrap: wrap !important;
      gap: 14px !important;
    }
    html body .artist-v12-actions {
      flex-wrap: wrap !important;
    }

    /* ── IMMERSIVE LYRICS FULL-SCREEN iPHONE MODE ── */
    html body .moodm-shell.moodm-immersive-lyrics-shell {
      position: fixed !important;
      inset: 0 !important;
      width: 100% !important;
      height: 100% !important;
      padding: 0 !important;
      overflow: hidden !important;
    }
    html body .moodm-immersive-lyrics-shell .immersive-lyrics-bg::after {
      content: "";
      position: absolute;
      inset: 0;
      z-index: 4;
      background:
        radial-gradient(ellipse at 50% 25%, rgba(7, 9, 13, 0.30) 0%, rgba(6, 8, 12, 0.66) 65%, rgba(5, 7, 11, 0.86) 100%),
        linear-gradient(180deg, rgba(6, 8, 12, 0.54) 0%, rgba(6, 8, 12, 0.24) 45%, rgba(5, 7, 11, 0.72) 100%);
      pointer-events: none;
    }
    html body .moodm-immersive-lyrics-shell .immersive-lyrics-topbar,
    html body .moodm-immersive-lyrics-shell .immersive-lyrics-topbar.is-apple-minimal {
      position: fixed !important;
      top: 0 !important;
      left: 0 !important;
      right: 0 !important;
      height: calc(var(--ios-safe-top) + 52px) !important;
      min-height: calc(var(--ios-safe-top) + 52px) !important;
      padding: calc(var(--ios-safe-top) + 8px) 16px 0 !important;
      z-index: 80 !important;
      box-sizing: border-box !important;
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
    }
    html body .moodm-immersive-lyrics-shell .immersive-back-pill-btn {
      background: rgba(14, 17, 23, 0.58) !important;
      border: 1px solid rgba(255, 255, 255, 0.18) !important;
      height: 34px !important;
      padding: 0 13px 0 10px !important;
      color: #ffffff !important;
    }
    html body .moodm-immersive-lyrics-shell .immersive-corner-icon-btn {
      background: rgba(14, 17, 23, 0.48) !important;
      border: 1px solid rgba(255, 255, 255, 0.14) !important;
      color: #ffffff !important;
      width: 34px !important;
      height: 34px !important;
      border-radius: 50% !important;
    }
    html body .moodm-immersive-stage.is-apple-fullscreen {
      grid-template-columns: 1fr !important;
      height: 100% !important;
      min-height: 100% !important;
      padding: calc(var(--ios-safe-top) + 66px) 22px calc(var(--ios-safe-bottom) + 30px) !important;
      gap: 28px !important;
      overflow-y: auto !important;
      overflow-x: hidden !important;
      -webkit-overflow-scrolling: touch !important;
      box-sizing: border-box !important;
      align-content: start !important;
    }
    html body .moodm-shell .immersive-song-menu.is-apple-column {
      max-width: 268px !important;
      margin: 0 auto !important;
    }
    html body .immersive-qtool-pill {
      background: rgba(14, 17, 23, 0.52) !important;
      border: 1px solid rgba(255, 255, 255, 0.22) !important;
      color: #f8fafc !important;
    }
    html body .immersive-lyric-line,
    html body .moodm-lyric-line {
      font-size: clamp(22px, 6vw, 28px) !important;
      line-height: 1.28 !important;
    }
    html body .immersive-more-popover.is-apple-upward {
      position: fixed !important;
      left: 12px !important;
      right: 12px !important;
      bottom: calc(var(--ios-safe-bottom) + 18px) !important;
      top: auto !important;
      width: auto !important;
      max-height: 62dvh !important;
      border-radius: 18px !important;
    }

    /* Modals & Settings safety */
    [role="dialog"] {
      max-width: calc(100vw - 24px) !important;
      box-sizing: border-box !important;
    }
  `;

  // Simple crisp Lucide-style icons for the native iPhone tab bar & Más sheet
  const ICONS = {
    home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.8V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.8"/></svg>',
    explore: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    lyrics: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M8 7v10"/><path d="M4 10v4"/><path d="M16 7v10"/><path d="M20 10v4"/></svg>',
    library: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="m4 6 3-1 3 15-3 1Z"/><path d="M11 4h3v16h-3Z"/><path d="m17 7 3-1 2 14-3 1Z"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/></svg>',
    artists: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>',
    playlists: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h13"/><path d="M3 12h13"/><path d="M3 18h9"/><path d="M18 16v-6l4-1v6"/><circle cx="16" cy="17" r="2"/></svg>',
    replay: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14"/><path d="M8 7h8"/><path d="M8 11h8"/><path d="M8 15h5"/></svg>',
    activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg>',
    statistics: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m7 14 4-4 4 3 5-6"/></svg>',
    connections: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1 1"/><path d="M14 11a5 5 0 0 0-7.1 0l-2 2a5 5 0 0 0 7.1 7.1l1-1"/></svg>',
    pulse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.5-1.5 3-3.2 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.8 0-3 .5-4.5 2-1.5-1.5-2.7-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4 3 5.5l7 7Z"/></svg>',
    music: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>',
    social: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c1.2-3.5 3.6-5 6.5-5s5.3 1.5 6.5 5"/><circle cx="17" cy="9" r="2.5"/><path d="M17.5 14.5c2 .3 3.5 1.5 4 4"/></svg>',
    profile: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/></svg>',
    audits: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
  };

  const PRIMARY_ROUTES = [
    { path: "/", label: "Inicio", icon: "home" },
    { path: "/explore", label: "Explorar", icon: "explore" },
    { path: "/lyrics", label: "Letras", icon: "lyrics" },
    { path: "/library", label: "Biblioteca", icon: "library" },
  ];

  const MORE_ICON_MAP = {
    "/artists": "artists",
    "/playlists": "playlists",
    "/replay": "replay",
    "/activity": "activity",
    "/statistics": "statistics",
    "/connections": "connections",
    "/pulse": "pulse",
    "/sonora": "playlists",
    "/music": "music",
    "/social": "social",
    "/profile": "profile",
    "/settings": "settings",
    "/audits": "audits",
  };

  function routeOfAnchor(a) {
    const raw = a.getAttribute("href") || "";
    if (raw.startsWith("#")) return raw.slice(1) || "/";
    try {
      const u = new URL(raw, window.location.origin);
      return u.hash ? u.hash.slice(1) || "/" : u.pathname || "/";
    } catch {
      return raw || "/";
    }
  }

  function currentRoute() {
    if (window.location.hash && window.location.hash.startsWith("#/")) {
      return window.location.hash.slice(1).split("?")[0] || "/";
    }
    return window.location.pathname || "/";
  }

  function navigateTo(targetPath) {
    const rail = document.querySelector(".moodm-sidebar-rail");
    if (rail) {
      const anchors = Array.from(rail.querySelectorAll("a[href]"));
      const match = anchors.find((a) => routeOfAnchor(a) === targetPath);
      if (match) {
        match.click();
        return;
      }
    }
    if (window.location.hash.startsWith("#/")) {
      window.location.hash = "#" + targetPath;
    } else {
      window.history.pushState({}, "", targetPath);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
  }

  function mountIOSChrome() {
    // 1. Inject CSS once
    if (!document.getElementById("moodm-ios-ui")) {
      const style = document.createElement("style");
      style.id = "moodm-ios-ui";
      style.textContent = IOS_CSS;
      document.head.appendChild(style);
    }

    // 2. Create native 5-tab bar
    let tabbar = document.getElementById("moodm-ios-tabbar");
    if (!tabbar) {
      tabbar = document.createElement("nav");
      tabbar.id = "moodm-ios-tabbar";
      tabbar.setAttribute("aria-label", "Navegación principal");
      tabbar.hidden = true;

      for (const item of PRIMARY_ROUTES) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ios-tab-btn";
        btn.dataset.route = item.path;
        btn.innerHTML = `${ICONS[item.icon]}<span>${item.label}</span>`;
        btn.addEventListener("click", () => {
          closeSheet();
          navigateTo(item.path);
          scheduleSync();
        });
        tabbar.appendChild(btn);
      }

      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "ios-tab-btn";
      moreBtn.dataset.route = "__more__";
      moreBtn.innerHTML = `${ICONS.more}<span>Más</span>`;
      moreBtn.addEventListener("click", () => {
        if (backdrop.classList.contains("is-open")) closeSheet();
        else openSheet();
      });
      tabbar.appendChild(moreBtn);
      document.body.appendChild(tabbar);
    }

    // 3. Create native "Más" bottom sheet
    let backdrop = document.getElementById("moodm-ios-sheet-backdrop");
    if (!backdrop) {
      backdrop = document.createElement("div");
      backdrop.id = "moodm-ios-sheet-backdrop";
      backdrop.innerHTML = `
        <div id="moodm-ios-sheet" role="dialog" aria-modal="true" aria-label="Más secciones">
          <div class="ios-sheet-handle"></div>
          <div class="ios-sheet-header">
            <strong>Más secciones</strong>
            <button type="button" class="ios-sheet-close" aria-label="Cerrar menú">×</button>
          </div>
          <div class="ios-sheet-grid" id="moodm-ios-sheet-grid"></div>
        </div>
      `;
      backdrop.addEventListener("click", (e) => {
        if (e.target === backdrop) closeSheet();
      });
      backdrop.querySelector(".ios-sheet-close")?.addEventListener("click", closeSheet);
      document.body.appendChild(backdrop);
    }

    function openSheet() {
      populateSheet();
      backdrop.classList.add("is-open");
      syncActiveTab();
    }

    function closeSheet() {
      backdrop.classList.remove("is-open");
      syncActiveTab();
    }

    function populateSheet() {
      const grid = document.getElementById("moodm-ios-sheet-grid");
      if (!grid) return;
      grid.innerHTML = "";
      const primarySet = new Set(PRIMARY_ROUTES.map((r) => r.path));
      const rail = document.querySelector(".moodm-sidebar-rail");
      const seen = new Set();
      const items = [];

      if (rail) {
        for (const a of rail.querySelectorAll("a[href]")) {
          const path = routeOfAnchor(a);
          if (!path || primarySet.has(path) || seen.has(path)) continue;
          seen.add(path);
          const rawLabel =
            (a.querySelector(".moodm-rail-label")?.textContent || a.getAttribute("aria-label") || a.getAttribute("title") || path).trim();
          const label = rawLabel.split("·")[0].trim() || path.slice(1);
          items.push({ path, label });
        }
      }

      if (items.length === 0) {
        const fallback = [
          { path: "/artists", label: "Artistas" },
          { path: "/playlists", label: "Playlists" },
          { path: "/replay", label: "Replay" },
          { path: "/statistics", label: "Estadísticas" },
          { path: "/activity", label: "Actividad" },
          { path: "/connections", label: "Conexiones" },
          { path: "/social", label: "Social" },
          { path: "/profile", label: "Perfil" },
          { path: "/settings", label: "Ajustes" },
        ];
        items.push(...fallback);
      }

      const route = currentRoute();
      for (const item of items) {
        const btn = document.createElement("button");
        btn.type = "button";
        const isActive = route === item.path || (item.path === "/artists" && route.startsWith("/artist/"));
        btn.className = "ios-sheet-item" + (isActive ? " is-active" : "");
        const iconSvg = ICONS[MORE_ICON_MAP[item.path] || "more"];
        btn.innerHTML = `${iconSvg}<span>${item.label}</span>`;
        btn.addEventListener("click", () => {
          closeSheet();
          navigateTo(item.path);
          scheduleSync();
        });
        grid.appendChild(btn);
      }
    }

    function syncActiveTab() {
      const route = currentRoute();
      const primaryPaths = PRIMARY_ROUTES.map((r) => r.path);
      const isMoreActive =
        backdrop.classList.contains("is-open") ||
        (!primaryPaths.includes(route) && route !== "/");
      for (const btn of tabbar.querySelectorAll(".ios-tab-btn")) {
        const r = btn.dataset.route;
        if (r === "__more__") {
          btn.classList.toggle("is-active", isMoreActive);
        } else {
          btn.classList.toggle("is-active", route === r);
        }
      }
    }

    function syncBrandAndVisibility() {
      const shell = document.querySelector(".moodm-shell");
      const isImmersiveLyrics = Boolean(shell && shell.classList.contains("moodm-immersive-lyrics-shell"));
      const isStandardShell = Boolean(shell && !isImmersiveLyrics);

      tabbar.hidden = !isStandardShell;
      if (!isStandardShell) {
        backdrop.classList.remove("is-open");
      }

      if (isStandardShell) {
        const titlebar = shell.querySelector(".moodm-titlebar");
        if (titlebar && !titlebar.querySelector(".ios-brand-mark")) {
          const brand = document.createElement("button");
          brand.type = "button";
          brand.className = "ios-brand-mark";
          brand.setAttribute("aria-label", "Ir a Inicio");
          brand.textContent = "moodm.";
          brand.addEventListener("click", () => {
            closeSheet();
            navigateTo("/");
            scheduleSync();
          });
          titlebar.insertBefore(brand, titlebar.firstChild);
        }
        const artistSearch = shell.querySelector('input[aria-label="Buscar cualquier artista"]');
        if (artistSearch && artistSearch.placeholder.length > 30) {
          artistSearch.placeholder = "Buscar artista, banda…";
        }
      }

      syncActiveTab();
    }

    let rafId = 0;
    const scheduleSync = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        syncBrandAndVisibility();
      });
    };

    const obs = new MutationObserver(scheduleSync);
    obs.observe(document.getElementById("root") || document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    window.addEventListener("popstate", scheduleSync);
    window.addEventListener("hashchange", scheduleSync);
    scheduleSync();
  }

  document.addEventListener("DOMContentLoaded", () => {
    const vp = document.querySelector('meta[name="viewport"]');
    if (vp) {
      vp.content =
        "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
    }
    mountIOSChrome();
  });
})();
