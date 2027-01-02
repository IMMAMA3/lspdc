/* ============================================================
   LSPD Center — Zero-Flash Hydration конфигуратора сайта
   ============================================================
   Классический (НЕ module) скрипт для <head>: выполняется ДО
   первой отрисовки и применяет site_config из localStorage.

   Источники конфигурации по приоритету:
     1) window.__LSPD_SITE_SERVER_CONFIG__ — конфиг, вставленный
        сервером (Vercel Edge Middleware) в первый HTML-ответ;
     2) localStorage["lspdc_site_config_v1"] — кэш прошлого визита;
     3) /api/db → siteConfigGet — фоновая сеть (первый визит).
   ============================================================ */
(function (window, document) {
  "use strict";

  var CACHE_KEY = "lspdc_site_config_v1";
  var CACHE_AT_KEY = "lspdc_site_config_at_v1";
  var DEFAULT_ACCENT = "#3B82F6";
  var BOOT_TIMEOUT_MS = 2500;

  /* Полный набор дефолтов: старый кэш/БД без новых полей не должен ломать UI */
  var DEFAULTS = {
    theme: { accent: DEFAULT_ACCENT, preset: "lspd" },
    background: { style: "graphite" },
    particles: "off",
    ticker: { enabled: false, color: "blue", text: "" },
    lockdown: false,
    motion: "default",
    brand: { logo: "LSPD Center", subtitle: "Evolve RP · Saint-Louis", terminal: "LSPD OS" },
    sounds: { enabled: false, click: true, notify: true, login: true, volume: 65 },
    serverInfo: { enabled: false, ip: "", sheriff: "", curator: "", commander: "", forum: "", discord: "" },
    maintenance: { enabled: false, reason: "", until: "", allowCurator: true },
    geometry: { secondary: "#8B5CF6", radius: 12, borderIntensity: 10, density: "normal", fontScale: 100, navbar: "sticky" },
    interactive: { cursorSpotlight: false, scanlines: false, easterEgg: true },
    countdown: { title: "", until: "" },
    poll: { question: "", options: [] },
    recruit: { academyOpen: true, contractOpen: true, minLvlAcademy: 1, minLvlContract: 1, cooldownMin: 15 },
    social: { url: "", label: "" },
    staff: { mvp: "" },
    payout: { baseExam: 0, multiplier: 1, strictProof: false },
    notify: { pushToasts: true },
    security: { watermark: false },
    config: { version: 1 },
  };

  /** Глубокий мерж загруженного конфига с дефолтами (вложенные объекты). */
  function deepMerge(base, loaded) {
    var out = {};
    var key;
    for (key in base) if (Object.prototype.hasOwnProperty.call(base, key)) out[key] = base[key];
    if (!isObject(loaded)) return out;
    for (key in loaded) {
      if (!Object.prototype.hasOwnProperty.call(loaded, key)) continue;
      var value = loaded[key];
      out[key] = isObject(base[key]) && isObject(value) ? deepMerge(base[key], value) : value;
    }
    return out;
  }

  var root = document.documentElement;
  var listeners = [];
  var state = {
    config: null,
    source: "none",
    ready: null,
    hydrateRequested: false,
    revealed: false,
    timer: null,
  };

  var isObject = function (value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  };
  var hexOf = function (value, fallback) {
    var text = String(value == null ? "" : value).trim().toUpperCase();
    return /^#[0-9A-F]{6}$/.test(text) ? text : fallback;
  };
  var rgbOf = function (hex) {
    var num = parseInt(hexOf(hex, DEFAULT_ACCENT).slice(1), 16);
    return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
  };
  var shade = function (hex, amount) {
    var rgb = rgbOf(hex);
    var mix = function (channel) {
      var target = amount < 0 ? 0 : 255;
      var value = Math.round(channel + (target - channel) * Math.abs(amount));
      return Math.max(0, Math.min(255, value));
    };
    var to2 = function (value) {
      return value.toString(16).padStart(2, "0").toUpperCase();
    };
    return "#" + to2(mix(rgb.r)) + to2(mix(rgb.g)) + to2(mix(rgb.b));
  };
  var contrastInk = function (rgb) {
    var lum = (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b) / 255;
    return lum > 0.62 ? "#0B1220" : "#FFFFFF";
  };

  /** Применяет только то, что доступно до парсинга <body>: CSS-переменные и data-атрибуты. */
  function apply(raw) {
    if (!isObject(raw)) return;
    var config = deepMerge(DEFAULTS, raw);   // новые поля всегда существуют
    var theme = isObject(config.theme) ? config.theme : {};
    var accent = hexOf(theme.accent, DEFAULT_ACCENT);
    var rgb = rgbOf(accent);
    root.style.setProperty("--accent-color", accent);
    root.style.setProperty("--accent-strong", shade(accent, -0.24));
    root.style.setProperty("--accent-light", shade(accent, 0.3));
    root.style.setProperty("--accent-soft", "rgba(" + rgb.r + "," + rgb.g + "," + rgb.b + ",0.16)");
    root.style.setProperty("--accent-line", "rgba(" + rgb.r + "," + rgb.g + "," + rgb.b + ",0.45)");
    root.style.setProperty("--accent-glow", "rgba(" + rgb.r + "," + rgb.g + "," + rgb.b + ",0.30)");
    root.style.setProperty("--accent-ink", contrastInk(rgb));
    root.style.setProperty("--accent-rgb", rgb.r + "," + rgb.g + "," + rgb.b);

    var bg = isObject(config.background) ? config.background.style : "";
    root.setAttribute("data-bg", bg || "graphite");
    root.setAttribute("data-motion", config.motion || "default");

    if (config.lockdown) root.setAttribute("data-lockdown", "1");
    else root.removeAttribute("data-lockdown");

    state.config = config;
  }

  function readCache() {
    try {
      var raw = window.localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return isObject(parsed) ? parsed : null;
    } catch (error) {
      return null;
    }
  }

  function writeCache(config) {
    if (!isObject(config)) return;
    try {
      var text = JSON.stringify(config);
      if (window.localStorage.getItem(CACHE_KEY) === text) return;
      window.localStorage.setItem(CACHE_KEY, text);
      window.localStorage.setItem(CACHE_AT_KEY, String(Date.now()));
    } catch (error) {
      /* приватный режим / переполнение — не критично */
    }
  }

  function emit() {
    if (!state.config) return;
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](state.config);
      } catch (error) {
        /* один подписчик не должен ломать остальные */
      }
    }
    try {
      document.dispatchEvent(new CustomEvent("lspd:site-config", { detail: state.config }));
    } catch (error) {
      /* CustomEvent недоступен — подписчики получили данные напрямую */
    }
  }

  function hold(mode) {
    /* Больше не скрываем страницу: экран LSPD OS // SYNC не блокирует рендер.
       Конфиг применяется фоном через CSS-переменные без чёрного экрана. */
    state.held = !!mode;
  }

  function reveal() {
    state.revealed = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    root.removeAttribute("data-site-boot");
  }

  function hydrate() {
    state.hydrateRequested = true;
    reveal();               // экран LSPD OS // SYNC снимается всегда
  }

  /** /api/db на Vercel; с github.io/localhost — абсолютный домен проекта. */
  function apiDbUrl() {
    try {
      var base = String(window.__LSPD_API_BASE__ || "").replace(/\/+$/, "");
      if (base) return base + "/api/db";
      var origin = window.location && window.location.origin;
      return origin === "https://lspdc.vercel.app" ? "/api/db" : "https://lspdc.vercel.app/api/db";
    } catch (error) {
      return "/api/db";
    }
  }

  function fetchConfig() {
    try {
      return window
        .fetch(apiDbUrl(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ op: "siteConfigGet" }),
          cache: "no-store",
          credentials: "same-origin",
        })
        .then(function (response) {
          return response.json();
        })
        .then(function (json) {
          return json && json.ok && json.data && isObject(json.data.config) ? json.data.config : null;
        })
        .catch(function () {
          return null;
        });
    } catch (error) {
      return Promise.resolve(null);
    }
  }

  var serverConfig = isObject(window.__LSPD_SITE_SERVER_CONFIG__) ? window.__LSPD_SITE_SERVER_CONFIG__ : null;
  var cachedConfig = readCache();
  var initial = serverConfig || cachedConfig;
  var initialSource = serverConfig ? "server" : cachedConfig ? "cache" : "none";

  if (initial) {
    apply(initial);
    state.source = initialSource;
    writeCache(initial);
    if (initialSource === "server") hold("hydrating"); // ждём hydrate() от app.js/landing.js
  } else {
    hold("pending"); // стандартный дизайн не показываем ни кадра
  }

  // Страховка: даже если модуль страницы не загрузился или запрос завис,
  // прелоадер снимается не позже 2.5 секунды (интерфейс — с дефолтами).
  state.timer = window.setTimeout(function () {
    reveal();
  }, BOOT_TIMEOUT_MS);

  // Если конфиг пришёл с сервера (SSR-инъекция) — сеть не нужна: он самый свежий.
  if (serverConfig) {
    state.ready = Promise.resolve(state.config || serverConfig);
  } else {
    try {
      state.ready = fetchConfig()
        .then(function (remote) {
          if (remote) {
            apply(remote);
            state.source = "network";
            writeCache(state.config);
            emit();
          }
          return state.config;
        })
        .catch(function (error) {
          console.error("[site-bootstrap]", error);
          return state.config;
        })
        .then(function (config) {
          if (state.hydrateRequested) reveal();
          return config;
        });
    } catch (error) {
      console.error("[site-bootstrap]", error);
      state.ready = Promise.resolve(state.config);
      reveal();
    }
  }

  function subscribe(listener) {
    if (typeof listener !== "function") return function () {};
    listeners.push(listener);
    if (state.config) {
      try {
        listener(state.config);
      } catch (error) {
        /* подписчик сам отвечает за свои ошибки */
      }
    }
    return function () {
      var index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  /**
   * Тихо применяет конфиг и обновляет localStorage.
   * silent=true не дёргает подписчиков (вызывающий уже применил всё сам).
   */
  function saveLocal(config, silent) {
    if (!isObject(config)) return;
    apply(config);
    writeCache(config);
    if (!silent) emit();
  }

  window.LSPD_SITE = {
    key: CACHE_KEY,
    get config() {
      return state.config;
    },
    get source() {
      return state.source;
    },
    ready: state.ready,
    hydrate: hydrate,
    subscribe: subscribe,
    saveLocal: saveLocal,
    refresh: function () {
      return fetchConfig().then(function (remote) {
        if (remote) {
          apply(remote);
          state.source = "network";
          writeCache(remote);
          emit();
        }
        return state.config;
      });
    },
  };

  // Другая вкладка сохранила настройки — применяем без перезагрузки.
  window.addEventListener("storage", function (event) {
    if (!event || event.key !== CACHE_KEY) return;
    var config = readCache();
    if (!config) return;
    apply(config);
    state.source = "cache";
    emit();
  });
})(window, document);
