// PWA del iPhone: cuenta, notificaciones Web Push, vinculación de pareja,
// estados y envío de alertas a la pareja (Edge Function `alerta`).
// La clave publicable y la clave pública VAPID son públicas por diseño:
// el acceso lo controlan RLS y la Edge Function. No poner aquí ningún secreto:
// este archivo se publica en un repositorio público.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  crearPulsacionLarga, etiquetaResultado, filtrarHistorial, pasosSeguimiento, quienHistorial, vistaDesdeHash,
} from "./logica.js";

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

// Cualquier fallo al leer sesión o pareja se ve en pantalla si aún se está en «Cargando…»
// (con «Reintentar»); si ya hay otra pantalla, solo se registra.
async function refreshStatus() {
  try {
    await leerEstado();
  } catch (e) {
    log(`Error al leer el estado: ${e.message ?? e}`);
    if (pantallaActual === "cargando") mostrarCargando("No se pudo cargar la app. Revisa la conexión.");
  }
}

async function leerEstado() {
  $("st-standalone").textContent = isStandalone ? "sí" : "no (abierta en el navegador)";
  $("st-push").textContent = pushSupported ? "sí" : "no";
  $("st-perm").textContent = "Notification" in window ? Notification.permission : "—";
  $("paso-instalar").classList.toggle("hecho", isStandalone);

  const { data: { session } } = await supabase.auth.getSession();
  $("st-user").textContent = session ? session.user.email : "sin sesión";
  $("ajustes-correo").textContent = session ? session.user.email : "";
  const permiso = "Notification" in window ? Notification.permission : "default";
  $("sec-push").hidden = !session;
  $("b-subscribe").hidden = permiso === "denied";
  $("aviso-bloqueadas").hidden = permiso !== "denied";
  $("sec-salir").hidden = !session;
  await refreshPareja(session);
  pantallaInicial(session, parejaCompleta, isStandalone, "Notification" in window ? Notification.permission : "default");

  const sub = registration ? await registration.pushManager.getSubscription().catch(() => null) : null;
  $("st-sub").textContent = sub ? "sí" : "no";
  pintarNotificaciones(sub);
}

// Ajustes › Notificaciones: permiso + suscripción. «Activar» sale siempre que no haya suscripción
// (también con el permiso ya concedido) y usa la misma función que #b-subscribe.
function pintarNotificaciones(sub) {
  const perm = "Notification" in window ? Notification.permission : "default";
  let texto;
  if (!pushSupported) texto = "No disponibles aquí";
  else if (sub) texto = "Activadas";
  else if (perm === "denied") texto = "Bloqueadas: actívalas en Ajustes del iPhone";
  else if (perm === "granted") texto = "Permiso concedido, falta activarlas";
  else texto = "Desactivadas";
  $("notif-estado").textContent = texto;
  $("b-activar-avisos").hidden = !pushSupported || !!sub;
}

async function init() {
  if ("serviceWorker" in navigator) {
    // Si el registro falla (p. ej. un navegador sin Service Workers) las pantallas deben abrir igual.
    // Sin límite, un registro o un SW que no llega a activarse dejaría la app en «Cargando…» para siempre
    const conLimite = async (promesa) => {
      let temporizador;
      const limite = new Promise((ok) => { temporizador = setTimeout(() => ok(false), 5000); });
      try { return await Promise.race([promesa, limite]); } finally { clearTimeout(temporizador); }
    };
    registration = await conLimite(
      navigator.serviceWorker.register("sw.js", { scope: "./" }).then((r) => r, (err) => {
        log(`No se pudo registrar sw.js: ${err.message}`); return null;
      }),
    );
    if (registration === false) {
      log("El registro del service worker tarda; se continúa sin avisos push.");
      registration = null;
    }
    if (registration) {
      const lista = await conLimite(navigator.serviceWorker.ready.then(() => true));
      if (!lista) log("El service worker tarda en activarse; se continúa sin esperarlo.");
      // iOS no siempre busca un sw.js nuevo al abrir la PWA desde la pantalla de
      // inicio: lo pedimos a mano para estrenarlo sin cerrar y reabrir la app.
      registration.update().catch((err) => log(`No se pudo buscar un sw.js nuevo: ${err.message}`));
    }
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type === "push-received") log(`Push recibido: ${e.data.title ?? ""} (${(e.data.id ?? "").slice(0, 8)})`);
      if (e.data?.type === "estado-recibido") return refreshEstados();
      if (e.data?.type === "foto-recibida") return refreshFotos();
      // Llegó una alerta o se confirmó desde la notificación: refrescar la tarjeta
      refreshRecibida();
    });
  }
  supabase.auth.onAuthStateChange(() => refreshStatus());
  // Al volver a la PWA (p. ej. tras tocar la notificación) buscar alertas pendientes;
  // mientras está a la vista, además, cada 60 s. Oculta, el reloj se para.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      // Si hay una alerta pendiente (p. ej. se tocó su notificación), se lleva a Inicio para ver ESTOY AQUÍ
      refreshRecibida().then((hay) => { if (hay && pantallaActual === "app") location.hash = "inicio"; });
      iniciarRelojRecibida();
    } else {
      pararRelojRecibida();
      pulsacionEmergencia.cancelar(); // una pulsación no sigue con la app en segundo plano
    }
  });
  await refreshStatus();
}

// --- Pantallas y pestañas ----------------------------------------------------

// «Continuar sin instalar» solo se ofrece fuera de iOS (navigator.standalone no existe),
// para poder probar la app en un navegador de escritorio.
const esIOS = navigator.standalone !== undefined;
const PANTALLAS = ["cargando", "acceso", "instalar", "vincular"];
const alMostrarVista = new Map(); // vista → función que refresca sus datos al mostrarla

