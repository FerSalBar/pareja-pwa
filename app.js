// PWA del iPhone: cuenta, notificaciones Web Push, vinculación de pareja,
// estados y envío de alertas a la pareja (Edge Function `alerta`).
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
      if (e.data?.type === "estado-recibido") return refreshEstados();
      if (e.data?.type === "foto-recibida") return refreshFotos();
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
  await dejarDeCompartir(true); // mientras aún hay sesión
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
    $("sec-estado-pareja").hidden = true;
    $("sec-mi-estado").hidden = true;
    $("sec-distancia").hidden = true;
    pararEstados();
    pararDistancia();
    pararFotos();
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
  $("sec-estado-pareja").hidden = !otro;
  $("sec-mi-estado").hidden = !otro;
  $("sec-distancia").hidden = !otro;
  if (otro) {
    pareja = { userId: session.user.id, coupleId: otro.couple_id, otroId: otro.user_id };
    $("estado-nombre").textContent = $("nombre-pareja").textContent;
    iniciarEstados();
    iniciarDistancia();
    iniciarFotos({ userId: session.user.id, coupleId: otro.couple_id, nombre: $("nombre-pareja").textContent });
  } else {
    pararFotos();
  }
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
    refreshDistancia(true); // la distancia, al día para quien recibe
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

// --- Estados -----------------------------------------------------------------
// Catálogo duplicado de la app (apps/mobile/src/lib/estados.ts): si cambia
// allí, cambiarlo también aquí. Las opciones personalizadas (status_options)
// son de la pareja: las dos personas las ven, crean y borran.

const ACTIVIDADES = [
  ["💼", "Trabajando"], ["📚", "Estudiando"], ["🏋️", "En el gym"], ["🍽️", "Comiendo"],
  ["🍳", "Cocinando"], ["🚗", "En camino"], ["🏠", "En casa"], ["😴", "Durmiendo"],
  ["🛋️", "Descansando"], ["🛒", "De compras"], ["👯", "Con amigos"], ["📺", "Viendo una serie"],
].map(([emoji, label]) => ({ emoji, label }));
const EMOCIONES = [
  ["😊", "Feliz"], ["🥰", "Con amor"], ["🥱", "Con sueño"], ["😣", "Con estrés"], ["😢", "Triste"],
  ["🤩", "Con emoción"], ["😌", "En calma"], ["😠", "Con enojo"], ["😐", "Con aburrimiento"], ["😋", "Con hambre"],
].map(([emoji, label]) => ({ emoji, label }));
const DURACIONES = [[0, "Sin límite"], [30, "30 min"], [60, "1 h"], [120, "2 h"], [240, "4 h"], [480, "8 h"]];
const ERRORES_ESTADO = {
  sin_pareja: "Aún no tienes pareja vinculada.",
  estado_vacio: "Elige una actividad, una emoción o escribe algo.",
  texto_largo: "El texto admite hasta 80 caracteres.",
  duracion_invalida: "Duración no válida.",
  no_autenticado: "Tu sesión caducó. Vuelve a entrar.",
};
const COLUMNAS_ESTADO = "id, user_id, text, activity, activity_emoji, emotion, emotion_emoji, expires_at, updated_at, deleted_at";

let pareja = null; // { userId, coupleId, otroId }
let canalEstados = null;
let relojEstados = null;
let opcionesPersonales = [];
const eleccion = { actividad: null, emocion: null, minutos: 0 };

const horaCorta = (iso) => new Date(iso).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" });
const vigente = (e) => e && !e.deleted_at && (!e.expires_at || Date.parse(e.expires_at) > Date.now());
const resumen = (e) => [
  e.activity ? `${e.activity_emoji ?? ""} ${e.activity}`.trim() : null,
  e.emotion ? `${e.emotion_emoji ?? ""} ${e.emotion}`.trim() : null,
].filter(Boolean).join(" · ");

function haceCuanto(iso) {
  const min = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (min < 1) return "ahora";
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `hace ${h} h` : `hace ${Math.floor(h / 24)} d`;
}
const detalle = (e) => `${haceCuanto(e.updated_at)} · desde ${horaCorta(e.updated_at)}${e.expires_at ? ` · hasta ${horaCorta(e.expires_at)}` : ""}`;

