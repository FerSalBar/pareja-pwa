// Service worker de la PWA.
// Muestra la notificación y avisa al servidor de que llegó al dispositivo
// (acuse "delivered") y de que el usuario la abrió ("opened").
// - Alertas reales (alert_id + ack firmado por el servidor): /alerta/ack.
//   Botón «ESTOY AQUÍ» (kind "confirmed"): solo donde el navegador admite
//   acciones en las notificaciones; iOS no las muestra y ahí se confirma al
//   abrir la PWA, con el botón de la tarjeta de alerta.
// - Pruebas antiguas de webpush-poc (probe): /webpush-poc/ack.
// - Estado de la pareja (kind "estado"): siempre con el tag "estado", así
//   sustituye a la notificación de estado anterior en vez de apilarse; sin
//   sonido (silent) y sin acuse. Solo las alertas aparecen como nuevas.
// - Foto de la pareja (kind "foto"): notificación con sonido, una por foto
//   (tag "foto-<id>"), sin acuse; al tocarla se abre la galería.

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
  if (data.kind === "estado") {
    event.waitUntil(Promise.all([
      // iOS exige mostrar una notificación por cada push recibido
      self.registration.showNotification(data.title || "Estado", {
        body: data.body || "",
        tag: "estado",
        icon: "icon-192.png",
        data,
        silent: true,
        renotify: false,
      }),
      self.clients.matchAll({ type: "window" }).then((cs) =>
        cs.forEach((c) => c.postMessage({ type: "estado-recibido" }))),
    ]));
    return;
  }

  // Foto de la pareja: notificación con sonido (no silent), una por foto, sin acuse
  if (data.kind === "foto") {
    event.waitUntil(Promise.all([
      self.registration.showNotification(data.title || "Foto nueva", {
        body: data.body || "",
        tag: `foto-${data.photo_id}`,
        icon: "icon-192.png",
        data,
      }),
      self.clients.matchAll({ type: "window" }).then((cs) =>
        cs.forEach((c) => c.postMessage({ type: "foto-recibida" }))),
    ]));
    return;
  }

  // Los reintentos de una alerta llevan el mismo tag: sustituyen a la anterior
  const id = data.alert_id || data.probe || (data.ref_alert && `aviso-${data.ref_alert}`);

  event.waitUntil(Promise.all([
    // iOS exige mostrar una notificación por cada push recibido.
    self.registration.showNotification(data.title || "Aviso", {
      body: data.body || "",
      tag: id,
      icon: "icon-192.png",
      data,
      requireInteraction: data.type === "emergencia",
      // Que un reintento o la repetición de EMERGENCIA vuelva a sonar
      renotify: !!data.retry,
      actions: data.alert_id ? [{ action: "estoy_aqui", title: "ESTOY AQUÍ" }] : [],
    }),
    ack(data, "delivered"),
    self.clients.matchAll({ type: "window" }).then((cs) =>
      cs.forEach((c) => c.postMessage({ type: "push-received", id, title: data.title }))),
  ]));
});

self.addEventListener("notificationclick", (event) => {
  // La de estado se queda en el centro de notificaciones: solo abre la PWA
  if (event.notification.data?.kind === "estado") {
    event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) =>
      cs.length ? cs[0].focus() : self.clients.openWindow("./")));
    return;
  }
  event.notification.close();
  // Foto: abrir la PWA en la galería
  if (event.notification.data?.kind === "foto") {
    event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
      if (!cs.length) return self.clients.openWindow("./#fotos");
      cs[0].postMessage({ type: "foto-recibida" });
      return cs[0].focus();
    }));
    return;
  }
  if (event.action === "estoy_aqui") {
    event.waitUntil(ack(event.notification.data, "confirmed").then(() =>
      self.clients.matchAll({ type: "window" }).then((cs) =>
        cs.forEach((c) => c.postMessage({ type: "alerta-confirmada" })))));
    return;
  }
  event.waitUntil(Promise.all([
    ack(event.notification.data, "opened"),
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) =>
      cs.length ? cs[0].focus() : self.clients.openWindow("./")),
  ]));
});