function mostrarVista(v) {
  document.querySelectorAll(".vista").forEach((el) => { el.hidden = el.dataset.vista !== v; });
  document.querySelectorAll("#pestanas button").forEach((b) => {
    if (b.dataset.ir === v) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  alMostrarVista.get(v)?.();
}

let pantallaActual = "cargando";

function mostrarPantalla(nombre) {
  pantallaActual = nombre;
  for (const p of PANTALLAS) $(`v-${p}`).hidden = p !== nombre;
  const app = nombre === "app";
  $("app").hidden = !app;
  $("pestanas").hidden = !app;
  document.body.classList.toggle("con-pestanas", app);
  $("p-sin-instalar").hidden = esIOS;
}

function pantallaInicial(session, pareja, instalada, permiso) {
  const omitir = sessionStorage.getItem("omitir-instalar") === "1" && !esIOS;
  let nombre;
  if (!session) nombre = "acceso";
  // Con los avisos bloqueados no hay nada que hacer en «instalar»: se sigue (Ajustes explica cómo activarlos)
  else if (!omitir && (!instalada || (permiso !== "granted" && permiso !== "denied"))) nombre = "instalar";
  else if (pareja === null) {
    // Leyendo la pareja (o falló): si aún no hay otra pantalla, carga o error con «Reintentar»
    if (pantallaActual === "cargando") mostrarCargando(errorPareja);
    return;
  } else nombre = pareja ? "app" : "vincular";
  mostrarPantalla(nombre);
  mostrarVista(vistaDesdeHash(location.hash));
}

function mostrarCargando(error) {
  $("cargando-texto").hidden = !!error;
  $("cargando-error").textContent = error ?? "";
  $("cargando-error").hidden = !error;
  $("b-reintentar").hidden = !error;
}
$("b-reintentar").addEventListener("click", () => {
  mostrarCargando(null);
  refreshStatus();
});

window.addEventListener("hashchange", () => mostrarVista(vistaDesdeHash(location.hash)));
document.querySelectorAll("#pestanas button").forEach((b) => {
  b.addEventListener("click", () => { location.hash = b.dataset.ir; });
});
$("a-sin-instalar").addEventListener("click", () => {
  sessionStorage.setItem("omitir-instalar", "1");
  refreshStatus();
});

// Tema: la preferencia se aplica antes de pintar desde el <head>; aquí solo se cambia.
function aplicarTema(pref) {
  if (pref === "claro" || pref === "oscuro") document.documentElement.dataset.tema = pref;
  else delete document.documentElement.dataset.tema;
  document.querySelectorAll("#chips-tema .chip").forEach((c) => c.classList.toggle("activo", c.dataset.tema === pref));
  // La barra del sistema sigue la preferencia manual; con «sistema» vuelven los valores por media query
  const manual = pref === "claro" || pref === "oscuro";
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
    if (!m.dataset.media) m.dataset.media = m.getAttribute("media") ?? "";
    if (manual) { m.removeAttribute("media"); m.content = pref === "claro" ? "#FFF5F3" : "#231A1C"; }
    else { m.setAttribute("media", m.dataset.media); m.content = m.dataset.media.includes("dark") ? "#231A1C" : "#FFF5F3"; }
  });
}
const prefTema = () => {
  try { return localStorage.getItem("tema:preferencia") || "sistema"; } catch { return "sistema"; }
};
document.querySelectorAll("#chips-tema .chip").forEach((c) => {
  c.addEventListener("click", () => {
    try { localStorage.setItem("tema:preferencia", c.dataset.tema); } catch { /* sin almacenamiento */ }
    aplicarTema(c.dataset.tema);
  });
});
aplicarTema(prefTema());
mostrarVista(vistaDesdeHash(location.hash));

// --- Cuenta -----------------------------------------------------------------

$("f-auth").addEventListener("submit", async (e) => {
  e.preventDefault();
  const { error } = await supabase.auth.signInWithPassword({
    email: $("email").value.trim(),
    password: $("password").value,
  });
  log(error ? `Error al entrar: ${error.message}` : "Sesión iniciada");
  avisoAcceso(error ? "No se pudo entrar. Revisa tu correo y tu contraseña." : null);
});

function avisoAcceso(texto) {
  $("aviso-acceso").textContent = texto ?? "";
  $("aviso-acceso").hidden = !texto;
}

$("b-signup").addEventListener("click", async () => {
  if (!$("f-auth").reportValidity()) return;
  const { data, error } = await supabase.auth.signUp({
    email: $("email").value.trim(),
    password: $("password").value,
    options: { emailRedirectTo: location.origin + location.pathname },
  });
  if (error) { avisoAcceso(`No se pudo crear la cuenta: ${error.message}`); return log(`Error al crear cuenta: ${error.message}`); }
  const msg = data.session
    ? "Cuenta creada y sesión iniciada"
    : "Cuenta creada. Confirma el correo y luego pulsa Entrar.";
  log(msg);
  avisoAcceso(data.session ? null : msg);
});

async function cerrarSesion() {
  await dejarDeCompartir(true); // mientras aún hay sesión
  await supabase.auth.signOut();
  log("Sesión cerrada");
}
["b-logout", "b-logout-instalar", "b-logout-vincular"].forEach((id) => $(id).addEventListener("click", cerrarSesion));

// --- Push -------------------------------------------------------------------

async function activarNotificaciones() {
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
}
// Mismo código desde la pantalla de instalación y desde Ajustes › Notificaciones
for (const id of ["b-subscribe", "b-activar-avisos"]) $(id).addEventListener("click", activarNotificaciones);

// --- Pareja -----------------------------------------------------------------

