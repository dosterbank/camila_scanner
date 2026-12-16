// ---------- ESCÁNER ----------
const DB_MOVIMIENTOS_PENDIENTES = 'camila-movimientos-pendientes';
const STORE_MOVIMIENTOS_PENDIENTES = 'movimientos';
let baseMovimientosPendientes = null;
let sincronizandoMovimientos = false;
let temporizadorReintentoMovimientos = null;
let demoraReintentoMovimientos = 2000;
let ultimoCodigoEscaneado = '', horaUltimoEscaneo = 0;
let cambiandoModo = false;
let cerrandoPedido = false;

function abrirBaseMovimientosPendientes() {
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('Este navegador no permite guardar movimientos sin conexión.'));
  }
  if (!baseMovimientosPendientes) {
    baseMovimientosPendientes = new Promise((resolve, reject) => {
      const solicitud = indexedDB.open(DB_MOVIMIENTOS_PENDIENTES, 1);
      solicitud.onupgradeneeded = () => {
        const base = solicitud.result;
        if (!base.objectStoreNames.contains(STORE_MOVIMIENTOS_PENDIENTES)) {
          const almacen = base.createObjectStore(STORE_MOVIMIENTOS_PENDIENTES, { keyPath: 'solicitudId' });
          almacen.createIndex('usuarioId', 'usuarioId', { unique: false });
        }
      };
      solicitud.onsuccess = () => resolve(solicitud.result);
      solicitud.onerror = () => reject(solicitud.error || new Error('No se pudo abrir la cola local de movimientos.'));
      solicitud.onblocked = () => reject(new Error('Cierra otras pestañas del CRM para habilitar la cola local.'));
    }).catch(error => {
      baseMovimientosPendientes = null;
      throw error;
    });
  }
  return baseMovimientosPendientes;
}

function ejecutarTransaccionMovimientos(tipo, ejecutar) {
  return abrirBaseMovimientosPendientes().then(base => new Promise((resolve, reject) => {
    const transaccion = base.transaction(STORE_MOVIMIENTOS_PENDIENTES, tipo);
    let resultado;
    try {
      resultado = ejecutar(transaccion.objectStore(STORE_MOVIMIENTOS_PENDIENTES));
    } catch (error) {
      reject(error);
      return;
    }
    transaccion.oncomplete = () => resolve(resultado && resultado.result);
    transaccion.onerror = () => reject(transaccion.error || new Error('No se pudo guardar la cola local de movimientos.'));
    transaccion.onabort = () => reject(transaccion.error || new Error('Se canceló el guardado local del movimiento.'));
  }));
}

function guardarMovimientoPendiente(movimiento) {
  return ejecutarTransaccionMovimientos('readwrite', almacen => almacen.put(movimiento));
}

function borrarMovimientoPendiente(solicitudId) {
  return ejecutarTransaccionMovimientos('readwrite', almacen => almacen.delete(solicitudId));
}

function leerMovimientosPendientes(usuarioId) {
  return abrirBaseMovimientosPendientes().then(base => new Promise((resolve, reject) => {
    const transaccion = base.transaction(STORE_MOVIMIENTOS_PENDIENTES, 'readonly');
    const solicitud = transaccion.objectStore(STORE_MOVIMIENTOS_PENDIENTES)
      .index('usuarioId').getAll(IDBKeyRange.only(usuarioId));
    solicitud.onsuccess = () => resolve(solicitud.result.sort((a, b) => a.creadoEn - b.creadoEn));
    solicitud.onerror = () => reject(solicitud.error || new Error('No se pudo leer la cola local de movimientos.'));
  }));
}

async function hayMovimientosPendientes(usuarioId) {
  if (!usuarioId) throw new Error('No se puede comprobar la cola sin un usuario identificado.');
  if (pedido.some(item => item.usuarioId === usuarioId
    && (['pendiente', 'quitando', 'error_parcial'].includes(item.estado)
      || (item.estado === 'error' && item.solicitudId)))) return true;
  return (await leerMovimientosPendientes(usuarioId)).length > 0;
}