function pintarEstado(prefijo, e, conDetalleVacio) {
  const ok = vigente(e);
  const res = ok ? resumen(e) : "";
  $(`${prefijo}-resumen`).textContent = res;
  $(`${prefijo}-resumen`).hidden = !res;
  $(`${prefijo}-texto`).textContent = ok ? (e.text ?? "") : "";
  $(`${prefijo}-texto`).hidden = !(ok && e.text);
  $(`${prefijo}-detalle`).textContent = ok ? detalle(e) : conDetalleVacio;
  return ok;
}

// Al publicar, el estado anterior se borra en la misma transacción y las dos
// filas quedan con el mismo updated_at: se desempata por created_at.
async function ultimoEstado(userId) {
  const { data } = await supabase.from("statuses").select(COLUMNAS_ESTADO)
    .eq("user_id", userId).order("updated_at", { ascending: false })
    .order("created_at", { ascending: false }).limit(1).maybeSingle();
  return data;
}

let estadosCache = { mio: null, suyo: null };

function pintarEstados() {
  pintarEstado("estado-pareja", estadosCache.suyo, "Sin estado");
  const tengo = pintarEstado("mi-estado", estadosCache.mio, "");
  $("mi-estado-actual").hidden = !tengo;
  $("b-publicar-estado").textContent = tengo ? "Cambiar mi estado" : "Publicar estado";
}

async function refreshEstados() {
  if (!pareja) return;
  const [mio, suyo, opciones] = await Promise.all([
    ultimoEstado(pareja.userId),
    ultimoEstado(pareja.otroId),
    supabase.from("status_options").select("id, kind, emoji, label").order("created_at"),
  ]);
  estadosCache = { mio, suyo };
  opcionesPersonales = opciones.data ?? [];
  pintarEstados();
  pintarChips();
}

function chip(texto, activo, onClick, onBorrar) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chip" + (activo ? " activo" : "");
  b.textContent = texto;
  b.addEventListener("click", onClick);
  if (onBorrar) {
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "✕";
    x.setAttribute("aria-label", "Borrar");
    x.addEventListener("click", (ev) => { ev.stopPropagation(); onBorrar(); });
    b.append(x);
  }
  return b;
}

function pintarChips() {
  for (const [kind, catalogo] of [["actividad", ACTIVIDADES], ["emocion", EMOCIONES]]) {
    const cont = $(`chips-${kind}`);
    cont.replaceChildren();
    const todas = [...catalogo, ...opcionesPersonales.filter((o) => o.kind === kind)];
    for (const o of todas) {
      const activo = eleccion[kind]?.label === o.label;
      cont.append(chip(`${o.emoji} ${o.label}`, activo,
        () => { eleccion[kind] = activo ? null : o; pintarChips(); },
        o.id ? () => borrarOpcion(o) : null));
    }
    cont.append(chip("+ Nueva", false, () => {
      $(`nueva-${kind}`).hidden = false;
      $(`nueva-${kind}`).querySelector("input").focus();
    }));
  }
  $("hint-personal").hidden = !opcionesPersonales.length;
  const dur = $("chips-duracion");
  dur.replaceChildren();
  for (const [min, texto] of DURACIONES) {
    dur.append(chip(texto, eleccion.minutos === min, () => { eleccion.minutos = min; pintarChips(); }));
  }
}

async function borrarOpcion(o) {
  if (!confirm(`¿Borrar «${o.emoji} ${o.label}»? También desaparece para tu pareja.`)) return;
  const { error } = await supabase.from("status_options").delete().eq("id", o.id);
  if (error) return log(`No se pudo borrar: ${error.message}`);
  for (const k of ["actividad", "emocion"]) if (eleccion[k]?.label === o.label) eleccion[k] = null;
  refreshEstados();
}

for (const kind of ["actividad", "emocion"]) {
  const fila = $(`nueva-${kind}`);
  const [emojiIn, labelIn] = fila.querySelectorAll("input");
  const guardar = async () => {
    const emoji = emojiIn.value.trim();
    const label = labelIn.value.trim();
    if (!emoji || !label) return log("Escribe un emoji y un nombre.");
    const { error } = await supabase.from("status_options")
      .insert({ couple_id: pareja.coupleId, created_by: pareja.userId, kind, emoji, label });
    if (error) {
      return log(error.code === "23505" ? "Ya existe una opción con ese nombre."
        : error.message.includes("demasiadas_opciones") ? "Ya tienen 40 de ese tipo: borra alguna."
        : `No se pudo crear: ${error.message}`);
    }
    emojiIn.value = "";
    labelIn.value = "";
    fila.hidden = true;
    eleccion[kind] = { emoji, label };
    refreshEstados();
  };
  fila.querySelector("button").addEventListener("click", guardar);
  labelIn.addEventListener("keydown", (e) => { if (e.key === "Enter") guardar(); });
}