let esperando = null; // intervalo mientras un código espera a ser canjeado
let parejaCompleta = null; // null = aún no se sabe (o falló la lectura)
let errorPareja = null; // texto si la última lectura de la pareja falló

async function refreshPareja(session) {
  parejaCompleta = null;
  errorPareja = null;
  if (!session) {
    $("sec-vincular").hidden = true;
    $("sec-acciones").hidden = true;
    $("sec-recibida").hidden = true;
    limpiarHistorial();
    $("fila-vinculada").hidden = true;
    $("sec-estado-pareja").hidden = true;
    $("sec-mi-estado").hidden = true;
    $("sec-distancia").hidden = true;
    cerrarHojasSinPareja();
    pararEstados();
    pararDistancia();
    pararFotos();
    pararRelojRecibida();
    return;
  }
  const { data: miembros, error } = await supabase.from("couple_members").select("couple_id, user_id");
  if (error) {
    errorPareja = "No se pudo leer tu pareja. Revisa la conexión.";
    return log(`Error al leer la pareja: ${error.message}`);
  }
  const otro = miembros.find((m) => m.user_id !== session.user.id);
  if (otro) {
    const { data: perfil } = await supabase.from("profiles").select("display_name").eq("id", otro.user_id).maybeSingle();
    $("nombre-pareja").textContent = perfil?.display_name ?? "tu pareja";
    $("vinculada").textContent = `Vinculada con ${$("nombre-pareja").textContent}`;
    if (esperando) { clearInterval(esperando); esperando = null; $("codigo-box").hidden = true; }
  }
  parejaCompleta = !!otro;
  $("sec-vincular").hidden = !!otro;
  $("sec-acciones").hidden = !otro;
  $("sec-estado-pareja").hidden = !otro;
  $("sec-mi-estado").hidden = !otro;
  $("sec-distancia").hidden = !otro;
  $("fila-vinculada").hidden = !otro;
  if (otro) {
    pareja = { userId: session.user.id, coupleId: otro.couple_id, otroId: otro.user_id };
    $("estado-nombre").textContent = $("nombre-pareja").textContent;
    iniciarEstados();
    iniciarDistancia();
    iniciarFotos({ userId: session.user.id, coupleId: otro.couple_id, nombre: $("nombre-pareja").textContent });
    iniciarRelojRecibida();
  } else {
    cerrarHojasSinPareja();
    pararFotos();
    pararRelojRecibida();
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

function avisoVincular(texto) {
  $("aviso-vincular").textContent = texto ?? "";
  $("aviso-vincular").hidden = !texto;
  if (texto) log(texto);
}

$("b-generar").addEventListener("click", async () => {
  const { data, error } = await supabase.rpc("create_couple_and_invite");
  if (error) return avisoVincular(`Error al generar el código: ${error.message}`);
  avisoVincular(null);
  $("codigo").textContent = `${data.slice(0, 4)} ${data.slice(4)}`;
  $("codigo-box").hidden = false;
  $("b-generar").textContent = "Generar otro código";
  log("Código generado (válido 24 h)");
  if (!esperando) esperando = setInterval(refreshStatus, 5000);
});

$("f-canjear").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("codigo-ajeno").value;
  if (code.replace(/[\s-]/g, "").length !== 8) return avisoVincular("El código tiene 8 caracteres.");
  const { data, error } = await supabase.rpc("redeem_invite", { code });
  if (error) return avisoVincular(`Error al canjear: ${error.message}`);
  if (!data.ok) return avisoVincular(ERRORES_CANJE[data.error] ?? `No se pudo canjear (${data.error}).`);
  avisoVincular(null);
  $("codigo-ajeno").value = "";
  log("Pareja vinculada");
  refreshStatus();
});

// --- Hojas desde abajo ---------------------------------------------------------
// <dialog> con showModal(): fondo atenuado (::backdrop), cierre al tocar fuera, al
// deslizar la cabecera hacia abajo más de 80 px y con Escape. Todas las formas de
// cerrar pasan por cerrarHoja(), que pregunta a la hoja si se puede cerrar.

const UMBRAL_CIERRE = 80;
const hojas = new Map(); // id → { puedeCerrar?(): boolean, alCerrar?(): void }

function abrirHoja(id) {
  const d = $(id);
  d.style.transform = "";
  if (!d.open) d.showModal();
}

function cerrarHoja(id) {
  const d = $(id);
  if (!d.open) return true;
  if (hojas.get(id)?.puedeCerrar?.() === false) {
    d.classList.add("soltando");
    d.style.transform = "";
    return false;
  }
  d.close();
  return true;
}

function prepararHoja(id, opciones = {}) {
  hojas.set(id, opciones);
  const d = $(id);
  // Escape (y el gesto de atrás): se decide aquí, no lo cierra el navegador
  d.addEventListener("cancel", (e) => {
    e.preventDefault();
    cerrarHoja(id);
  });
  // Si el navegador la cerró igualmente (Escape repetido sin gesto) con algo a medias, se reabre
  d.addEventListener("close", () => {
    if (opciones.puedeCerrar?.() === false) { d.showModal(); return; }
    d.style.transform = "";
    opciones.alCerrar?.();
  });
  // Tocar fuera: el ::backdrop cuenta como el propio <dialog>; se comprueba que el toque
  // empezó y acabó fuera del rectángulo de la hoja
  let empezoFuera = false;
  const fuera = (e) => {
    if (e.target !== d) return false;
    const r = d.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  d.addEventListener("pointerdown", (e) => { empezoFuera = fuera(e); });
  d.addEventListener("click", (e) => {
    if (empezoFuera && fuera(e)) cerrarHoja(id);
    empezoFuera = false;
  });
  // Deslizar hacia abajo desde la cabecera
  const cabecera = d.querySelector(".hoja-cabecera");
  let y0 = null;
  let dy = 0;
  cabecera.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    y0 = e.clientY;
    dy = 0;
    d.classList.remove("soltando");
    cabecera.setPointerCapture(e.pointerId);
  });
  cabecera.addEventListener("pointermove", (e) => {
    if (y0 === null) return;
    dy = Math.max(0, e.clientY - y0);
    d.style.transform = `translateY(${dy}px)`;
  });
  const soltar = () => {
    if (y0 === null) return;
    y0 = null;
    if (dy > UMBRAL_CIERRE && cerrarHoja(id)) return;
    d.classList.add("soltando");
    d.style.transform = "";
  };
  cabecera.addEventListener("pointerup", soltar);
  cabecera.addEventListener("pointercancel", soltar);
}