function crearIdSolicitudMovimiento() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function normalizarRegistroMovimientoPendiente(registro) {
  const codigo = String(registro.codigo ?? '').trim();
  const cantidad = Number(registro.cantidad);
  const solicitudId = String(registro.solicitudId || registro.id || '').trim();
  const uuidValido = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(solicitudId);

  if (!uuidValido) throw new Error('El identificador local del movimiento no es válido.');
  if (!codigo || codigo.length > 100) throw new Error('El código del movimiento no es válido.');
  if (!Number.isInteger(cantidad) || cantidad === 0 || Math.abs(cantidad) > 999999) {
    throw new Error('La cantidad del movimiento no es válida.');
  }

  return { ...registro, solicitudId, codigo, cantidad };
}

function crearItemMovimientoPendiente(registro) {
  return {
    id: registro.solicitudId,
    solicitudId: registro.solicitudId,
    usuarioId: registro.usuarioId,
    codigo: registro.codigo,
    nombre: registro.nombre || registro.codigo,
    cantidad: registro.cantidad,
    creadoEn: registro.creadoEn,
    movimientos: [],
    estado: 'pendiente',
    errorSync: ''
  };
}

async function cargarMovimientosPendientes(usuarioId) {
  try {
    const registros = await leerMovimientosPendientes(usuarioId);
    if (uidActual !== usuarioId) return;
    for (const registro of registros) {
      if (pedido.some(item => item.solicitudId === registro.solicitudId)) continue;
      pedido.push(crearItemMovimientoPendiente(registro));
    }
    if (registros.length && !delta) {
      delta = Math.sign(registros[0].cantidad);
      $('zonaEscaneo').classList.remove('oculto');
      $('modoTxt').textContent = delta > 0 ? 'Entradas' : 'Descargos';
      document.body.className = delta > 0 ? 'entrada' : 'salida';
      $('codigo').disabled = false;
    }
    pintarPedido();
    if (registros.length) {
      avisar(`${registros.length} movimiento(s) pendiente(s) recuperado(s) de esta laptop.`);
      await sincronizarMovimientosPendientes(usuarioId);
    }
  } catch (error) {
    if (uidActual !== usuarioId) return;
    avisar('No se pudo recuperar la cola local de movimientos: ' + error.message);
    registrarErrorTecnico('movimientos', 'recuperacion_de_cola_fallida', { mensaje: error.message });
    console.error('Error al recuperar movimientos pendientes:', error);
  }
}

function programarReintentoMovimientos(usuarioId) {
  clearTimeout(temporizadorReintentoMovimientos);
  if (!usuarioId || uidActual !== usuarioId) return;
  const demora = demoraReintentoMovimientos;
  demoraReintentoMovimientos = Math.min(demoraReintentoMovimientos * 2, 30000);
  temporizadorReintentoMovimientos = setTimeout(() => {
    sincronizarMovimientosPendientes(usuarioId);
  }, demora);
}

async function aplicarRespuestaMovimiento(item, data, fechaMovimiento) {
  item.nombre = data.nombre || item.codigo;
  item.errorSync = '';
  if (item.cantidad < 0) {
    item.movimientos.push({
      fecha: fechaMovimiento,
      nombre: data.nombre,
      cantidad: Math.abs(item.cantidad),
      codigo: item.codigo
    });
  }
  $('exist').textContent = `${data.nombre}: ${data.total}`;
  const producto = indice.get(item.codigo);
  if (producto && data.total != null) producto.cantidad = Number(data.total);
  if (data.sinNombre || sinNombre(data.nombre)) {
    item.nombre = 'Sin nombre';
    pedirNombre(data.codigo || item.codigo, false);
  } else if (!indice.has(item.codigo)) {
    await cargarCatalogo();
  }
  if (item.cantidad < 0 && !sinNombre(item.nombre)) {
    try {
      await guardarPrecioDescargo(item.movimientos[0]);
    } catch (error) {
      avisar('El descargo se registró, pero no se pudo guardar su precio para estadísticas: ' + error.message);
      registrarErrorTecnico('estadisticas', 'precio_de_descargo_no_guardado', {
        codigo: item.codigo, mensaje: error.message
      });
      console.error('Error al guardar el precio del descargo:', error);
    }
  }
  item.estado = 'ok';
}