async function llamarEstado(body) {
  const { data, error } = await supabase.functions.invoke("alerta/estado", { body });
  if (error) {
    let codigo = "";
    try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
    throw new Error(ERRORES_ESTADO[codigo] ?? `No se pudo guardar el estado ${codigo}`);
  }
  if (data?.error) throw new Error(ERRORES_ESTADO[data.error] ?? data.error);
  return data;
}

$("b-publicar-estado").addEventListener("click", async () => {
  $("b-publicar-estado").disabled = true;
  try {
    const r = await llamarEstado({
      text: $("texto-estado").value.trim() || undefined,
      activity: eleccion.actividad?.label,
      activity_emoji: eleccion.actividad?.emoji,
      emotion: eleccion.emocion?.label,
      emotion_emoji: eleccion.emocion?.emoji,
      minutos: eleccion.minutos || undefined,
    });
    log(`Estado publicado (avisos enviados: ${r.enviados})`);
    eleccion.actividad = null;
    eleccion.emocion = null;
    eleccion.minutos = 0;
    $("texto-estado").value = "";
    $("texto-estado-cuenta").textContent = "0";
    refreshEstados();
  } catch (e) {
    log(e.message);
  } finally {
    $("b-publicar-estado").disabled = false;
  }
});

$("b-quitar-estado").addEventListener("click", async () => {
  $("b-quitar-estado").disabled = true;
  try {
    await llamarEstado({ accion: "quitar" });
    log("Estado quitado");
    refreshEstados();
  } catch (e) {
    log(e.message);
  } finally {
    $("b-quitar-estado").disabled = false;
  }
});

$("texto-estado").addEventListener("input", () => {
  $("texto-estado-cuenta").textContent = String($("texto-estado").value.length);
});