function cerrarHojasSinPareja() {
  terminarSeguimiento();
  for (const id of ["hoja-alerta", "hoja-estado", "hoja-seguimiento", "hoja-foto"]) cerrarHoja(id);
}

// --- Aviso de Inicio ------------------------------------------------------------

function avisar(texto, error = false) {
  $("aviso-inicio").textContent = texto ?? "";
  $("aviso-inicio").classList.toggle("error", !!error);
  $("aviso-inicio").hidden = !texto;
  if (texto) log(texto);
}

// --- Alerta -----------------------------------------------------------------

// Se sigue el estado hasta que la pareja pulsa «ESTOY AQUÍ» (máx. 10 min)
const FINALES = new Set(["confirmada", "expirada", "fallida"]);
const SONDEO_MS = 2000;
const SEGUIMIENTO_MS = 10 * 60000;
const NOMBRE_TIPO = { atencion: "Atención", te_necesito: "Te necesito", llamame: "Llámame", emergencia: "EMERGENCIA" };
const EMOJI_TIPO = { atencion: "👋", te_necesito: "🫶", llamame: "📞", emergencia: "🚨" };
const ERRORES_ALERTA = {
  sin_pareja: "Aún no tienes pareja vinculada.",
  demasiado_pronto: "Espera 30 s antes de repetir la misma alerta.",
  destinatario_sin_suscripciones: "Tu pareja no tiene notificaciones activadas en ningún teléfono.",
  no_autenticado: "Tu sesión caducó. Vuelve a iniciar sesión.",
};

// Hoja «Mandar alerta». Cada apertura empieza en Atención y sin mensaje; mientras
// se envía no se puede cerrar ni volver a enviar. EMERGENCIA solo se envía
// manteniendo pulsado 1 s (o, con teclado, confirmando); los demás tipos con un toque.
let tipoAlerta = "atencion";
let enviandoAlerta = false; // cerrojo síncrono: lo mira cada intento de envío

function elegirTipoAlerta(t) {
  tipoAlerta = t;
  for (const b of $("tipos-alerta").querySelectorAll("button")) {
    b.setAttribute("aria-checked", String(b.dataset.tipo === t));
  }
  const emergencia = t === "emergencia";
  if (!emergencia) pulsacionEmergencia.cancelar();
  $("b-alerta").hidden = emergencia;
  $("b-emergencia").hidden = !emergencia;
}

function reiniciarHojaAlerta() {
  pulsacionEmergencia.cancelar();
  elegirTipoAlerta("atencion");
  $("mensaje-alerta").value = "";
  $("mensaje-cuenta").textContent = "0";
  $("error-alerta").hidden = true;
}

function ponerEnviando(si) {
  enviandoAlerta = si;
  if (si) pulsacionEmergencia.cancelar(); // nunca se completa una pulsación con el botón inactivo
  for (const b of $("tipos-alerta").querySelectorAll("button")) b.disabled = si;
  $("mensaje-alerta").disabled = si;
  for (const id of ["b-alerta", "b-emergencia"]) {
    $(id).disabled = si;
    $(id).setAttribute("aria-busy", String(si));
  }
  $("b-alerta").textContent = si ? "Enviando…" : "Enviar";
  $("b-emergencia").querySelector(".etiqueta").textContent = si ? "Enviando…" : "Mantén pulsado para enviar";
}

async function enviarAlerta() {
  if (enviandoAlerta) return;
  ponerEnviando(true);
  $("error-alerta").hidden = true;
  try {
    // El id lo genera el cliente: reintentar con el mismo id no duplica la alerta
    const id = crypto.randomUUID();
    const type = tipoAlerta;
    const message = $("mensaje-alerta").value.trim() || undefined;
    const { data, error } = await supabase.functions.invoke("alerta/send", { body: { id, type, message } });
    if (error) {
      let codigo = "";
      try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
      throw new Error(ERRORES_ALERTA[codigo] ?? `No se pudo enviar la alerta${codigo ? ` (${codigo})` : ""}.`);
    }
    if (data.error) throw new Error(ERRORES_ALERTA[data.error] ?? data.error);
    log(`Alerta ${id.slice(0, 8)}: ${data.state} ${JSON.stringify(data.results ?? [])}`);
    refreshDistancia(true); // la distancia, al día para quien recibe
    // Enviada: se suelta el cerrojo para poder cerrar la hoja (sin await de por medio)
    ponerEnviando(false);
    cerrarHoja("hoja-alerta");
    empezarSeguimiento(id, data.state);
    abrirHoja("hoja-seguimiento");
    refreshRecibida(); // refresca la tarjeta de alerta recibida
  } catch (e) {
    $("error-alerta").textContent = e.message ?? String(e);
    $("error-alerta").hidden = false;
    log(e.message ?? String(e));
  } finally {
    ponerEnviando(false);
  }
}