async function sincronizarMovimientosPendientes(usuarioId = uidActual) {
  if (!usuarioId || uidActual !== usuarioId || sincronizandoMovimientos || !navigator.onLine) return;
  sincronizandoMovimientos = true;
  let fallo = false;
  try {
    const registros = await leerMovimientosPendientes(usuarioId);
    for (const registro of registros) {
      if (uidActual !== usuarioId) break;
      const item = pedido.find(actual => actual.solicitudId === registro.solicitudId);
      try {
        const registroValido = normalizarRegistroMovimientoPendiente(registro);
        if (registroValido.codigo !== registro.codigo
          || registroValido.cantidad !== registro.cantidad
          || registroValido.solicitudId !== registro.solicitudId) {
          await guardarMovimientoPendiente(registroValido);
          registro.codigo = registroValido.codigo;
          registro.cantidad = registroValido.cantidad;
          registro.solicitudId = registroValido.solicitudId;
        }
        if (!registro.fechaSolicitud) {
          registro.fechaSolicitud = new Date().toISOString();
          await guardarMovimientoPendiente(registro);
        }
        const { data, error } = await db.rpc('registrar_movimiento_idempotente', {
          p_codigo: registro.codigo,
          p_cantidad: registro.cantidad,
          p_solicitud_id: registro.solicitudId
        });
        if (error) throw error;
        if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.nombre !== 'string') {
          throw new Error('Supabase devolvió una respuesta de movimiento no válida.');
        }
        await borrarMovimientoPendiente(registro.solicitudId);
        if (item) await aplicarRespuestaMovimiento(item, data, registro.fechaSolicitud);
        demoraReintentoMovimientos = 2000;
      } catch (error) {
        fallo = true;
        if (item) item.errorSync = error.message || 'No se pudo confirmar el movimiento.';
        registrarErrorTecnico('movimientos', 'sincronizacion_fallida', {
          codigo: registro.codigo, mensaje: error.message || 'No se pudo confirmar el movimiento.'
        });
        console.error('Movimiento pendiente de sincronización:', registro.codigo, error);
        pintarPedido();
        if (navigator.onLine) programarReintentoMovimientos(usuarioId);
        break;
      }
    }
  } catch (error) {
    fallo = true;
    registrarErrorTecnico('movimientos', 'procesamiento_de_cola_fallido', { mensaje: error.message });
    console.error('No se pudo procesar la cola local de movimientos:', error);
    avisar('No se pudo leer la cola de movimientos: ' + error.message);
    programarReintentoMovimientos(usuarioId);
  } finally {
    sincronizandoMovimientos = false;
    pintarPedido();
    if (!fallo) {
      clearTimeout(temporizadorReintentoMovimientos);
      demoraReintentoMovimientos = 2000;
    }
  }
}

window.addEventListener('online', () => {
  demoraReintentoMovimientos = 2000;
  sincronizarMovimientosPendientes();
});

window.addEventListener('offline', () => {
  const pendientes = pedido.filter(item => item.estado === 'pendiente').length;
  if (pendientes) avisar(`Sin conexión: ${pendientes} movimiento(s) quedan guardados en esta laptop y se enviarán al reconectar.`);
});

setInterval(() => sincronizarMovimientosPendientes(), 15000);

