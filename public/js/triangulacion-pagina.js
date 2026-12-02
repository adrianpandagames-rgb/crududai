import { parseSearchCoordinates } from './coordenadas.js?v=1';
import { destination } from './planeacion-geometry.js?v=7';
import { contorno, cubre, distanciaYRumbo, esCirculo, leerLista, triangular } from './triangulacion.js?v=1';

// Everything stays in this page: the antennas are typed by hand and never sent to the server.
const byId = (id) => document.getElementById(id);
const COLORES = ['#1f77b4', '#d62728', '#2ca02c', '#ff7f0e', '#17becf', '#8c564b', '#e377c2', '#7f7f7f', '#bcbd22', '#393b79'];
const ZONA = '#6e3fc4';
const color = (i) => COLORES[i % COLORES.length];
const fijo = (n, d = 6) => Number(n).toFixed(d);
const metros = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`);
const area = (m2) => (m2 >= 1e6 ? `${(m2 / 1e6).toFixed(2)} km²` : `${Math.round(m2).toLocaleString('es-MX')} m²`);
const escapar = (texto) => String(texto ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function mensaje(texto, tipo = 'info') {
  const caja = byId('triStatus');
  caja.className = `alert alert-${tipo}`;
  caja.textContent = texto;
}

function descargar(nombre, contenido, tipo) {
  const url = URL.createObjectURL(new Blob([contenido], { type: tipo }));
  const link = document.createElement('a');
  link.href = url;
  link.download = nombre;
  link.click();
  window.registrarExportacion?.(nombre);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

if (!window.L) {
  mensaje('No fue posible cargar el mapa. Revisa tu conexión y recarga la página.', 'danger');
} else {
  const antenas = [];
  let resultado = triangular([]);
  const map = L.map('planningMap').setView([29.0729, -110.9559], 12);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    referrerPolicy: 'strict-origin-when-cross-origin',
    maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  }).addTo(map);
  L.control.scale({ imperial: false }).addTo(map);
  const capa = L.featureGroup().addTo(map);

  map.on('click', (event) => {
    byId('triCoord').value = `${fijo(event.latlng.lat)}, ${fijo(event.latlng.lng)}`;
    byId('triAzimut').focus();
  });

  const marcador = (texto, fondo, forma = '') => L.divIcon({
    className: '', iconSize: [26, 26], iconAnchor: [13, 13],
    html: `<span class="tri-marcador ${forma}" style="background:${fondo}">${texto}</span>`,
  });

  function dibujar() {
    capa.clearLayers();
    antenas.forEach((a, i) => {
      const c = color(i);
      L.polygon(contorno(a), { color: c, weight: 2, fillColor: c, fillOpacity: 0.12, dashArray: esCirculo(a) ? '6 6' : null, interactive: false }).addTo(capa);
      if (!esCirculo(a) && byId('triLineas').checked) {
        L.polyline([[a.lat, a.lng], destination(a.lat, a.lng, a.azimut, a.alcance)], { color: c, weight: 2, dashArray: '8 6', interactive: false }).addTo(capa);
      }
      L.marker([a.lat, a.lng], { icon: marcador(i + 1, c) })
        .bindTooltip(`${i + 1}. ${escapar(a.nombre || 'Antena')} · ${esCirculo(a) ? 'sin azimut' : `${a.azimut}°`} · ${metros(a.alcance)}`)
        .addTo(capa);
    });
    if (resultado.zona) {
      L.polygon(resultado.zona, { color: ZONA, weight: 3, fillColor: ZONA, fillOpacity: 0.35, interactive: false }).addTo(capa);
      L.marker(resultado.centro, { icon: marcador('★', ZONA, 'is-centro') })
        .bindTooltip(`Centro de la zona común: ${fijo(resultado.centro[0])}, ${fijo(resultado.centro[1])}`).addTo(capa);
    }
    if (byId('triCruces').checked) {
      resultado.cruces.forEach(({ antenas: [i, j], lat, lng }) => {
        L.circleMarker([lat, lng], { radius: 5, color: '#111', weight: 1.5, fillColor: '#ffd400', fillOpacity: 1 })
          .bindTooltip(`Cruce de azimuts ${i + 1} y ${j + 1}: ${fijo(lat)}, ${fijo(lng)}`).addTo(capa);
      });
    }
    if (resultado.puntoAzimuts) {
      const { lat, lng } = resultado.puntoAzimuts;
      L.marker([lat, lng], { icon: marcador('', '#111', 'is-rombo') })
        .bindTooltip(`Punto por azimuts: ${fijo(lat)}, ${fijo(lng)}`).addTo(capa);
    }
  }

  function coordenadaHtml(lat, lng) {
    const texto = `${fijo(lat)}, ${fijo(lng)}`;
    return `<span class="font-monospace">${texto}</span>
      <button type="button" class="btn btn-sm btn-outline-secondary py-0 ms-1" data-copiar="${texto}">Copiar</button>
      <a class="btn btn-sm btn-outline-secondary py-0 ms-1" target="_blank" rel="noopener noreferrer"
        href="https://www.google.com/maps?q=${lat},${lng}">Google Maps</a>`;
  }

  // From each antenna to a point: how far, in which direction, and whether its coverage reaches it.
  function tablaHacia(lat, lng) {
    const filas = antenas.map((a, i) => {
      const { distancia, rumbo } = distanciaYRumbo(a.lat, a.lng, lat, lng);
      const desvio = esCirculo(a) ? '—' : `${Math.round(Math.abs(((rumbo - a.azimut + 540) % 360) - 180))}°`;
      return `<tr><td><span class="tri-punto" style="background:${color(i)}"></span>${i + 1}</td><td>${metros(distancia)}</td>
        <td>${Math.round(rumbo)}°</td><td>${desvio}</td><td>${cubre(a, lat, lng) ? 'Sí' : '<strong class="text-danger">No</strong>'}</td></tr>`;
    }).join('');
    return `<table class="table table-sm mb-2"><thead><tr><th>Antena</th><th>Distancia</th><th>Rumbo</th><th>Desvío del azimut</th><th>Lo cubre</th></tr></thead><tbody>${filas}</tbody></table>`;
  }

  function mostrarResultado() {
    const caja = byId('triResultado');
    if (antenas.length < 2) {
      caja.innerHTML = '<p class="small text-muted mb-0">Agrega al menos dos antenas.</p>';
      return;
    }
    const partes = [];
    if (resultado.zona) {
      partes.push(`<div class="tri-bloque"><strong style="color:${ZONA}">★ Zona común de las ${antenas.length} antenas</strong>
        <p class="small mb-1">Área: ${area(resultado.area)}. Centro (ubicación estimada): ${coordenadaHtml(...resultado.centro)}</p>
        ${tablaHacia(...resultado.centro)}</div>`);
    } else {
      const fuera = resultado.sinTraslape.map((i) => i + 1);
      partes.push(`<div class="tri-bloque tri-aviso"><strong>No hay una zona donde se traslapen todas las antenas.</strong>
        <p class="small mb-1">${fuera.length ? `No se traslapa con ninguna otra: antena ${fuera.join(', ')}. Revisa su coordenada, azimut o alcance. ` : ''}
        Pares que sí se traslapan: ${resultado.traslapes.length ? resultado.traslapes.map(([i, j]) => `${i + 1}–${j + 1}`).join(', ') : 'ninguno'}.
        Prueba con un alcance mayor o una apertura más amplia.</p></div>`);
    }
    if (resultado.puntoAzimuts) {
      const { lat, lng } = resultado.puntoAzimuts;
      partes.push(`<div class="tri-bloque"><strong>◆ Punto por azimuts</strong>
        <p class="small mb-1">${coordenadaHtml(lat, lng)}</p>${tablaHacia(lat, lng)}
        ${resultado.centro ? `<p class="small text-muted mb-0">A ${metros(distanciaYRumbo(lat, lng, ...resultado.centro).distancia)} del centro de la zona común.</p>` : ''}</div>`);
    }
    if (resultado.cruces.length) {
      partes.push(`<div class="tri-bloque"><strong>Cruces de azimut dentro del alcance</strong><ul class="small mb-0">${resultado.cruces
        .map(({ antenas: [i, j], lat, lng }) => `<li>${i + 1} y ${j + 1}: ${coordenadaHtml(lat, lng)}</li>`).join('')}</ul></div>`);
    } else if (antenas.filter((a) => !esCirculo(a)).length >= 2) {
      partes.push('<p class="small text-muted mb-0">Las líneas de azimut no se cruzan dentro del alcance de las antenas.</p>');
    }
    caja.innerHTML = partes.join('');
  }

  function mostrarTabla() {
    const cuerpo = byId('triAntenas');
    if (!antenas.length) {
      cuerpo.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">Sin antenas.</td></tr>';
    } else {
      cuerpo.innerHTML = antenas.map((a, i) => `<tr data-indice="${i}">
        <td><span class="tri-punto" style="background:${color(i)}"></span>${i + 1}</td>
        <td><button type="button" class="btn btn-link btn-sm p-0 text-start" data-centrar="${i}">${escapar(a.nombre || 'Antena')}</button>
          <div class="small text-muted font-monospace">${fijo(a.lat)}, ${fijo(a.lng)}</div></td>
        <td><input type="number" class="form-control form-control-sm tri-num" data-campo="azimut" min="0" max="360" step="any" value="${a.azimut ?? ''}" placeholder="—" aria-label="Azimut de la antena ${i + 1}"></td>
        <td><input type="number" class="form-control form-control-sm tri-num" data-campo="alcance" min="1" max="100000" step="1" value="${a.alcance}" aria-label="Alcance de la antena ${i + 1}"></td>
        <td><input type="number" class="form-control form-control-sm tri-num" data-campo="apertura" min="1" max="180" step="1" value="${a.apertura}" aria-label="Apertura de la antena ${i + 1}"></td>
        <td><button type="button" class="btn btn-sm btn-outline-danger" data-quitar="${i}" aria-label="Quitar antena ${i + 1}" title="Quitar"><i class="bi bi-trash3" aria-hidden="true"></i></button></td>
      </tr>`).join('');
    }
    ['triExportar', 'triKml', 'triLimpiar', 'triVer'].forEach((id) => { byId(id).disabled = !antenas.length; });
  }

  function recalcular({ tabla = true } = {}) {
    resultado = triangular(antenas);
    if (tabla) mostrarTabla();
    dibujar();
    mostrarResultado();
    if (antenas.length < 2) mensaje('Agrega al menos dos antenas con su coordenada, azimut y alcance para calcular la zona probable.');
    else if (resultado.zona) mensaje(`Zona común encontrada: ${area(resultado.area)}. Ubicación estimada en su centro.`, 'success');
    else mensaje('Las coberturas no se traslapan todas. Revisa los datos o amplía el alcance.', 'warning');
  }

  const verTodo = () => { if (capa.getLayers().length) map.fitBounds(capa.getBounds(), { padding: [30, 30] }); };

  byId('triForm').addEventListener('submit', (event) => {
    event.preventDefault();
    let coordenada;
    try {
      coordenada = parseSearchCoordinates(byId('triCoord').value);
    } catch (error) {
      mensaje(error.message, 'danger');
      return;
    }
    if (!coordenada) {
      mensaje('Escribe la coordenada como 29.0729, -110.9559 o en grados, minutos y segundos.', 'danger');
      return;
    }
    const textoAzimut = byId('triAzimut').value.trim();
    const azimut = textoAzimut === '' ? null : Number(textoAzimut);
    const alcance = Number(byId('triAlcance').value);
    if (azimut !== null && !(azimut >= 0 && azimut <= 360)) {
      mensaje('El azimut va de 0 a 360 grados.', 'danger');
      return;
    }
    if (!(alcance > 0 && alcance <= 100000)) {
      mensaje('El alcance va de 1 a 100000 metros.', 'danger');
      return;
    }
    antenas.push({
      lat: coordenada.latitude ?? coordenada.lat, lng: coordenada.longitude ?? coordenada.lng,
      azimut: azimut === null ? null : azimut % 360, alcance, apertura: Number(byId('triApertura').value),
      nombre: byId('triNombre').value.trim(),
    });
    byId('triCoord').value = '';
    byId('triAzimut').value = '';
    byId('triNombre').value = '';
    recalcular();
    verTodo();
    byId('triCoord').focus();
  });

  byId('triPegar').addEventListener('click', () => {
    const { antenas: nuevas, errores } = leerLista(byId('triLista').value, {
      alcance: Number(byId('triAlcance').value) || 1000, apertura: Number(byId('triApertura').value) || 90,
    });
    // An opening above 180° in the list means all around: the antenna is drawn as a circle.
    nuevas.forEach((a) => antenas.push(a.apertura > 180 ? { ...a, azimut: null, apertura: 90, nombre: '' } : { ...a, nombre: '' }));
    if (nuevas.length) {
      byId('triLista').value = errores.length ? byId('triLista').value : '';
      recalcular();
      verTodo();
    }
    if (errores.length) mensaje(`${nuevas.length} antena(s) agregada(s). ${errores.join(' ')}`, 'warning');
    else if (!nuevas.length) mensaje('No se encontró ninguna antena en la lista.', 'danger');
  });

  byId('triAntenas').addEventListener('change', (event) => {
    const campo = event.target.dataset.campo;
    if (!campo) return;
    const antena = antenas[Number(event.target.closest('tr').dataset.indice)];
    const valor = event.target.value.trim();
    if (campo === 'azimut') {
      const n = Number(valor);
      antena.azimut = valor === '' || !(n >= 0 && n <= 360) ? null : n % 360;
    } else {
      const n = Number(valor);
      const maximo = campo === 'alcance' ? 100000 : 180;
      if (n > 0 && n <= maximo) antena[campo] = n;
    }
    recalcular({ tabla: false });
  });

  byId('triAntenas').addEventListener('click', (event) => {
    const quitar = event.target.closest('[data-quitar]');
    const centrar = event.target.closest('[data-centrar]');
    if (quitar) {
      antenas.splice(Number(quitar.dataset.quitar), 1);
      recalcular();
    } else if (centrar) {
      const a = antenas[Number(centrar.dataset.centrar)];
      map.fitBounds(L.polygon(contorno(a)).getBounds(), { padding: [30, 30] });
    }
  });

  byId('triResultado').addEventListener('click', async (event) => {
    const boton = event.target.closest('[data-copiar]');
    if (!boton) return;
    try {
      await navigator.clipboard.writeText(boton.dataset.copiar);
      boton.textContent = 'Copiado';
      setTimeout(() => { boton.textContent = 'Copiar'; }, 1500);
    } catch {
      mensaje('No se pudo copiar. Selecciona la coordenada y cópiala a mano.', 'warning');
    }
  });

  byId('triLineas').addEventListener('change', dibujar);
  byId('triCruces').addEventListener('change', dibujar);
  byId('triVer').addEventListener('click', verTodo);
  byId('triLimpiar').addEventListener('click', async () => {
    if (!await window.confirmToast('¿Quitar todas las antenas?', { action: 'Quitar' })) return;
    antenas.length = 0;
    recalcular();
  });

  const fecha = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const csvCelda = (v) => (/[",\n;]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));

  byId('triExportar').addEventListener('click', () => {
    const filas = [['Tipo', 'Número', 'Nombre', 'Latitud', 'Longitud', 'Azimut', 'Alcance (m)', 'Apertura', 'Área (m²)']];
    antenas.forEach((a, i) => filas.push(['Antena', i + 1, a.nombre, fijo(a.lat), fijo(a.lng), a.azimut ?? '', a.alcance, esCirculo(a) ? 360 : a.apertura, '']));
    if (resultado.centro) filas.push(['Centro de la zona común', '', '', fijo(resultado.centro[0]), fijo(resultado.centro[1]), '', '', '', Math.round(resultado.area)]);
    if (resultado.puntoAzimuts) filas.push(['Punto por azimuts', '', '', fijo(resultado.puntoAzimuts.lat), fijo(resultado.puntoAzimuts.lng), '', '', '', '']);
    resultado.cruces.forEach(({ antenas: [i, j], lat, lng }) => filas.push(['Cruce de azimuts', `${i + 1}-${j + 1}`, '', fijo(lat), fijo(lng), '', '', '', '']));
    descargar(`Triangulacion-${fecha()}.csv`, `﻿${filas.map((f) => f.map(csvCelda).join(',')).join('\r\n')}\r\n`, 'text/csv;charset=utf-8');
  });

  byId('triKml').addEventListener('click', () => {
    const coords = (puntos) => [...puntos, puntos[0]].map(([lat, lng]) => `${fijo(lng)},${fijo(lat)},0`).join(' ');
    const poligono = (nombre, puntos, estilo) => `<Placemark><name>${escapar(nombre)}</name><styleUrl>#${estilo}</styleUrl><Polygon><outerBoundaryIs><LinearRing><coordinates>${coords(puntos)}</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>`;
    const punto = (nombre, lat, lng, estilo) => `<Placemark><name>${escapar(nombre)}</name><styleUrl>#${estilo}</styleUrl><Point><coordinates>${fijo(lng)},${fijo(lat)},0</coordinates></Point></Placemark>`;
    const kmlColor = (hex, alfa) => `${alfa}${hex.slice(5, 7)}${hex.slice(3, 5)}${hex.slice(1, 3)}`;
    const estilos = antenas.map((_, i) => `<Style id="a${i}"><LineStyle><color>${kmlColor(color(i), 'ff')}</color><width>2</width></LineStyle><PolyStyle><color>${kmlColor(color(i), '33')}</color></PolyStyle></Style>`).join('')
      + `<Style id="zona"><LineStyle><color>${kmlColor(ZONA, 'ff')}</color><width>3</width></LineStyle><PolyStyle><color>${kmlColor(ZONA, '66')}</color></PolyStyle></Style><Style id="punto"><IconStyle><scale>1.1</scale></IconStyle></Style>`;
    const partes = antenas.flatMap((a, i) => {
      const nombre = `${i + 1}. ${a.nombre || 'Antena'}`;
      return [punto(nombre, a.lat, a.lng, `a${i}`), poligono(`Cobertura ${nombre}`, contorno(a), `a${i}`)];
    });
    if (resultado.zona) {
      partes.push(poligono('Zona común', resultado.zona, 'zona'), punto('Centro de la zona común', ...resultado.centro, 'punto'));
    }
    if (resultado.puntoAzimuts) partes.push(punto('Punto por azimuts', resultado.puntoAzimuts.lat, resultado.puntoAzimuts.lng, 'punto'));
    const kml = `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Triangulación</name>${estilos}${partes.join('')}</Document></kml>`;
    descargar(`Triangulacion-${fecha()}.kml`, kml, 'application/vnd.google-earth.kml+xml');
  });
}
