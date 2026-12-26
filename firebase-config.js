// ============================================================
//  LSPD Center — конфиг Firebase
// ============================================================
export const firebaseConfig = {
  apiKey: "AIzaSyAJWi7KVPG6_PARzbzDQLbQOcFBzdoCHqY",
  authDomain: "lspd-center.firebaseapp.com",
  projectId: "lspd-center",
  storageBucket: "lspd-center.firebasestorage.app",
  messagingSenderId: "142213397870",
  appId: "1:142213397870:web:8d6cdc6c3d6195aa60957f",

  // ===== Обход блокировки googleapis.com и workers.dev (Vercel Edge-прокси) =====
  // Основной режим: запросы Firebase и логов идут через Edge-функции папки /api
  // (api/firebase.js, api/logs.js) на домене Vercel — сайт работает из РФ без VPN.
  useVercelProxy: true,
  // Домен проекта Vercel с функциями /api. На самом домене пути относительные (/api/...),
  // с других хостов (github.io, localhost) — абсолютные https://lspdc.vercel.app/api/...
  vercelApiBase: "https://lspdc.vercel.app",
  // Запасной прокси на workers.dev — используется автоматически только при сбое Vercel
  // (и как запасной источник логов). Основным по умолчанию является /api/... на Vercel.
  proxyFallbackUrl: "https://evolve-logs.sstecno51.workers.dev",
  // Старый режим: адрес Cloudflare Worker-прокси полного формата. Не нужен при
  // useVercelProxy: true — оставлен для ручного отката (README.md «Работа без VPN»).
  proxyUrl: "",
  // Принудительный long polling для Firestore (помогает, если через прокси
  // нестабильно работает обновление данных в реальном времени).
  proxyForceLongPolling: false,
};