async function modo(d) {
  if (d > 0 && !esAdmin) return;
  if (cambiandoModo || d === delta) return;
  cambiandoModo = true;
  $('codigo').disabled = true;
  try {
    if (pedido.length && delta) {
      avisar('Guardando el pedido actual antes de cambiar de modo…');
      await cola;
      if (pedido.some(i => ['pendiente', 'quitando', 'error_parcial'].includes(i.estado)
        || (i.estado === 'error' && i.solicitudId))) {
        throw new Error('Espera a que se sincronicen o resuelvan los movimientos pendientes.');
      }
      prepararComprobante();
      await guardarPedido();
      limpiarPedidoActual();
    }
    delta = d;
    $('zonaEscaneo').classList.remove('oculto');
    document.body.className = d > 0 ? 'entrada' : 'salida';
    $('modoTxt').textContent = d > 0 ? 'Entradas' : 'Descargos';
    $('codigo').disabled = false;
    mostrarStockComboPedido();
  } catch (error) {
    avisar('No se pudo cambiar de modo: ' + error.message);
    console.error('No se pudo guardar el pedido antes de cambiar de modo:', error);
    $('codigo').disabled = !delta;
  } finally {
    cambiandoModo = false;
  }
  if (delta && !$('codigo').disabled) $('codigo').focus();
}
$('codigo').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const codigo = $('codigo').value.trim(); $('codigo').value = '';
  if (!codigo) {
    if (delta && !bloqueo) registrarErrorTecnico('escaneo', 'lectura_sin_codigo', {
      mensaje: 'El lector envió Enter sin un código de producto.'
    });
    return;
  }
  if (!delta || bloqueo) {
    registrarErrorTecnico('escaneo', 'codigo_ignorado', {
      codigo,
      mensaje: bloqueo ? 'Lectura recibida mientras se resolvía un producto sin nombre.' : 'Lectura recibida sin elegir entradas o descargos.'
    });
    return;
  }
  const ahora = Date.now();
  const codigoNormalizado = norm(codigo);
  const separacionMs = ahora - horaUltimoEscaneo;
  if (codigoNormalizado === ultimoCodigoEscaneado && separacionMs >= 0 && separacionMs <= 350) {
    registrarErrorTecnico('escaneo', 'codigo_repetido_rapidamente', {
      codigo, separacionMs, mensaje: 'Se registró el escaneo repetido; no se descartó ninguna unidad.'
    });
  }
  ultimoCodigoEscaneado = codigoNormalizado;
  horaUltimoEscaneo = ahora;
  const p = indice.get(codigo);
  // Código que ya existe pero sin nombre: no se registra nada hasta ponerle nombre
  if (p && sinNombre(p.nombre)) { pedirNombre(codigo, true); return; }
  encolar(codigo);
});
// Si el foco se pierde (clic en un botón, etc.), el escáner vuelve a escribir en el campo de código
document.addEventListener('keydown', e => {
  if (e.key.length !== 1 || e.key === ' ' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
  if ($('inicio').classList.contains('oculto') || $('codigo').disabled || bloqueo || !$('modalComp').classList.contains('oculto')) return;
  $('codigo').focus();
});

function encolar(codigo) {
  const solicitudId = crearIdSolicitudMovimiento();
  const item = {
    id: solicitudId,
    solicitudId,
    usuarioId: uidActual,
    codigo,
    nombre: 'Guardando en esta laptop…',
    cantidad: delta,
    creadoEn: Date.now(),
    movimientos: [],
    estado: 'pendiente',
    errorSync: ''
  };
  item.solicitudId = item.id;
  pedido.push(item); pintarPedido();
  // Persistir antes de enviar permite reintentar con el mismo identificador.
  cola = cola.then(async () => {
    if (bloqueo) {                       // hay un producto sin nombre pendiente: no se registra
      pedido = pedido.filter(i => i !== item); descartados++; pintarPedido(); return;
    }
    try {
      item.nombre = indice.get(codigo)?.nombre || codigo;
      await guardarMovimientoPendiente({
        solicitudId: item.solicitudId,
        usuarioId: item.usuarioId,
        codigo: item.codigo,
        cantidad: item.cantidad,
        nombre: item.nombre,
        creadoEn: item.creadoEn
      });
      if (!navigator.onLine) {
        avisar('Sin conexión: el movimiento quedó guardado en esta laptop y se sincronizará al reconectar.');
      } else {
        await sincronizarMovimientosPendientes(item.usuarioId);
      }
    } catch (error) {
      item.estado = 'error';
      item.nombre = 'No se pudo guardar localmente: ' + error.message;
      item.errorSync = error.message;
      registrarErrorTecnico('movimientos', 'guardado_local_fallido', {
        codigo: item.codigo, mensaje: error.message
      });
      console.error('No se pudo guardar el movimiento en la cola local:', error);
    }
    pintarPedido();
    mostrarStockComboPedido();
  });
}

async function reintentarMovimientoPendiente(item) {
  if (!item || uidActual !== item.usuarioId) return;
  if (item.estado === 'error') {
    try {
      const nombre = indice.get(item.codigo)?.nombre || item.codigo;
      await guardarMovimientoPendiente({
        solicitudId: item.solicitudId,
        usuarioId: item.usuarioId,
        codigo: item.codigo,
        cantidad: item.cantidad,
        nombre,
        creadoEn: item.creadoEn
      });
      item.estado = 'pendiente';
      item.nombre = nombre;
      item.errorSync = '';
    } catch (error) {
      item.errorSync = error.message;
      avisar('No se pudo guardar el movimiento localmente: ' + error.message);
      registrarErrorTecnico('movimientos', 'reintento_local_fallido', {
        codigo: item.codigo, mensaje: error.message
      });
      return;
    }
  }
  clearTimeout(temporizadorReintentoMovimientos);
  demoraReintentoMovimientos = 2000;
  pintarPedido();
  await sincronizarMovimientosPendientes(item.usuarioId);
}

$('errores').addEventListener('click', event => {
  const boton = event.target.closest('[data-reintentar-movimiento]');
  if (!boton) return;
  const item = pedido.find(actual => actual.solicitudId === boton.dataset.reintentarMovimiento);
  reintentarMovimientoPendiente(item);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) sincronizarMovimientosPendientes();
});
async function guardarPrecioDescargo(movimiento) {
  const codigo = movimiento.codigo;
  const precioTipo = precioElegido[codigo] || 'precio_en_vivo';
  const { error } = await db.rpc('registrar_precio_descargo', {
    p_fecha: movimiento.fecha,
    p_nombre: movimiento.nombre,
    p_cantidad: movimiento.cantidad,
    p_codigo: codigo,
    p_precio_tipo: precioTipo
  });
  if (error) throw error;
}
function pedirNombre(codigo, registrarDespues) {
  bloqueo = { codigo, reg: registrarDespues };
  $('mCod').textContent = codigo; $('mNombre').value = ''; $('mErr').textContent = '';
  $('modalNombre').classList.remove('oculto'); beep();
  setTimeout(() => $('mNombre').focus(), 50);
}
async function guardarNombre() {
  if (!bloqueo) return;
  const n = $('mNombre').value.trim().replace(/\s+/g, ' ');
  if (!nombreValido(n)) {
    $('mErr').textContent = 'Escribe el nombre real del producto (con letras), no un código.';
    $('mNombre').focus(); return;
  }
  const { codigo, reg } = bloqueo;
  $('mBtn').disabled = true;
  try {
    const { error } = await db.rpc('poner_nombre', { p_codigo: codigo, p_nombre: n });
    if (error) throw error;
  } catch (error) {
    $('mErr').textContent = error.message;
    registrarErrorTecnico('escaneo', 'guardar_nombre_fallido', { codigo, mensaje: error.message });
    console.error('No se pudo guardar el nombre del producto escaneado:', error);
    return;
  } finally {
    $('mBtn').disabled = false;
  }
  pedido.forEach(i => {
    if (i.codigo !== codigo) return;
    i.nombre = n;
    i.movimientos.forEach(m => { m.nombre = n; });
  });
  const p = indice.get(codigo); if (p) p.nombre = n;
  bloqueo = null; $('modalNombre').classList.add('oculto');
  if (reg) encolar(codigo);              // ahora sí se registra el escaneo que estaba detenido
  await cargarCatalogo(); pintarPedido();
  const movimientos = pedido.flatMap(i => i.codigo === codigo ? i.movimientos : []);
  if (delta < 0 && movimientos.length) {
    try { await Promise.all(movimientos.map(guardarPrecioDescargo)); }
    catch (e) {
      avisar('No se pudo guardar el precio de uno o más descargos: ' + e.message);
      console.error('Error al guardar el precio de descargo sin nombre:', e);
    }
  }
  if (descartados) { avisar(`${descartados} escaneo(s) que estaban en espera no se registraron. Vuelve a escanearlos.`); descartados = 0; }
  $('codigo').focus();
}
$('mNombre').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); guardarNombre(); }
  if (e.key === 'Escape') e.preventDefault();      // no se puede saltar
});
function avisar(t) {
  $('aviso').textContent = t; $('aviso').classList.remove('oculto');
  clearTimeout(avisoT); avisoT = setTimeout(() => $('aviso').classList.add('oculto'), 9000);
}
function beep() { try { const c = new AudioContext(), o = c.createOscillator(); o.frequency.value = 880; o.connect(c.destination); o.start(); o.stop(c.currentTime + .25); } catch (e) {} }

