// PWA del iPhone: cuenta, notificaciones Web Push, vinculación de pareja y
// envío de alertas a la pareja (Edge Function `alerta`).
// La clave publicable y la clave pública VAPID son públicas por diseño:
// el acceso lo controlan RLS y la Edge Function. No poner aquí ningún secreto:
// este archivo se publica en un repositorio público.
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
  $("sec-salir").hidden = !session;
  await refreshPareja(session);

  const sub = registration ? await registration.pushManager.getSubscription() : null;
  $("st-sub").textContent = sub ? "sí" : "no";
}

async function init() {
  if ("serviceWorker" in navigator) {
    registration = await navigator.serviceWorker.register("sw.js", { scope: "./" });
    await navigator.serviceWorker.ready;
    // iOS no siempre busca un sw.js nuevo al abrir la PWA desde la pantalla de
    // inicio: lo pedimos a mano para estrenarlo sin cerrar y reabrir la app.
    registration.update().catch((err) => log(`No se pudo buscar un sw.js nuevo: ${err.message}`));
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "push-received") log(`Push recibido: ${e.data.title ?? ""} (${(e.data.id ?? "").slice(0, 8)})`);
      // Llegó una alerta o se confirmó desde la notificación: refrescar la tarjeta
      refreshRecibida();
    });
  }
  supabase.auth.onAuthStateChange(() => refreshStatus());
  // Al volver a la PWA (p. ej. tras tocar la notificación) buscar alertas pendientes
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshRecibida();
  });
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

// --- Pareja -----------------------------------------------------------------

let esperando = null; // intervalo mientras un código espera a ser canjeado

async function refreshPareja(session) {
  if (!session) {
    $("sec-vincular").hidden = true;
    $("sec-alerta").hidden = true;
    $("sec-recibida").hidden = true;
    $("sec-historial").hidden = true;
    return;
  }
  const { data: miembros, error } = await supabase.from("couple_members").select("couple_id, user_id");
  if (error) return log(`Error al leer la pareja: ${error.message}`);
  const otro = miembros.find((m) => m.user_id !== session.user.id);
  if (otro) {
    const { data: perfil } = await supabase.from("profiles").select("display_name").eq("id", otro.user_id).maybeSingle();
    $("nombre-pareja").textContent = perfil?.display_name ?? "tu pareja";
    if (esperando) { clearInterval(esperando); esperando = null; $("codigo-box").hidden = true; }
  }
  $("sec-vincular").hidden = !!otro;
  $("sec-alerta").hidden = !otro;
  await refreshRecibida(session);
}

const ERRORES_CANJE = {
  no_autenticado: "Tu sesión caducó. Vuelve a entrar.",
  ya_tienes_pareja: "Ya tienes pareja vinculada.",
  demasiados_intentos: "Demasiados intentos fallidos. Espera una hora.",
  invitacion_no_valida: "Ese código no existe. Revísalo.",
  invitacion_caducada: "El código caducó o se sustituyó por otro. Pide uno nuevo.",
  invitacion_usada: "Ese código ya se usó.",
  invitacion_propia: "Ese es tu propio código: debe canjearlo tu pareja.",
  pareja_completa: "Esa pareja ya está completa.",
};

$("b-generar").addEventListener("click", async () => {
  const { data, error } = await supabase.rpc("create_couple_and_invite");
  if (error) return log(`Error al generar el código: ${error.message}`);
  $("codigo").textContent = `${data.slice(0, 4)} ${data.slice(4)}`;
  $("codigo-box").hidden = false;
  $("b-generar").textContent = "Generar otro código";
  log("Código generado (válido 24 h)");
  if (!esperando) esperando = setInterval(refreshStatus, 5000);
});

$("f-canjear").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("codigo-ajeno").value;
  if (code.replace(/[\s-]/g, "").length !== 8) return log("El código tiene 8 caracteres.");
  const { data, error } = await supabase.rpc("redeem_invite", { code });
  if (error) return log(`Error al canjear: ${error.message}`);
  if (!data.ok) return log(ERRORES_CANJE[data.error] ?? `No se pudo canjear (${data.error}).`);
  $("codigo-ajeno").value = "";
  log("Pareja vinculada");
  refreshStatus();
});

// --- Alerta -----------------------------------------------------------------

const TEXTO_ESTADO = {
  registrada: "Registrada",
  aceptada_proveedor: "Enviada (aún sin confirmar que llegó)",
  entregada_dispositivo: "Entregada en su teléfono",
  vista: "Vista",
  confirmada: "ESTOY AQUÍ: tu pareja respondió",
  expirada: "Expirada",
  fallida: "No se pudo enviar",
};
// Se sigue el estado hasta que la pareja pulsa «ESTOY AQUÍ» (máx. 10 min)
const FINALES = new Set(["confirmada", "expirada", "fallida"]);
const SEGUIMIENTO_MS = 10 * 60000;
const NOMBRE_TIPO = { atencion: "Atención", te_necesito: "Te necesito", llamame: "Llámame", emergencia: "EMERGENCIA" };
const ERRORES_ALERTA = {
  sin_pareja: "Aún no tienes pareja vinculada.",
  demasiado_pronto: "Espera 30 s antes de repetir la alerta.",
  destinatario_sin_suscripciones: "Tu pareja no tiene notificaciones activadas en ningún teléfono.",
  no_autenticado: "Tu sesión caducó. Vuelve a entrar.",
};
let sondeo = null;

function mostrarEstado(estado) {
  $("estado-alerta").textContent = `Última alerta: ${TEXTO_ESTADO[estado] ?? estado}`;
}

