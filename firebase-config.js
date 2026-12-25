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

  // ===== Обход блокировки googleapis.com (работа без VPN) =====
  // Адрес вашего Cloudflare Worker-прокси, например:
  //   proxyUrl: "https://lspd-proxy.ваш-поддомен.workers.dev",
  // Пустая строка = прокси выключен (запросы идут напрямую в Firebase).
  // Инструкция по деплою воркера — README.md, раздел «Работа без VPN».
  proxyUrl: "",
  // Принудительный long polling для Firestore (помогает, если через прокси
  // нестабильно работает обновление данных в реальном времени).
  proxyForceLongPolling: false,
};
