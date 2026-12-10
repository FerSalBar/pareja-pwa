// Service worker de la PWA.
// Muestra la notificación y avisa al servidor de que llegó al dispositivo
// (acuse "delivered") y de que el usuario la abrió ("opened").
// - Alertas reales (alert_id + ack firmado por el servidor): /alerta/ack.
// - Pruebas antiguas de webpush-poc (probe): /webpush-poc/ack.

const FUNCIONES = "https://fkuiiwlsphsdxhqegkxl.supabase.co/functions/v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function ack(data, kind) {
  if (data?.alert_id && data?.ack) {
    return fetch(`${FUNCIONES}/alerta/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: data.alert_id, ack: data.ack, kind, app_state: "service_worker", platform: "web_push",
      }),
    }).catch(() => {});
  }
  if (data?.probe) {
    return fetch(`${FUNCIONES}/webpush-poc/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ probe: data.probe, kind }),
    }).catch(() => {});
  }
  return Promise.resolve();
}

self.addEventListener("push", (event) => {
  let data;
  try {
    data = event.data.json();
  } catch {
    data = { title: "Aviso", body: event.data ? event.data.text() : "" };
  }
  const id = data.alert_id || data.probe;

  event.waitUntil(Promise.all([
    // iOS exige mostrar una notificación por cada push recibido.
    self.registration.showNotification(data.title || "Aviso", {
      body: data.body || "",
      tag: id,
      icon: "icon-192.png",
      data,
    }),
    ack(data, "delivered"),
    self.clients.matchAll({ type: "window" }).then((cs) =>
      cs.forEach((c) => c.postMessage({ type: "push-received", id, title: data.title }))),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(Promise.all([
    ack(event.notification.data, "opened"),
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) =>
      cs.length ? cs[0].focus() : self.clients.openWindow("./")),
  ]));
});