$("b-alerta").addEventListener("click", async () => {
  $("b-alerta").disabled = true;
  try {
    // El id lo genera el cliente: reintentar con el mismo id no duplica la alerta
    const id = crypto.randomUUID();
    const type = $("tipo-alerta").value;
    const message = $("mensaje-alerta").value.trim() || undefined;
    const { data, error } = await supabase.functions.invoke("alerta/send", { body: { id, type, message } });
    if (error) {
      let codigo = "";
      try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
      return log(ERRORES_ALERTA[codigo] ?? `Error al enviar la alerta ${codigo}`);
    }
    if (data.error) log(ERRORES_ALERTA[data.error] ?? data.error);
    log(`Alerta ${id.slice(0, 8)}: ${data.state} ${JSON.stringify(data.results ?? [])}`);
    $("mensaje-alerta").value = "";
    $("mensaje-cuenta").textContent = "0";
    mostrarEstado(data.state);
    if (sondeo) clearInterval(sondeo);
    if (FINALES.has(data.state)) return;
    const inicio = Date.now();
    sondeo = setInterval(async () => {
      const { data: a } = await supabase.from("alerts").select("state").eq("id", id).maybeSingle();
      if (a) {
        if ($("estado-alerta").dataset.estado !== a.state) refreshRecibida(); // refresca el historial
        $("estado-alerta").dataset.estado = a.state;
        mostrarEstado(a.state);
      }
      if ((a && FINALES.has(a.state)) || Date.now() - inicio > SEGUIMIENTO_MS) {
        clearInterval(sondeo);
        if (a) log(`Alerta ${id.slice(0, 8)}: ${a.state}`);
      }
    }, 2000);
  } finally {
    $("b-alerta").disabled = false;
  }
});

$("mensaje-alerta").addEventListener("input", () => {
  $("mensaje-cuenta").textContent = String($("mensaje-alerta").value.length);
});
$("tipo-alerta").addEventListener("change", () => {
  $("b-alerta").textContent = $("tipo-alerta").value === "emergencia" ? "Enviar EMERGENCIA" : "Enviar alerta";
});

// --- Alerta recibida: «ESTOY AQUÍ» -------------------------------------------

let recibida = null; // id de la alerta de la pareja pendiente de confirmar

async function refreshRecibida(session) {
  session ??= (await supabase.auth.getSession()).data.session;
  if (!session) { $("sec-recibida").hidden = true; return; }
  // La más reciente de la pareja, sin confirmar y sin caducar
  const { data: a, error } = await supabase.from("alerts")
    .select("id, type, message, created_at")
    .neq("sender_id", session.user.id)
    .is("confirmed_at", null)
    .neq("state", "fallida")
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return log(`Error al leer alertas: ${error.message}`);
  refreshHistorial(session);
  recibida = a?.id ?? null;
  $("sec-recibida").hidden = !a;
  if (!a) return;
  $("sec-recibida").classList.toggle("emergencia", a.type === "emergencia");
  $("recibida-titulo").textContent = `${NOMBRE_TIPO[a.type] ?? "Alerta"} de ${$("nombre-pareja").textContent || "tu pareja"}`;
  $("recibida-mensaje").textContent = a.message ?? "";
  $("recibida-mensaje").hidden = !a.message;
  $("recibida-hora").textContent = new Date(a.created_at).toLocaleTimeString();
}

// --- Historial ----------------------------------------------------------------

function fila(texto, clase) {
  const el = document.createElement("div");
  if (clase) el.className = clase;
  el.textContent = texto;
  return el;
}

async function refreshHistorial(session) {
  const { data, error } = await supabase.from("alerts")
    .select("id, sender_id, type, message, state, created_at, confirmed_at")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return log(`Error al leer el historial: ${error.message}`);
  const cont = $("historial");
  cont.replaceChildren();
  for (const h of data) {
    const enviada = h.sender_id === session.user.id;
    const div = fila("", "fila");
    div.append(fila(`${enviada ? "→ Enviada" : "← Recibida"} · ${NOMBRE_TIPO[h.type] ?? h.type} · ${new Date(h.created_at).toLocaleString()}`));
    if (h.message) div.append(fila(h.message));
    const estado = h.state === "confirmada" && !enviada ? "Respondiste ESTOY AQUÍ" : (TEXTO_ESTADO[h.state] ?? h.state);
    const tiempo = h.confirmed_at
      ? ` (a los ${Math.max(1, Math.round((Date.parse(h.confirmed_at) - Date.parse(h.created_at)) / 1000))} s)`
      : "";
    div.append(fila(estado + tiempo, "meta"));
    cont.append(div);
  }
  $("sec-historial").hidden = !data.length;
}

$("b-estoy-aqui").addEventListener("click", async () => {
  if (!recibida) return;
  $("b-estoy-aqui").disabled = true;
  try {
    // Por la Edge Function: así quien envió recibe el aviso «<nombre> está aquí»
    const { error } = await supabase.functions.invoke("alerta/confirm", { body: { id: recibida } });
    if (error) {
      let codigo = "";
      try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
      return log(codigo === "alerta_cerrada" ? "Esa alerta ya caducó." : `No se pudo confirmar ${codigo}`);
    }
    log(`ESTOY AQUÍ enviado (${recibida.slice(0, 8)})`);
    await refreshRecibida();
  } finally {
    $("b-estoy-aqui").disabled = false;
  }
});

init().catch((e) => log(`Error al iniciar: ${e.message ?? e}`));
