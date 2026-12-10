// Service worker de la prueba de Web Push.
// Muestra la notificación y avisa al servidor de que llegó al dispositivo
// (acuse "delivered") y de que el usuario la abrió ("opened").

const ACK_URL = "https://fkuiiwlsphsdxhqegkxl.supabase.co/functions/v1/webpush-poc/ack";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function ack(probe, kind) {
  if (!probe) return Promise.resolve();
  return fetch(ACK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ probe, kind }),
  }).catch(() => {});
}

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data.json();
  } catch {
    data = { title: "Aviso", body: event.data ? event.data.text() : "" };
  }

  event.waitUntil(Promise.all([
    // iOS exige mostrar una notificación por cada push recibido.
    self.registration.showNotification(data.title || "Aviso", {
      body: data.body || "",
      tag: data.probe,
      icon: "icon-192.png",
      data,
    }),
    ack(data.probe, "delivered"),
    self.clients.matchAll({ type: "window" }).then((cs) =>
      cs.forEach((c) => c.postMessage({ type: "push-received", probe: data.probe }))),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const probe = event.notification.data?.probe;
  event.waitUntil(Promise.all([
    ack(probe, "opened"),
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) =>
      cs.length ? cs[0].focus() : self.clients.openWindow("./")),
  ]));
});
