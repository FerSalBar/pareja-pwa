// Lógica de presentación pura (sin DOM). Misma lógica que apps/mobile/src/ui/logica.ts.

export function temaEfectivo(pref, sistema) {
  if (pref === 'claro' || pref === 'oscuro') return pref;
  return sistema === 'dark' ? 'oscuro' : 'claro';
}

export function filtrarHistorial(lista, f) {
  if (f === 'enviadas') return lista.filter((x) => x.enviada);
  if (f === 'recibidas') return lista.filter((x) => !x.enviada);
  return lista;
}

const segundos = (desde, hasta) => (Date.parse(hasta) - Date.parse(desde)) / 1000;

export function etiquetaResultado(estado, creada, confirmada) {
  if (confirmada) return `aquí en ${Math.max(1, Math.round(segundos(creada, confirmada)))} s`;
  if (estado === 'entregada_dispositivo' || estado === 'vista') return 'llegó';
  if (estado === 'expirada') return 'caducó';
  if (estado === 'fallida') return 'falló';
  return 'enviada';
}

export function quienHistorial(enviada, nombre) {
  return enviada ? `Tú → ${nombre}` : `${nombre} → tú`;
}

export function pasosSeguimiento(s) {
  const seg = (t) => ` · ${Math.max(0, Math.round(segundos(s.creada, t)))} s`;
  const llego = s.entregada != null || s.confirmada != null || s.estado === 'entregada_dispositivo' || s.estado === 'vista';
  const aqui = s.confirmada != null;
  const pasos = [
    { texto: 'Enviada', estado: 'hecho' },
    { texto: 'Llegó a su teléfono' + (s.entregada ? seg(s.entregada) : ''), estado: llego ? 'hecho' : 'espera' },
    { texto: 'ESTOY AQUÍ' + (aqui ? seg(s.confirmada) : ''), estado: aqui ? 'hecho' : 'espera' },
  ];
  const fallo = s.estado === 'expirada' ? 'Caducó' : s.estado === 'fallida' ? 'Falló' : null;
  if (fallo) {
    const i = pasos.findIndex((p) => p.estado !== 'hecho');
    if (i >= 0) pasos[i] = { texto: fallo, estado: 'fallo' };
  }
  return pasos;
}

export function crearPulsacionLarga({ duracionMs, alCompletar, alProgreso, reloj }) {
  const r = reloj ?? {
    setTimeout: (f, ms) => setTimeout(f, ms),
    clearTimeout: (id) => clearTimeout(id),
    ahora: () => Date.now(),
  };
  let temporizador = null;
  let inicio = 0;
  let pasoProgreso = null;

  function parar() {
    if (temporizador !== null) r.clearTimeout(temporizador);
    if (pasoProgreso !== null) r.clearTimeout(pasoProgreso);
    temporizador = null;
    pasoProgreso = null;
  }

  function avanzar() {
    if (temporizador === null) return;
    alProgreso?.(Math.min(1, (r.ahora() - inicio) / duracionMs));
    pasoProgreso = r.setTimeout(avanzar, 50);
  }

  return {
    empezar() {
      parar();
      inicio = r.ahora();
      alProgreso?.(0);
      temporizador = r.setTimeout(() => {
        parar();
        alProgreso?.(1);
        alCompletar();
      }, duracionMs);
      if (alProgreso) pasoProgreso = r.setTimeout(avanzar, 50);
    },
    cancelar() {
      parar();
      alProgreso?.(0);
    },
  };
}

export function vistaDesdeHash(hash) {
  const v = String(hash ?? '').replace(/^#/, '');
  return v === 'fotos' || v === 'historial' || v === 'ajustes' ? v : 'inicio';
}