// Agrupa los escaneos por producto y calcula precios y totales
function lineas() {
  const m = new Map();
  pedido.forEach(i => {
    if (i.estado === 'error' || i.estado === 'error_parcial') return;
    const clave = i.tipo === 'combo' ? `combo:${i.comboId}` : `producto:${i.codigo}`;
    const l = m.get(clave) || (i.tipo === 'combo'
      ? {
          codigo: `COMBO-${i.comboId}`, comboId: i.comboId, combo: true, nombre: i.nombre,
          cant: 0, unidades: 0, precio: i.precio, componentes: i.componentes, pendiente: false
        }
      : { codigo: i.codigo, nombre: i.nombre, cant: 0, unidades: 0, pendiente: false });
    m.delete(clave);
    const p = i.tipo === 'combo' ? null : indice.get(i.codigo);
    l.nombre = i.tipo === 'combo' ? i.nombre : p && !sinNombre(p.nombre) ? p.nombre : i.nombre;
    l.cant += Math.abs(i.cantidad);
    l.unidades += i.tipo === 'combo'
      ? Math.abs(i.cantidad) * i.componentes.reduce((suma, componente) => suma + componente.cantidad, 0)
      : Math.abs(i.cantidad);
    l.pendiente = l.pendiente || i.estado === 'pendiente';
    l.pendiente = l.pendiente || i.estado === 'quitando';
    m.set(clave, l);
  });
  return [...m.values()].map(l => {
    if (l.combo) return {
      ...l, precioTipo: 'combo_fijo', sub: Math.round(l.precio * l.cant * 100) / 100
    };
    const precioTipo = precioElegido[l.codigo] || 'precio_en_vivo';
    const precio = precioDe(l.codigo);
    return { ...l, precioTipo, precio, sub: precio == null ? 0 : Math.round(precio * l.cant * 100) / 100 };
  });
}
$('lista').addEventListener('click', e => {
  const boton = e.target.closest('[data-codigo][data-precio]');
  const codigo = boton && boton.dataset.codigo;
  const tipo = boton && boton.dataset.precio;
  if (codigo === undefined || !['precio_normal', 'precio_en_vivo', 'precio_mayorista'].includes(tipo)) return;
  if (boton.disabled) return;
  precioElegido[codigo] = tipo;
  pintarPedido();
  if (compActual) prepararComprobante();
  if (delta < 0) {
    const movimientos = pedido.flatMap(item => item.codigo === codigo ? item.movimientos : []);
    Promise.all(movimientos.map(guardarPrecioDescargo)).catch(error => {
      avisar('No se pudo actualizar el precio de uno o más descargos: ' + error.message);
      registrarErrorTecnico('estadisticas', 'actualizacion_de_precio_fallida', {
        codigo, mensaje: error.message
      });
      console.error('Error al actualizar el precio de descargo:', error);
    });
  }
});
function pintarPedido() {
  const ls = lineas(), cls = delta < 0 ? 's' : 'e';
  $('lista').innerHTML = ls.slice().reverse().map(l =>
    `<tr class="${cls}"><td>${esc(l.nombre)}<br><small>${esc(l.combo ? 'Combo' : l.codigo)}${l.pendiente ? ' · sincronización pendiente' : ''}</small></td>
     <td><b>${l.cant}${l.combo ? ' combo(s)' : ''}</b></td><td>${l.combo ? `<b>Precio fijo · ${fmt(l.precio)}</b>` : `<div class="precios period-control" role="group" aria-label="Precio de ${esc(l.nombre)}">${[
       ['precio_normal', 'Normal'], ['precio_en_vivo', 'TikTok'], ['precio_mayorista', 'Mayorista']
     ].map(([tipo, etiqueta]) => {
       const p = indice.get(l.codigo), valor = p && p[tipo], seleccionado = (precioElegido[l.codigo] || 'precio_en_vivo') === tipo;
       return `<button type="button" class="period-option precio-opcion${seleccionado ? ' activo' : ''}" data-codigo="${esc(l.codigo)}" data-precio="${tipo}" aria-pressed="${seleccionado}" ${valor == null || valor === '' ? 'disabled' : ''}><span>${etiqueta}</span><b>${valor == null || valor === '' ? '—' : fmt(valor)}</b></button>`;
     }).join('')}</div>`}</td><td>${fmt(l.sub)}</td>
     <td><button type="button" class="r quitar-linea" data-quitar-linea="${esc(l.combo ? `combo:${l.comboId}` : `producto:${l.codigo}`)}" aria-label="Quitar ${esc(l.nombre)} del pedido" ${l.pendiente ? 'disabled' : ''}>×</button></td></tr>`).join('');
  $('errores').innerHTML = pedido.filter(i => i.estado === 'error' || i.estado === 'error_parcial' || i.errorSync).map(i => {
    if (i.solicitudId) {
      const detalle = i.errorSync ? ` ${i.errorSync}` : '';
      return `<li class="s"><span>${esc(i.codigo)}: ${i.estado === 'error' ? 'No quedó guardado en esta laptop.' : 'Pendiente de sincronizar.'}${esc(detalle)}</span><button type="button" data-reintentar-movimiento="${esc(i.solicitudId)}">Reintentar</button></li>`;
    }
    return `<li class="s"><span>${esc(i.tipo === 'combo' ? i.nombre : i.codigo)}: ${esc(i.nombre)}</span>${i.estado === 'error' ? `<button type="button" data-quitar-error="${esc(i.id || '')}" aria-label="Quitar línea con error">×</button>` : '<b>Requiere ajuste de inventario</b>'}</li>`;
  }).join('');
  $('total').textContent = ls.reduce((a, l) => a + l.unidades, 0);
  $('totalDin').textContent = fmt(ls.reduce((a, l) => a + l.sub, 0));
  $('lblTotal').textContent = delta > 0 ? 'Total entrada (precio seleccionado)' : 'Total a pagar';
  const sp = ls.filter(l => !l.combo && l.precio == null).length;
  $('sinPrecio').textContent = sp ? `${sp} producto(s) sin precio seleccionado: no suman al total.` : '';
}
function limpiarPedidoActual() {
  clearTimeout(timerGuardado);
  timerGuardado = null;
  pedido = []; precioElegido = {}; compActual = null; limpiarCliente(); pintarPedido();
  $('modalComp').classList.add('oculto'); $('estadoPedido').textContent = ''; $('estadoPedido').className = '';
  ultimoCodigoEscaneado = ''; horaUltimoEscaneo = 0;
}
async function nuevoPedido() {
  if (cambiandoModo || cerrandoPedido) return;
  if (!pedido.length && !hayCliente()) return;
  if (!confirm('¿Cerrar este pedido y empezar uno nuevo? El inventario ya quedó registrado.')) return;
  cerrandoPedido = true;
  try {
    await cola;
    if (pedido.some(i => ['pendiente', 'quitando', 'error_parcial'].includes(i.estado)
      || (i.estado === 'error' && i.solicitudId))) {
      throw new Error('Resuelve primero la operación de inventario pendiente o incompleta.');
    }
    if (pedido.length) {
      prepararComprobante();
      await guardarPedido();
    }
    limpiarPedidoActual();
    if (!$('codigo').disabled) $('codigo').focus();
  } catch (e) {
    alert(e.message && e.message.includes('operación de inventario')
      ? e.message
      : 'No se pudo guardar el comprobante en Supabase: ' + e.message);
  } finally {
    cerrandoPedido = false;
  }
}