// Realtime mientras la PWA está abierta, y un repintado cada minuto (caducidad)
function iniciarEstados() {
  refreshEstados();
  if (canalEstados) return;
  canalEstados = supabase.channel(`estados-${pareja.userId}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "statuses" }, () => refreshEstados())
    .on("postgres_changes", { event: "*", schema: "public", table: "status_options" }, () => refreshEstados())
    .subscribe();
  relojEstados = setInterval(pintarEstados, 60000);
}

function pararEstados() {
  pareja = null;
  if (canalEstados) supabase.removeChannel(canalEstados);
  canalEstados = null;
  clearInterval(relojEstados);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshEstados();
});

// --- Distancia --------------------------------------------------------------
// La ubicación se guarda con la RPC actualizar_ubicacion (una fila que se
// sobrescribe) y la distancia la calcula el servidor (partner_distance): la
// pareja nunca recibe coordenadas. En el iPhone una web no puede leer la
// ubicación en segundo plano: solo al abrir la PWA, cada 5 min mientras está
// visible, al enviar una alerta y con «Actualizar». Por eso se muestra la
// antigüedad (D5: menos de 15 min actual; hasta 24 h atenuada; luego nada).

const CLAVE_COMPARTIR = "distancia:compartir";
const RECIENTE_MS = 15 * 60000;
const MAXIMO_MS = 24 * 3600000;
let relojDistancia = null;

const comparto = () => localStorage.getItem(CLAVE_COMPARTIR) === "1";

function metrosATexto(m) {
  if (m < 1000) return `${m} m`;
  return `${(m / 1000).toLocaleString("es-MX", { maximumFractionDigits: 1 })} km`;
}

function quienVieja(d, nombre, limite) {
  const vieja = (iso) => !!iso && Date.now() - Date.parse(iso) > limite;
  if (vieja(d.mine_at) && vieja(d.partner_at)) return "las dos ubicaciones";
  if (vieja(d.mine_at)) return "tu ubicación";
  return `la ubicación de ${nombre}`;
}

function textoDistancia(d, nombre) {
  if (!d) return { principal: "Sin distancia", detalle: "", atenuada: true };
  if (!comparto() || !d.mine_at) return { principal: "Activa tu ubicación para ver la distancia", detalle: "", atenuada: true };
  if (!d.partner_at || d.distance_m == null || !d.updated_at) {
    return { principal: `${nombre} aún no comparte su ubicación`, detalle: "", atenuada: true };
  }
  const edad = Date.now() - Date.parse(d.updated_at);
  if (edad < RECIENTE_MS) {
    return { principal: `Estamos a ${metrosATexto(d.distance_m)}`, detalle: `Actualizada ${haceCuanto(d.updated_at)}`, atenuada: false };
  }
  if (edad < MAXIMO_MS) {
    return {
      principal: `A unos ${metrosATexto(d.distance_m)} · ${haceCuanto(d.updated_at)}`,
      detalle: `Dato viejo: ${quienVieja(d, nombre, RECIENTE_MS)} (${horaCorta(d.updated_at)})`,
      atenuada: true,
    };
  }
  return { principal: "Ubicación no actualizada", detalle: `Hace más de 24 h: ${quienVieja(d, nombre, MAXIMO_MS)}`, atenuada: true };
}

function posicionActual() {
  return new Promise((ok, mal) =>
    navigator.geolocation.getCurrentPosition(ok, mal, { enableHighAccuracy: false, timeout: 20000, maximumAge: 60000 }));
}

async function tomarUbicacion() {
  if (!("geolocation" in navigator)) throw new Error("Este navegador no da la ubicación");
  const pos = await posicionActual();
  const c = pos.coords;
  if (c.accuracy > 2000) return log("Ubicación demasiado imprecisa; no se envía");
  const { error } = await supabase.rpc("actualizar_ubicacion", { p_lat: c.latitude, p_lon: c.longitude, p_precision: c.accuracy });
  if (error) throw new Error(`No se pudo guardar tu ubicación: ${error.message}`);
}

function errorUbicacion(e) {
  // GeolocationPositionError: 1 = permiso denegado
  if (e?.code === 1) {
    return "Permiso de ubicación denegado. Actívalo en Ajustes → Privacidad y seguridad → Localización → Sitios web de Safari.";
  }
  return e?.message ?? String(e);
}

async function refreshDistancia(tomar) {
  if (!pareja) return;
  $("compartir-ubicacion").checked = comparto();
  $("b-actualizar-ubicacion").hidden = !comparto();
  if (comparto() && tomar) {
    try { await tomarUbicacion(); } catch (e) { log(errorUbicacion(e)); }
  }
  const { data, error } = await supabase.rpc("partner_distance");
  if (error) return log(`Error al leer la distancia: ${error.message}`);
  const t = textoDistancia(data?.[0] ?? null, $("nombre-pareja").textContent || "tu pareja");
  $("distancia-principal").textContent = t.principal;
  $("distancia-principal").classList.toggle("atenuada", t.atenuada);
  $("distancia-detalle").textContent = t.detalle;
  $("distancia-detalle").hidden = !t.detalle;
}

async function dejarDeCompartir(silencioso) {
  if (!comparto()) return;
  localStorage.setItem(CLAVE_COMPARTIR, "0");
  const { error } = await supabase.rpc("apagar_ubicacion");
  if (error) log(`No se pudo borrar tu ubicación del servidor: ${error.message}`);
  else if (!silencioso) log("Dejaste de compartir tu ubicación. Se borró del servidor.");
}

$("compartir-ubicacion").addEventListener("change", async (e) => {
  const input = e.target;
  input.disabled = true;
  try {
    if (input.checked) {
      localStorage.setItem(CLAVE_COMPARTIR, "1");
      try {
        await tomarUbicacion();
        log("Compartiendo tu ubicación (solo con la app abierta)");
      } catch (err) {
        localStorage.setItem(CLAVE_COMPARTIR, "0");
        log(errorUbicacion(err));
      }
    } else {
      await dejarDeCompartir(false);
    }
    await refreshDistancia(false);
  } finally {
    input.disabled = false;
  }
});

$("b-actualizar-ubicacion").addEventListener("click", async () => {
  $("b-actualizar-ubicacion").disabled = true;
  try { await refreshDistancia(true); } finally { $("b-actualizar-ubicacion").disabled = false; }
});

function iniciarDistancia() {
  refreshDistancia(true);
  if (relojDistancia) return;
  relojDistancia = setInterval(() => {
    if (document.visibilityState === "visible") refreshDistancia(true);
  }, 5 * 60000);
}

function pararDistancia() {
  clearInterval(relojDistancia);
  relojDistancia = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshDistancia(true);
});

// --- Fotos ------------------------------------------------------------------
// Igual que la app de Android (apps/mobile/src/lib/fotos.ts): la foto se
// reduce a 1600 px por el lado largo y se vuelve a codificar en JPEG 0,75 con
// un canvas (pierde los datos EXIF, también la ubicación GPS; el navegador ya
// la dibuja derecha), se sube al bucket privado `photos` en
// {pareja}/{yo}/{uuid}.jpg y /alerta/foto crea la fila y avisa a la pareja.
// Efímera: se borra sola a las 24 h. Álbum: se queda. Borrar pasa por la
// función (archivo y fila juntos) y desaparece para los dos.

const LADO_MAXIMO = 1600;
const CALIDAD_JPEG = 0.75;
const MAX_PIE = 140;
const ERRORES_FOTO = {
  sin_pareja: "Aún no tienes pareja vinculada.",
  pie_largo: `El pie de foto admite hasta ${MAX_PIE} caracteres.`,
  tipo_invalido: "Elige si es efímera o de álbum.",
  ruta_invalida: "No se pudo enviar la foto (ruta no válida).",
  archivo_no_encontrado: "La foto no terminó de subirse. Inténtalo de nuevo.",
  no_es_tuya: "Solo puedes borrar tus fotos.",
  no_autenticado: "Tu sesión caducó. Vuelve a iniciar sesión.",
};

let fotoElegida = null; // File
let tipoFoto = "efimera";
let fotos = [];
let canalFotos = null;
let relojFotos = null;
let fotoAbierta = null;
let parejaFotos = null; // { userId, coupleId, nombre }

const largo = (s) => [...s].length; // en puntos de código, como char_length
const restante = (iso) => {
  const min = Math.max(1, Math.round((Date.parse(iso) - Date.now()) / 60000));
  return min >= 60 ? `${Math.floor(min / 60)} h` : `${min} min`;
};

function reducirImagen(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const escala = Math.min(1, LADO_MAXIMO / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * escala);
      canvas.height = Math.round(img.naturalHeight * escala);
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("No se pudo preparar la foto."))), "image/jpeg", CALIDAD_JPEG);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("No se pudo leer la foto."));
    };
    img.src = url;
  });
}

async function llamarFoto(body) {
  const { data, error } = await supabase.functions.invoke("alerta/foto", { body });
  if (error) {
    let codigo = "";
    try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
    throw new Error(ERRORES_FOTO[codigo] ?? `No se pudo completar ${codigo}`);
  }
  if (data?.error) throw new Error(ERRORES_FOTO[data.error] ?? data.error);
  return data;
}

async function refreshFotos() {
  if (!parejaFotos) return;
  const { data, error } = await supabase.from("photos")
    .select("id, uploader_id, storage_path, caption, kind, created_at, expires_at")
    .order("created_at", { ascending: false }).limit(200);
  if (error) return log(`Error al leer las fotos: ${error.message}`);
  const urls = new Map();
  if (data.length) {
    const { data: firmadas } = await supabase.storage.from("photos")
      .createSignedUrls(data.map((f) => f.storage_path), 3600);
    for (const s of firmadas ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  fotos = data.map((f) => ({ ...f, url: urls.get(f.storage_path) ?? null }));
  pintarFotos();
}

function pintarFotos() {
  const visibles = fotos.filter((f) => !f.expires_at || Date.parse(f.expires_at) > Date.now());
  const rejilla = $("rejilla-fotos");
  rejilla.replaceChildren();
  $("fotos-vacio").hidden = visibles.length > 0;
  for (const f of visibles) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", `Foto de ${autorFoto(f)}`);
    if (f.url) {
      const img = document.createElement("img");
      img.src = f.url;
      img.loading = "lazy";
      img.alt = "";
      b.append(img);
    }
    if (f.expires_at) {
      const m = document.createElement("span");
      m.className = "marca";
      m.textContent = `⏳ ${restante(f.expires_at)}`;
      b.append(m);
    }
    b.addEventListener("click", () => abrirFoto(f));
    rejilla.append(b);
  }
}

const autorFoto = (f) => (f.uploader_id === parejaFotos?.userId ? "Tú" : (parejaFotos?.nombre ?? "Tu pareja"));

function abrirFoto(f) {
  fotoAbierta = f;
  $("visor-img").src = f.url ?? "";
  $("visor-texto").hidden = !f.caption;
  $("visor-texto").textContent = f.caption ?? "";
  const cuando = new Date(f.created_at).toLocaleString("es-MX", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  $("visor-detalle").textContent = `${autorFoto(f)} · ${cuando}${f.expires_at ? ` · se borra en ${restante(f.expires_at)}` : " · álbum"}`;
  $("b-borrar-foto").hidden = f.uploader_id !== parejaFotos?.userId;
  $("visor").showModal();
}

function elegirTipo(t) {
  tipoFoto = t;
  $("foto-efimera").classList.toggle("activo", t === "efimera");
  $("foto-album").classList.toggle("activo", t === "album");
}

function limpiarFotoNueva() {
  fotoElegida = null;
  $("foto-archivo").value = "";
  if ($("foto-previa").src) URL.revokeObjectURL($("foto-previa").src);
  $("foto-previa").removeAttribute("src");
  $("foto-pie").value = "";
  $("foto-pie-cuenta").textContent = "0";
  $("foto-nueva").hidden = true;
  $("b-elegir-foto").hidden = false;
}

$("b-elegir-foto").addEventListener("click", () => $("foto-archivo").click());
$("foto-archivo").addEventListener("change", () => {
  const f = $("foto-archivo").files?.[0];
  if (!f) return;
  fotoElegida = f;
  $("foto-previa").src = URL.createObjectURL(f);
  $("foto-nueva").hidden = false;
  $("b-elegir-foto").hidden = true;
});
$("foto-efimera").addEventListener("click", () => elegirTipo("efimera"));
$("foto-album").addEventListener("click", () => elegirTipo("album"));
$("b-cancelar-foto").addEventListener("click", limpiarFotoNueva);
$("foto-pie").addEventListener("input", () => {
  $("foto-pie-cuenta").textContent = String(largo($("foto-pie").value));
});

$("b-enviar-foto").addEventListener("click", async () => {
  if (!fotoElegida || !parejaFotos) return;
  const pie = $("foto-pie").value.trim();
  if (largo(pie) > MAX_PIE) return log(ERRORES_FOTO.pie_largo);
  $("b-enviar-foto").disabled = true;
  try {
    const blob = await reducirImagen(fotoElegida);
    const ruta = `${parejaFotos.coupleId}/${parejaFotos.userId}/${crypto.randomUUID()}.jpg`;
    const { error } = await supabase.storage.from("photos").upload(ruta, blob, { contentType: "image/jpeg", upsert: false });
    if (error) throw new Error(`No se pudo subir la foto: ${error.message}`);
    try {
      await llamarFoto({ storage_path: ruta, kind: tipoFoto, caption: pie || undefined });
    } catch (e) {
      // Que no quede un archivo sin su fila
      await supabase.storage.from("photos").remove([ruta]).catch(() => {});
      throw e;
    }
    log(tipoFoto === "efimera" ? "Foto enviada. Se borrará en 24 h." : "Foto enviada al álbum.");
    limpiarFotoNueva();
    refreshFotos();
  } catch (e) {
    log(e.message);
  } finally {
    $("b-enviar-foto").disabled = false;
  }
});

$("b-cerrar-visor").addEventListener("click", () => $("visor").close());
$("b-borrar-foto").addEventListener("click", async () => {
  if (!fotoAbierta || !confirm("¿Borrar la foto? Desaparecerá también del teléfono de tu pareja.")) return;
  $("b-borrar-foto").disabled = true;
  try {
    await llamarFoto({ accion: "borrar", id: fotoAbierta.id });
    $("visor").close();
    log("Foto borrada");
    refreshFotos();
  } catch (e) {
    log(e.message);
  } finally {
    $("b-borrar-foto").disabled = false;
  }
});

function iniciarFotos(datos) {
  parejaFotos = datos;
  $("sec-fotos").hidden = false;
  refreshFotos().then(() => {
    if (location.hash === "#fotos") $("sec-fotos").scrollIntoView();
  });
  if (canalFotos) return;
  canalFotos = supabase.channel(`fotos-${datos.userId}`)
    .on("postgres_changes", { event: "*", schema: "public", table: "photos" }, () => refreshFotos())
    .subscribe();
  // Caducidad visible y URLs firmadas (1 h) renovadas
  relojFotos = setInterval(() => (document.visibilityState === "visible" ? refreshFotos() : null), 10 * 60000);
}

function pararFotos() {
  parejaFotos = null;
  $("sec-fotos").hidden = true;
  if (canalFotos) supabase.removeChannel(canalFotos);
  canalFotos = null;
  clearInterval(relojFotos);
  relojFotos = null;
  fotos = [];
  $("rejilla-fotos").replaceChildren();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refreshFotos();
});

init().catch((e) => log(`Error al iniciar: ${e.message ?? e}`));