const pulsacionEmergencia = crearPulsacionLarga({
  duracionMs: 1000,
  alCompletar: () => {
    if (enviandoAlerta || $("b-emergencia").disabled || tipoAlerta !== "emergencia") return;
    enviarAlerta();
  },
  alProgreso: (v) => $("b-emergencia").style.setProperty("--progreso", String(v)),
});

prepararHoja("hoja-alerta", {
  puedeCerrar: () => !enviandoAlerta, // no perder de vista un envío a medias
  alCerrar: reiniciarHojaAlerta,
});

$("b-abrir-alerta").addEventListener("click", () => {
  reiniciarHojaAlerta();
  abrirHoja("hoja-alerta");
});
for (const b of $("tipos-alerta").querySelectorAll("button")) {
  b.addEventListener("click", () => { if (!enviandoAlerta) elegirTipoAlerta(b.dataset.tipo); });
}
$("mensaje-alerta").addEventListener("input", () => {
  $("mensaje-cuenta").textContent = String($("mensaje-alerta").value.length);
});
$("b-alerta").addEventListener("click", () => {
  if (tipoAlerta === "emergencia") return; // EMERGENCIA nunca con un toque
  enviarAlerta();
});

const bEmergencia = $("b-emergencia");
bEmergencia.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || bEmergencia.disabled || enviandoAlerta) return;
  // En táctil el navegador captura el puntero: se suelta para que salir del botón cancele
  if (bEmergencia.hasPointerCapture?.(e.pointerId)) bEmergencia.releasePointerCapture(e.pointerId);
  pulsacionEmergencia.empezar();
});
for (const ev of ["pointerup", "pointerleave", "pointercancel"]) {
  bEmergencia.addEventListener(ev, () => pulsacionEmergencia.cancelar());
}
bEmergencia.addEventListener("contextmenu", (e) => e.preventDefault());
// Activación con teclado (Enter/Espacio) o lector de pantalla: click sin puntero (detail 0).
// No se puede mantener pulsado, así que se pide confirmación.
bEmergencia.addEventListener("click", (e) => {
  if (e.detail !== 0 || enviandoAlerta || tipoAlerta !== "emergencia") return;
  if (confirm("¿Enviar EMERGENCIA?") && !enviandoAlerta && !bEmergencia.disabled) enviarAlerta();
});

// --- Seguimiento de la alerta enviada -------------------------------------------
// Consulta su avance cada 2 s hasta un estado final (ESTOY AQUÍ, caducada o
// fallida) o 10 min. Con estado final el resultado se queda a la vista hasta
// «Listo»; a los 10 min el seguimiento termina solo.

let seguimiento = null; // { estado, creada, entregada, confirmada }
let vueltaSeguimiento = 0; // cada seguimiento nuevo invalida las respuestas del anterior
let sondeo = null;
let finSeguimiento = null;

function pararSondeo() {
  clearInterval(sondeo);
  clearTimeout(finSeguimiento);
  sondeo = null;
  finSeguimiento = null;
}

function terminarSeguimiento() {
  vueltaSeguimiento += 1;
  pararSondeo();
  seguimiento = null;
  pintarSeguimiento();
  cerrarHoja("hoja-seguimiento");
}

function empezarSeguimiento(id, estadoInicial) {
  pararSondeo();
  const esta = ++vueltaSeguimiento;
  let pedido = 0;
  let aplicado = 0;
  let previo = estadoInicial ?? null;
  seguimiento = { estado: estadoInicial ?? "registrada", creada: new Date().toISOString(), entregada: null, confirmada: null };
  pintarSeguimiento();

  const consultar = async () => {
    const n = ++pedido;
    const { data: a } = await supabase.from("alerts")
      .select("state, created_at, delivered_at, confirmed_at")
      .eq("id", id).maybeSingle()
      .then((r) => r, () => ({ data: null }));
    // Respuesta de otro seguimiento o más vieja que la ya pintada: se ignora
    if (!a || esta !== vueltaSeguimiento || n < aplicado) return;
    aplicado = n;
    seguimiento = { estado: a.state, creada: a.created_at, entregada: a.delivered_at, confirmada: a.confirmed_at };
    if (previo !== null && previo !== a.state) refreshRecibida(); // refresca la tarjeta de alerta recibida
    if (previo !== a.state) log(`Alerta ${id.slice(0, 8)}: ${a.state}`);
    previo = a.state;
    pintarSeguimiento();
    if (FINALES.has(a.state)) { clearInterval(sondeo); sondeo = null; }
  };

  consultar();
  if (!FINALES.has(estadoInicial)) sondeo = setInterval(consultar, SONDEO_MS);
  finSeguimiento = setTimeout(() => { if (esta === vueltaSeguimiento) terminarSeguimiento(); }, SEGUIMIENTO_MS);
}

const ICONO_PASO = { hecho: "✅", espera: "⏳", fallo: "✕" };

function pintarSeguimiento() {
  $("franja-seguimiento").hidden = !seguimiento;
  if (!seguimiento) return;
  const pasos = pasosSeguimiento(seguimiento);
  const lista = $("pasos-seguimiento");
  lista.replaceChildren();
  for (const p of pasos) {
    const li = document.createElement("li");
    li.className = p.estado;
    const ico = document.createElement("span");
    ico.className = "ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = ICONO_PASO[p.estado];
    const txt = document.createElement("span");
    txt.textContent = p.texto;
    li.append(ico, txt);
    li.setAttribute("aria-label", `${p.texto}: ${p.estado}`);
    lista.append(li);
  }
  // Franja: el último paso alcanzado (o el fallo)
  const avance = pasos.find((p) => p.estado === "fallo")?.texto
    ?? pasos.filter((p) => p.estado === "hecho").at(-1)?.texto ?? "Enviada";
  $("franja-texto").textContent = `🔔 Tu alerta: ${avance}`;
  $("franja-seguimiento").setAttribute("aria-label", `Tu alerta: ${avance}. Ver seguimiento`);
}

