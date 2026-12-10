// Prueba de concepto de Web Push para la PWA del iPhone (Fase 3).
// La clave publicable y la clave pública VAPID son públicas por diseño:
// el acceso lo controlan RLS y la Edge Function.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = "https://fkuiiwlsphsdxhqegkxl.supabase.co";
const SUPABASE_KEY = "sb_publishable_fhco4-BBKjMe3t_YYZdC9g_FPbSriCx";
const VAPID_PUBLIC_KEY =
  "BNHYtiOA7YH3u6Cra9xiPGDiIAg1nsdtFHLxbrHXYYW_M_SwKqIojxonlgudsXZJnKuy38hV8G61vVYVZvv_0hU";

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);

function log(msg) {
  const t = new Date().toLocaleTimeString("es-MX");
  $("log").textContent = `[${t}] ${msg}\n` + $("log").textContent;
}

function b64urlToBytes(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const isStandalone =
  window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

let registration = null;

async function refreshStatus() {
  $("st-standalone").textContent = isStandalone ? "sí" : "no (abierta en el navegador)";
  $("st-push").textContent = pushSupported ? "sí" : "no";
  $("st-perm").textContent = "Notification" in window ? Notification.permission : "—";
  $("hint-install").hidden = isStandalone;

  const { data: { session } } = await supabase.auth.getSession();
  $("st-user").textContent = session ? session.user.email : "sin sesión";
  $("sec-auth").hidden = !!session;
  $("sec-push").hidden = !session;

  const sub = registration ? await registration.pushManager.getSubscription() : null;
  $("st-sub").textContent = sub ? "sí" : "no";
}

async function init() {
  if ("serviceWorker" in navigator) {
    registration = await navigator.serviceWorker.register("sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "push-received") log(`Push recibido en el service worker (probe ${e.data.probe})`);
    });
  }
  supabase.auth.onAuthStateChange(() => refreshStatus());
  await refreshStatus();
}

// --- Cuenta -----------------------------------------------------------------

$("f-auth").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { error } = await supabase.auth.signInWithPassword({
    email: $("email").value.trim(),
    password: $("password").value,
  });
  log(error ? `Error al entrar: ${error.message}` : "Sesión iniciada");
});

$("b-signup").addEventListener("click", async () => {
  if (!$("f-auth").reportValidity()) return;
  const { data, error } = await supabase.auth.signUp({
    email: $("email").value.trim(),
    password: $("password").value,
    options: { emailRedirectTo: location.origin + location.pathname },
  });
  if (error) return log(`Error al crear cuenta: ${error.message}`);
  log(data.session
    ? "Cuenta creada y sesión iniciada"
    : "Cuenta creada. Confirma el correo y luego pulsa Entrar.");
});

$("b-logout").addEventListener("click", async () => {
  await supabase.auth.signOut();
  log("Sesión cerrada");
});

// --- Push -------------------------------------------------------------------

$("b-subscribe").addEventListener("click", async () => {
  try {
    if (!pushSupported) return log("Este navegador no ofrece Web Push (¿está instalada en la pantalla de inicio?)");
    // En iOS el permiso solo se puede pedir dentro de un gesto del usuario.
    const perm = await Notification.requestPermission();
    log(`Permiso: ${perm}`);
    if (perm !== "granted") return refreshStatus();

    let sub = await registration.pushManager.getSubscription();
    if (!sub) {
      sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64urlToBytes(VAPID_PUBLIC_KEY),
      });
    }
    const { endpoint, keys } = sub.toJSON();
    const { error } = await supabase.rpc("register_push_subscription", {
      p_platform: "web_push",
      p_token: endpoint,
      p_keys: keys,
    });
    log(error
      ? `Error al registrar la suscripción: ${error.message}`
      : `Suscripción registrada (${new URL(endpoint).host})`);
  } catch (err) {
    log(`Error al suscribir: ${err.message ?? err}`);
  }
  refreshStatus();
});

async function send(delay_s) {
  const { data, error } = await supabase.functions.invoke("webpush-poc/send", { body: { delay_s } });
  if (error) {
    let detail = error.message;
    try { detail = JSON.stringify(await error.context.json()); } catch { /* sin cuerpo */ }
    return log(`Error al enviar: ${detail}`);
  }
  log(delay_s
    ? `Programado en ${data.scheduled_in_s} s (probe ${data.probe}). Cierra la app ahora.`
    : `Enviado (probe ${data.probe}): ${JSON.stringify(data.results)}`);
}

$("b-send-now").addEventListener("click", () => send(0));
$("b-send-later").addEventListener("click", () => send(20));

init().catch((e) => log(`Error al iniciar: ${e.message ?? e}`));
