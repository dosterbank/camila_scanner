const CLAVE_LOG_ERRORES = 'camila-log-errores-v1';
const MAX_LOG_ERRORES = 250;
const ZONA_HORARIA_LOG_ERRORES = 'America/Guayaquil';

function fechaLogEcuador(fecha) {
  const partes = new Intl.DateTimeFormat('en-CA', {
    timeZone: ZONA_HORARIA_LOG_ERRORES,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(fecha);
  const parte = tipo => partes.find(item => item.type === tipo).value;
  const milisegundos = String(fecha.getMilliseconds()).padStart(3, '0');
  return `${parte('year')}-${parte('month')}-${parte('day')}T${parte('hour')}:${parte('minute')}:${parte('second')}.${milisegundos}-05:00`;
}

function leerLogErrores() {
  const contenido = localStorage.getItem(CLAVE_LOG_ERRORES);
  if (!contenido) return [];
  const registros = JSON.parse(contenido);
  if (!Array.isArray(registros)) throw new Error('El registro local de errores tiene un formato no válido.');
  return registros.map(registro => {
    const convertir = fecha => {
      if (typeof fecha !== 'string' || !fecha.endsWith('Z')) return fecha;
      const instante = new Date(fecha);
      return Number.isFinite(instante.getTime()) ? fechaLogEcuador(instante) : fecha;
    };
    const fecha = convertir(registro.fecha);
    const ultimaFecha = convertir(registro.ultimaFecha);
    return {
      ...registro,
      fecha,
      ...(ultimaFecha ? { ultimaFecha } : {}),
      ...(fecha !== registro.fecha ? { zonaHoraria: ZONA_HORARIA_LOG_ERRORES } : {})
    };
  });
}

function registrarErrorTecnico(categoria, evento, detalle = {}) {
  const ahora = Date.now();
  const fecha = new Date(ahora);
  const mensaje = detalle.mensaje && typeof detalle.mensaje === 'object'
    ? detalle.mensaje.message || String(detalle.mensaje)
    : String(detalle.mensaje || '');
  const registro = {
    fecha: fechaLogEcuador(fecha),
    zonaHoraria: ZONA_HORARIA_LOG_ERRORES,
    categoria: String(categoria || 'aplicacion').slice(0, 60),
    evento: String(evento || 'error').slice(0, 80),
    codigo: detalle.codigo == null ? '' : String(detalle.codigo).slice(0, 100),
    mensaje: mensaje.slice(0, 800),
    fuente: String(detalle.fuente || '').slice(0, 200),
    online: navigator.onLine !== false
  };
  if (Number.isFinite(detalle.repeticiones)) registro.repeticiones = detalle.repeticiones;
  if (Number.isFinite(detalle.separacionMs)) registro.separacionMs = detalle.separacionMs;

  try {
    let registros;
    try {
      registros = leerLogErrores();
    } catch (error) {
      console.warn('El registro de errores anterior no se pudo leer; se iniciará uno nuevo:', error);
      registros = [];
    }
    let existente = null;
    for (let i = registros.length - 1; i >= 0; i--) {
      const fechaAnterior = Date.parse(registros[i].ultimaFecha || registros[i].fecha);
      if (registros[i].categoria === registro.categoria
        && registros[i].evento === registro.evento
        && registros[i].codigo === registro.codigo
        && ahora - fechaAnterior >= 0
        && ahora - fechaAnterior <= 60000) {
        existente = registros[i];
        break;
      }
    }
    if (existente) {
      existente.ultimaFecha = registro.fecha;
      existente.ocurrencias = (existente.ocurrencias || 1) + 1;
      existente.mensaje = registro.mensaje || existente.mensaje;
      existente.online = registro.online;
    } else {
      registro.ocurrencias = 1;
      registros.push(registro);
    }
    localStorage.setItem(CLAVE_LOG_ERRORES, JSON.stringify(registros.slice(-MAX_LOG_ERRORES)));
  } catch (error) {
    console.warn('No se pudo guardar el registro local de errores:', error);
  }
}

function descargarLogErrores() {
  const estado = document.getElementById('estadoLogErrores');
  try {
    const registros = leerLogErrores();
    if (!registros.length) {
      estado.textContent = 'Todavía no hay errores registrados en este navegador.';
      return;
    }
    const archivo = new Blob([JSON.stringify(registros, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(archivo);
    const enlace = document.createElement('a');
    enlace.href = url;
    enlace.download = `camila-log-errores-${fechaLogEcuador(new Date()).slice(0, 10)}.json`;
    document.body.appendChild(enlace);
    enlace.click();
    enlace.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    estado.textContent = `Se descargaron ${registros.length} registro(s) de este navegador.`;
  } catch (error) {
    estado.textContent = 'No se pudo leer el registro local: ' + error.message;
    console.error('No se pudo descargar el registro local de errores:', error);
  }
}

window.addEventListener('error', event => {
  registrarErrorTecnico('javascript', 'error_no_controlado', {
    mensaje: event.message || 'Error JavaScript no controlado.',
    fuente: `${event.filename || ''}:${event.lineno || 0}:${event.colno || 0}`
  });
});

window.addEventListener('unhandledrejection', event => {
  registrarErrorTecnico('javascript', 'promesa_no_controlada', {
    mensaje: event.reason && event.reason.message ? event.reason.message : event.reason
  });
});