prepararHoja("hoja-seguimiento");
$("franja-seguimiento").addEventListener("click", () => { if (seguimiento) abrirHoja("hoja-seguimiento"); });
// «Listo» con estado final termina el seguimiento (se va la franja); si no, solo cierra
$("b-listo-seguimiento").addEventListener("click", () => {
  if (seguimiento && FINALES.has(seguimiento.estado)) terminarSeguimiento();
  else cerrarHoja("hoja-seguimiento");
});

// --- Alerta recibida: «ESTOY AQUÍ» -------------------------------------------

const REFRESCO_RECIBIDA_MS = 60000;
let recibida = null; // id de la alerta de la pareja pendiente de confirmar
let relojRecibida = null;

function iniciarRelojRecibida() {
  if (relojRecibida || !pareja || document.visibilityState !== "visible") return;
  relojRecibida = setInterval(() => {
    if (document.visibilityState === "visible") refreshRecibida();
  }, REFRESCO_RECIBIDA_MS);
}

function pararRelojRecibida() {
  clearInterval(relojRecibida);
  relojRecibida = null;
}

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
  $("recibida-titulo").textContent =
    `${EMOJI_TIPO[a.type] ?? "🔔"} ${NOMBRE_TIPO[a.type] ?? "Alerta"} de ${$("nombre-pareja").textContent || "tu pareja"}`;
  $("recibida-mensaje").textContent = a.message ?? "";
  $("recibida-mensaje").hidden = !a.message;
  $("recibida-hora").textContent = haceCuanto(a.created_at);
  return true;
}

// --- Historial ----------------------------------------------------------------

function fila(texto, clase) {
  const el = document.createElement("div");
  if (clase) el.className = clase;
  el.textContent = texto;
  return el;
}

let historial = []; // las 20 últimas: { enviada, tipo, mensaje, estado, creada, confirmada }
let filtroHistorial = "todo";

async function refreshHistorial(session) {
  session ??= (await supabase.auth.getSession()).data.session;
  if (!session) return;
  const { data, error } = await supabase.from("alerts")
    .select("id, sender_id, type, message, state, created_at, confirmed_at")
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return log(`Error al leer el historial: ${error.message}`);
  historial = data.map((h) => ({
    enviada: h.sender_id === session.user.id,
    tipo: h.type,
    mensaje: h.message,
    estado: h.state,
    creada: h.created_at,
    confirmada: h.confirmed_at,
  }));
  pintarHistorial();
}

function limpiarHistorial() {
  historial = [];
  pintarHistorial();
}

function elem(tag, clase, texto) {
  const el = document.createElement(tag);
  if (clase) el.className = clase;
  if (texto != null) el.textContent = texto;
  return el;
}

function pintarHistorial() {
  const cont = $("historial");
  cont.replaceChildren();
  const nombre = $("nombre-pareja").textContent || "Tu pareja";
  const lista = filtrarHistorial(historial, filtroHistorial);
  $("historial-vacio").hidden = lista.length > 0;
  for (const h of lista) {
    const fila = elem("div", "fila-historial");
    const cuerpo = elem("div", "cuerpo");
    cuerpo.append(elem("p", "quien", quienHistorial(h.enviada, nombre)));
    cuerpo.append(elem("p", "hint", haceCuanto(h.creada)));
    if (h.mensaje) cuerpo.append(elem("p", "hint mensaje", h.mensaje));
    const fallo = h.estado === "expirada" || h.estado === "fallida";
    fila.append(
      elem("span", "emoji", EMOJI_TIPO[h.tipo] ?? "🔔"),
      cuerpo,
      elem("span", `etiqueta-resultado${fallo ? " fallo" : ""}`, etiquetaResultado(h.estado, h.creada, h.confirmada)),
    );
    fila.setAttribute("aria-label", `${NOMBRE_TIPO[h.tipo] ?? "Alerta"}, ${quienHistorial(h.enviada, nombre)}`);
    cont.append(fila);
  }
}

$("seg-historial").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-filtro]");
  if (!b) return;
  filtroHistorial = b.dataset.filtro;
  for (const x of $("seg-historial").querySelectorAll("button")) x.classList.toggle("activo", x === b);
  pintarHistorial();
});
alMostrarVista.set("historial", () => { if (parejaCompleta) refreshHistorial(); });

