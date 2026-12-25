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
    if (fallbackUser?.id) return fallbackUser;
    const sess = await call("/api/auth/get-session", { token });
    return sess.ok && sess.data?.user?.id ? sess.data.user : fallbackUser || null;
  }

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
        if (r.status === 401) await native({ op: "setToken", value: "" });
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
    moodmMesh: mesh,
    moodmLyrics: lyrics,
    onOAuthCompleted: (cb) => {
      if (typeof cb !== "function") return () => {};
      oauthListeners.add(cb);
      return () => oauthListeners.delete(cb);
    },
    getAppVersion: async () => "15.13.11",
    vaultListTracks: async () => [],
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

  // Lock down pinch-zoom and double-tap zoom so it feels 100% like a native iOS app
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

  document.addEventListener("DOMContentLoaded", () => {
    const vp = document.querySelector('meta[name="viewport"]');
    if (vp) {
      vp.content =
        "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover";
    }
    const s = document.createElement("style");
    s.textContent = `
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
        background: #080c10;
      }
      #root {
        position: fixed !important;
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
        overscroll-behavior: none !important;
      }
      #root > main {
        height: 100% !important;
        width: 100% !important;
        overflow-y: auto !important;
        overflow-x: hidden !important;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior: contain !important;
        padding-top: env(safe-area-inset-top) !important;
        padding-bottom: env(safe-area-inset-bottom) !important;
      }
      button, a, [role=button] {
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
      .moodm-window-controls {
        display: none !important;
      }
      .moodm-shell {
        position: fixed !important;
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
        overscroll-behavior: none !important;
      }
      .moodm-workspace {
        width: 100% !important;
        height: 100% !important;
        overflow: hidden !important;
      }
      .moodm-workspace-scroll {
        overflow-y: auto !important;
        overflow-x: hidden !important;
        -webkit-overflow-scrolling: touch;
        overscroll-behavior: contain !important;
        padding-bottom: calc(140px + env(safe-area-inset-bottom)) !important;
      }
      .moodm-titlebar {
        padding-top: env(safe-area-inset-top) !important;
        height: auto !important;
        min-height: calc(44px + env(safe-area-inset-top));
      }
      @media (max-width: 720px) {
        .moodm-sidebar-rail {
          position: fixed !important;
          inset: auto 0 0 0 !important;
          width: 100% !important;
          height: auto !important;
          flex-direction: row !important;
          z-index: 60;
          padding: 4px 4px env(safe-area-inset-bottom) !important;
          background: rgba(11, 12, 14, 0.96) !important;
          backdrop-filter: blur(20px);
          border-top: 1px solid rgba(255, 255, 255, 0.08);
        }
        .moodm-rail-nav {
          flex-direction: row !important;
          overflow-x: auto !important;
          overflow-y: hidden !important;
          -webkit-overflow-scrolling: touch;
          overscroll-behavior-x: contain;
          width: 100%;
        }
        .moodm-rail-btn {
          flex: 0 0 auto;
          min-width: 56px;
          min-height: 48px;
        }
        .moodm-rail-brand, .moodm-rail-toggle-btn, .moodm-rail-tooltip {
          display: none !important;
        }
        .moodm-rail-bottom {
          flex-direction: row !important;
          margin: 0 !important;
        }
        .moodm-player-dock {
          bottom: calc(58px + env(safe-area-inset-bottom)) !important;
          left: 6px !important;
          right: 6px !important;
          width: auto !important;
        }
      }
    `;
    document.head.appendChild(s);
  });
})();