$("b-estoy-aqui").addEventListener("click", async () => {
  if (!recibida || $("b-estoy-aqui").disabled) return;
  $("b-estoy-aqui").disabled = true;
  $("b-estoy-aqui").setAttribute("aria-busy", "true");
  try {
    // Por la Edge Function: así quien envió recibe el aviso «<nombre> está aquí»
    const { error } = await supabase.functions.invoke("alerta/confirm", { body: { id: recibida } });
    if (error) {
      let codigo = "";
      try { codigo = (await error.context.json()).error ?? ""; } catch { /* sin cuerpo */ }
      return avisar(codigo === "alerta_cerrada" ? "Esa alerta ya caducó." : `No se pudo confirmar ${codigo}`, true);
    }
    log(`ESTOY AQUÍ enviado (${recibida.slice(0, 8)})`);
    avisar("Tu pareja ya sabe que estás aquí.");
    await refreshRecibida();
  } finally {
    $("b-estoy-aqui").disabled = false;
    $("b-estoy-aqui").removeAttribute("aria-busy");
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

// Tarjeta de la pareja: emojis grandes, actividad · emoción, texto y «hasta/desde las HH:MM»
function pintarEstadoPareja(e) {
  const nombre = $("nombre-pareja").textContent || "tu pareja";
  const ok = vigente(e);
  const emojis = ok ? [e.activity_emoji, e.emotion_emoji].filter(Boolean).join(" ") : "";
  const etiquetas = ok ? [e.activity, e.emotion].filter(Boolean).join(" · ") : "";
  $("estado-pareja-emojis").textContent = emojis;
  $("estado-pareja-emojis").hidden = !emojis;
  $("estado-pareja-resumen").textContent = etiquetas;
  $("estado-pareja-resumen").hidden = !etiquetas;
  $("estado-pareja-texto").textContent = ok ? (e.text ?? "") : "";
  $("estado-pareja-texto").hidden = !(ok && e.text);
  $("estado-pareja-detalle").textContent = ok
    ? (e.expires_at ? `hasta las ${horaCorta(e.expires_at)}` : `desde las ${horaCorta(e.updated_at)}`)
    : `${nombre} no ha puesto estado`;
}

// Mi estado en pequeño: tocarlo abre la hoja; «Quitar» si hay uno activo
function pintarMiEstado(e) {
  const ok = vigente(e);
  const linea = ok ? [resumen(e), e.text].filter(Boolean).join(" · ") : "Sin estado · toca para poner uno";
  $("mi-estado-cabecera").textContent = `Mi estado${ok && e.expires_at ? ` · hasta las ${horaCorta(e.expires_at)}` : ""}`;
  $("mi-estado-linea").textContent = linea;
  $("b-mi-estado").classList.toggle("vacio", !ok);
  $("b-mi-estado").setAttribute("aria-label", `Mi estado: ${linea}`);
  $("b-quitar-estado").hidden = !ok;
  $("b-quitar-estado-hoja").hidden = !ok;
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
  pintarEstadoPareja(estadosCache.suyo);
  pintarMiEstado(estadosCache.mio);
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
    const mas = chip("＋", false, () => {
      $(`nueva-${kind}`).hidden = false;
      $(`nueva-${kind}`).querySelector("input").focus();
    });
    mas.setAttribute("aria-label", kind === "actividad" ? "Actividad nueva" : "Emoción nueva");
    cont.append(mas);
  }
  $("hint-personal").hidden = !opcionesPersonales.length;
  pintarOpcionesAjustes();
  const dur = $("chips-duracion");
  dur.replaceChildren();
  // Orden de la spec: 30 min … 8 h y «Sin límite» al final
  for (const [min, texto] of [...DURACIONES.filter(([m]) => m > 0), ...DURACIONES.filter(([m]) => m === 0)]) {
    dur.append(chip(texto, eleccion.minutos === min, () => { eleccion.minutos = min; pintarChips(); }));
  }
}

// Ajustes › Mis actividades y emociones: las opciones propias de la pareja, con ✕ para borrar
function pintarOpcionesAjustes() {
  const cont = $("lista-opciones");
  cont.replaceChildren();
  for (const [kind, titulo] of [["actividad", "Actividades"], ["emocion", "Emociones"]]) {
    const lista = opcionesPersonales.filter((o) => o.kind === kind);
    cont.append(elem("p", "hint", titulo));
    if (!lista.length) cont.append(elem("p", "hint vacio", "Aún no hay opciones propias"));
    for (const o of lista) {
      const fila = elem("div", "fila-aj opcion");
      fila.append(elem("span", null, `${o.emoji} ${o.label}`));
      const x = elem("button", "borrar", "✕");
      x.type = "button";
      x.setAttribute("aria-label", `Borrar ${o.label}`);
      x.addEventListener("click", () => borrarOpcion(o));
      fila.append(x);
      cont.append(fila);
    }
  }
}

function avisoOpciones(texto) {
  $("aviso-opciones").textContent = texto ?? "";
  $("aviso-opciones").hidden = !texto;
}

async function borrarOpcion(o) {
  if (!confirm(`¿Borrar «${o.emoji} ${o.label}»? También desaparece para tu pareja.`)) return;
  const { error } = await supabase.from("status_options").delete().eq("id", o.id);
  if (error) { avisoOpciones(`No se pudo borrar: ${error.message}`); return errorEstado(`No se pudo borrar: ${error.message}`); }
  avisoOpciones(null);
  for (const k of ["actividad", "emocion"]) if (eleccion[k]?.label === o.label) eleccion[k] = null;
  refreshEstados();
}

for (const kind of ["actividad", "emocion"]) {
  const fila = $(`nueva-${kind}`);
  const [emojiIn, labelIn] = fila.querySelectorAll("input");
  const guardar = async () => {
    const emoji = emojiIn.value.trim();
    const label = labelIn.value.trim();
    if (!emoji || !label) return errorEstado("Escribe un emoji y un nombre.");
    const { error } = await supabase.from("status_options")
      .insert({ couple_id: pareja.coupleId, created_by: pareja.userId, kind, emoji, label });
    if (error) {
      return errorEstado(error.code === "23505" ? "Ya existe una opción con ese nombre."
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

function errorEstado(texto) {
  $("error-estado").textContent = texto ?? "";
  $("error-estado").hidden = !texto;
  if (texto) log(texto);
}

$("b-publicar-estado").addEventListener("click", async () => {
  if ($("b-publicar-estado").disabled) return;
  $("b-publicar-estado").disabled = true;
  errorEstado(null);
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
    cerrarHoja("hoja-estado");
    avisar("Estado publicado. Tu pareja lo verá al instante.");
    refreshEstados();
  } catch (e) {
    errorEstado(e.message);
  } finally {
    $("b-publicar-estado").disabled = false;
  }
});

// «Quitar» está en la tarjeta de Inicio y dentro de la hoja
async function quitarEstado(desdeHoja) {
  const botones = [$("b-quitar-estado"), $("b-quitar-estado-hoja")];
  if (botones.some((b) => b.disabled)) return;
  for (const b of botones) b.disabled = true;
  try {
    await llamarEstado({ accion: "quitar" });
    if (desdeHoja) cerrarHoja("hoja-estado");
    avisar("Estado quitado.");
    refreshEstados();
  } catch (e) {
    if (desdeHoja) errorEstado(e.message);
    else avisar(e.message, true);
  } finally {
    for (const b of botones) b.disabled = false;
  }
}
$("b-quitar-estado").addEventListener("click", () => quitarEstado(false));
$("b-quitar-estado-hoja").addEventListener("click", () => quitarEstado(true));

function abrirHojaEstado() {
  errorEstado(null);
  pintarChips();
  abrirHoja("hoja-estado");
}
prepararHoja("hoja-estado", {
  alCerrar: () => {
    errorEstado(null);
    $("nueva-actividad").hidden = true;
    $("nueva-emocion").hidden = true;
  },
});
$("b-abrir-estado").addEventListener("click", abrirHojaEstado);
$("b-mi-estado").addEventListener("click", abrirHojaEstado);
$("b-ir-fotos").addEventListener("click", () => { location.hash = "fotos"; });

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

const sinDistancia = (t, nombre) =>
  t.principal === "Sin distancia" ||
  t.principal === "Activa tu ubicación para ver la distancia" ||
  t.principal === `${nombre} aún no comparte su ubicación`;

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

function avisoUbicacion(texto) {
  $("aviso-ubicacion").textContent = texto ?? "";
  $("aviso-ubicacion").hidden = !texto;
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
    try { await tomarUbicacion(); avisoUbicacion(null); } catch (e) { avisoUbicacion(errorUbicacion(e)); log(errorUbicacion(e)); }
  }
  const { data, error } = await supabase.rpc("partner_distance");
  if (error) return log(`Error al leer la distancia: ${error.message}`);
  const nombre = $("nombre-pareja").textContent || "tu pareja";
  const t = textoDistancia(data?.[0] ?? null, nombre);
  // Sin línea si alguien no comparte (o la ubicación propia no está activa), como en Android
  $("pareja-distancia").hidden = sinDistancia(t, nombre);
  $("distancia-principal").textContent = `📍 ${t.principal}`;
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
      avisoUbicacion(null);
      try {
        await tomarUbicacion();
        log("Compartiendo tu ubicación (solo con la app abierta)");
      } catch (err) {
        localStorage.setItem(CLAVE_COMPARTIR, "0");
        avisoUbicacion(errorUbicacion(err));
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
let seccionFotos = "album"; // qué ve la rejilla: «album» u «efimera» (Hoy, 24 h)
let enviandoFoto = false;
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
  const visibles = fotos.filter((f) => f.kind === seccionFotos && (!f.expires_at || Date.parse(f.expires_at) > Date.now()));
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
  errorFoto(null);
  elegirTipo("efimera");
}

function errorFoto(texto) {
  $("error-foto").textContent = texto ?? "";
  $("error-foto").hidden = !texto;
  if (texto) log(texto);
}

function elegirSeccionFotos(k) {
  seccionFotos = k;
  for (const b of $("seg-fotos").querySelectorAll("button")) b.classList.toggle("activo", b.dataset.seccion === k);
  pintarFotos();
}
$("seg-fotos").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-seccion]");
  if (b) elegirSeccionFotos(b.dataset.seccion);
});

// La hoja no se cierra con una foto a medio enviar; al cerrarla se descarta lo elegido
prepararHoja("hoja-foto", { puedeCerrar: () => !enviandoFoto, alCerrar: limpiarFotoNueva });
$("b-mandar-foto").addEventListener("click", () => {
  limpiarFotoNueva();
  abrirHoja("hoja-foto");
});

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
  // Máximo 140 puntos de código mientras se escribe, como en Android
  const t = $("foto-pie").value;
  if (largo(t) > MAX_PIE) $("foto-pie").value = [...t].slice(0, MAX_PIE).join("");
  $("foto-pie-cuenta").textContent = String(largo($("foto-pie").value));
});

$("b-enviar-foto").addEventListener("click", async () => {
  if (!fotoElegida || !parejaFotos) return;
  const pie = $("foto-pie").value.trim();
  if (largo(pie) > MAX_PIE) return errorFoto(ERRORES_FOTO.pie_largo);
  if (enviandoFoto) return;
  enviandoFoto = true;
  errorFoto(null);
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
    elegirSeccionFotos(tipoFoto); // se ve donde acaba de caer la foto
    enviandoFoto = false;
    cerrarHoja("hoja-foto");
    refreshFotos();
  } catch (e) {
    errorFoto(e.message);
  } finally {
    enviandoFoto = false;
    $("b-enviar-foto").disabled = false;
  }
});

$("b-cerrar-visor").addEventListener("click", () => $("visor").close());
$("b-borrar-foto").addEventListener("click", async () => {
  if (!fotoAbierta || !confirm("¿Borrar la foto? Desaparecerá también del teléfono de tu pareja.")) return;
  $("b-borrar-foto").disabled = true;
  $("visor-error").hidden = true;
  try {
    await llamarFoto({ accion: "borrar", id: fotoAbierta.id });
    $("visor").close();
    log("Foto borrada");
    refreshFotos();
  } catch (e) {
    log(e.message);
    $("visor-error").textContent = e.message ?? String(e);
    $("visor-error").hidden = false;
  } finally {
    $("b-borrar-foto").disabled = false;
  }
});

function iniciarFotos(datos) {
  parejaFotos = datos;
  $("sec-fotos").hidden = false;
  refreshFotos();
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

init().catch((e) => {
  log(`Error al iniciar: ${e.message ?? e}`);
  if (pantallaActual === "cargando") mostrarCargando("No se pudo iniciar la app.");
});
