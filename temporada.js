// ============================================================
// Annly · temporada.js — mensajes de temporada
//  · Agenda pública (404.html): banner que cambia solo por fecha + confeti al reservar.
//  · Panel (admin.html): saludo de fin de año con el resumen del negocio e imagen para compartir.
// Se enciende y se apaga solo por fecha (hora de Panamá). Cada negocio lo puede apagar en Perfil.
// Para otra temporada (Carnaval, San Valentín...) se agrega un bloque a TEMPORADAS.
// Para probar otra fecha, fuera de annly.app: ?temporada=2027-01-01
// ============================================================
(function () {
  const TEMPORADAS = [{
    id: 'fin-2026',
    resumen: 2026,                                       // año que resume el saludo del panel
    gracias: n => (n ? 'Gracias por elegirnos, ' + n + '.' : 'Gracias por elegirnos.') + ' ¡Feliz\u00a02027!',
    fases: [
      { desde: '2026-12-28', hasta: '2026-12-30', titulo: 'Recibe el 2027 luciendo increíble', texto: 'Reserva tu cita antes del 31.' },
      { desde: '2026-12-31', hasta: '2027-01-01', titulo: '¡Feliz Año Nuevo!', texto: 'Tu agenda 2027 ya está abierta.' },
      { desde: '2027-01-02', hasta: '2027-01-10', titulo: 'Año nuevo, nuevo look', texto: 'Reserva tu primera cita del año.' }
    ]
  }];

  const enProduccion = /^(www\.)?annly\.app$/.test(location.hostname);
  const quieto = () => !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const leer = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const guardar = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };

  function hoy() {
    const p = new URLSearchParams(location.search).get('temporada');
    if (!enProduccion && /^\d{4}-\d{2}-\d{2}$/.test(p || '')) return p;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Panama', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  function actual() {
    const d = hoy();
    for (const t of TEMPORADAS) {
      const i = t.fases.findIndex(f => d >= f.desde && d <= f.hasta);
      if (i >= 0) return { t, f: t.fases[i], clave: t.id + '_' + i };
    }
    return null;
  }

  // ---------- Agenda pública ----------
  let publicoActivo = false;

  function estilos() {
    if (document.getElementById('temporada-css')) return;
    const st = document.createElement('style');
    st.id = 'temporada-css';
    st.textContent = `
.tmp-banner{position:relative;overflow:hidden;background:var(--gold-dark);color:var(--on-gold-dark,#fff);text-align:center;padding:12px 52px;font-family:'Inter',sans-serif;}
.tmp-banner b{display:block;font-family:var(--font-heading);font-size:18px;line-height:1.25;font-weight:700;}
.tmp-banner span{display:block;font-size:13px;line-height:1.4;margin-top:2px;}
.tmp-banner button{position:absolute;right:4px;top:50%;transform:translateY(-50%);width:44px;height:44px;border:0;background:none;color:inherit;font-size:24px;line-height:1;cursor:pointer;z-index:2;display:flex;align-items:center;justify-content:center;}
.tmp-banner i.d{position:absolute;width:12px;height:12px;background:currentColor;clip-path:polygon(50% 0,60% 40%,100% 50%,60% 60%,50% 100%,40% 60%,0 50%,40% 40%);opacity:.2;animation:tmpDestello 2.8s ease-in-out infinite;pointer-events:none;}
@keyframes tmpDestello{0%,100%{opacity:.12;transform:scale(.6);}50%{opacity:.65;transform:scale(1);}}
.tmp-gracias{font-family:var(--font-heading);font-size:16px;font-weight:700;color:var(--gold-dark-txt,var(--gold-dark));margin:0 0 1rem;}
#tmp-confeti{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:1200;}
@media(prefers-reduced-motion:reduce){.tmp-banner i.d{animation:none;opacity:.35;}}`;
    document.head.appendChild(st);
  }

  function pintarBanner(a) {
    const b = window.ANNLY_BUSINESS;
    const clave = 'annly_tmp_' + b.id + '_' + a.clave;
    if (leer(clave) === '1') return;
    const el = document.createElement('div');
    el.className = 'tmp-banner';
    el.setAttribute('role', 'region');
    el.setAttribute('aria-label', 'Mensaje de temporada');
    // Destellos solo a los lados, para que no pasen por encima del texto
    [[3, 18], [8, 62], [13, 30], [84, 58], [88, 14], [78, 20]].forEach(([x, y], i) => {
      const d = document.createElement('i');
      d.className = 'd'; d.style.cssText = `left:${x}%;top:${y}%;animation-delay:${i * .45}s`;
      el.appendChild(d);
    });
    const t = document.createElement('b'); t.textContent = a.f.titulo;
    const s = document.createElement('span'); s.textContent = a.f.texto;
    const x = document.createElement('button');
    x.type = 'button'; x.setAttribute('aria-label', 'Cerrar mensaje'); x.textContent = '×';
    x.onclick = () => { guardar(clave, '1'); el.remove(); };
    el.append(t, s, x);
    document.querySelector('.hdr').before(el);
  }

  async function iniciarPublico() {
    const a = actual();
    if (!a) return;
    await window.AnnlyReady;
    const b = window.ANNLY_BUSINESS;
    if (!b || b.tipo_negocio === 'pedidos') return;
    if (!await Sheets.mensajesTemporadaActivos()) return;
    publicoActivo = true;
    estilos();
    pintarBanner(a);
  }

  function confeti() {
    if (quieto()) return;
    const cv = document.createElement('canvas');
    cv.id = 'tmp-confeti';
    const W = cv.width = innerWidth, H = cv.height = innerHeight, g = cv.getContext('2d');
    document.body.appendChild(cv);
    const col = ['#E9C46A', '#F6DE9B', '#C9972F', '#FFF3CF'];
    const ps = Array.from({ length: 90 }, () => ({
      x: Math.random() * W, y: -20 - Math.random() * H * .5, vy: 220 + Math.random() * 260, vx: (Math.random() - .5) * 70,
      w: 5 + Math.random() * 6, h: 8 + Math.random() * 7, r: Math.random() * 6, vr: (Math.random() - .5) * 9, c: col[Math.floor(Math.random() * col.length)]
    }));
    const t0 = performance.now(); let ant = t0;
    (function paso(t) {
      const dt = Math.min(.05, Math.max(0, (t - ant) / 1000)), e = t - t0; ant = t;
      if (e > 3400) { cv.remove(); return; }
      g.clearRect(0, 0, W, H);
      g.globalAlpha = e > 2600 ? Math.max(0, 1 - (e - 2600) / 800) : 1;
      ps.forEach(p => {
        p.y += p.vy * dt; p.x += p.vx * dt; p.r += p.vr * dt;
        g.save(); g.translate(p.x, p.y); g.rotate(p.r); g.scale(1, Math.cos(p.r * 1.7)); g.fillStyle = p.c; g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h); g.restore();
      });
      requestAnimationFrame(paso);
    })(t0);
  }

  // La llama agenda.js cuando la cita ya quedó guardada. Nunca debe afectar la reserva.
  function celebrar(nombre) {
    try {
      const a = actual();
      if (!publicoActivo || !a) return;
      const sub = document.querySelector('#form-body .success-wrap .s-sub');
      if (!sub) return;
      const p = document.createElement('p');
      p.className = 'tmp-gracias';
      p.textContent = a.t.gracias(String(nombre || '').trim().split(/\s+/)[0]);
      sub.after(p);
      confeti();
    } catch (e) { console.error('Mensaje de temporada:', e); }
  }

  // ---------- Panel: saludo con el resumen del año ----------
  const MIN_CITAS = 10;   // con menos citas se saluda sin cifras
  const cacheResumen = {};
  const plural = (n, s) => n.toLocaleString('en-US') + ' ' + s + (n === 1 ? '' : 's');

  async function pintarSaludo() {
    const el = document.getElementById('saludo-anual');
    if (!el) return;
    el.hidden = true;
    const a = actual(), b = window.ANNLY_BUSINESS;
    if (!a || !a.t.resumen || !b || b.tipo_negocio === 'pedidos') return;
    const clave = 'annly_saludo_' + b.id + '_' + a.t.id;
    if (leer(clave) === '1') return;
    let r;
    try { r = cacheResumen[b.id] || (cacheResumen[b.id] = await Sheets.getResumenAnual(a.t.resumen)); }
    catch (e) { console.error('Resumen del año:', e); return; }
    if (!window.ANNLY_BUSINESS || window.ANNLY_BUSINESS.id !== b.id) return;   // cambió de negocio mientras cargaba
    const cifras = r.citas >= MIN_CITAS, anio = a.t.resumen;
    el.innerHTML = `<div class="sa-txt"><h3></h3><p></p><div class="sa-btns"><button type="button" class="sa-btn">Descargar imagen</button><button type="button" class="sa-link">Ocultar</button></div><small role="status"></small></div>`;
    el.querySelector('h3').textContent = 'Gracias por crecer con Annly';
    el.querySelector('p').textContent = cifras
      ? `En ${anio} atendiste ${plural(r.citas, 'cita')} de ${plural(r.clientes, 'cliente')} con Annly. ¡Vamos por un gran ${anio + 1}!`
      : `Que el ${anio + 1} llegue con la agenda llena. ¡Feliz Año Nuevo!`;
    el.querySelector('.sa-link').onclick = () => { guardar(clave, '1'); el.hidden = true; };
    const btn = el.querySelector('.sa-btn'), msg = el.querySelector('small');
    // En el celular se abre el menú de compartir (Instagram, WhatsApp); en la computadora se descarga
    const tactil = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches && navigator.canShare);
    if (tactil) btn.textContent = 'Compartir imagen';
    btn.onclick = async () => {
      btn.disabled = true; msg.textContent = '';
      try {
        const blob = await imagen(b, cifras ? r : null, anio);
        const nombre = 'feliz-' + (anio + 1) + '-' + b.slug + '.png';
        const archivo = new File([blob], nombre, { type: 'image/png' });
        if (tactil && navigator.canShare({ files: [archivo] })) await navigator.share({ files: [archivo] });
        else {
          const l = document.createElement('a');
          l.href = URL.createObjectURL(blob); l.download = nombre;
          document.body.appendChild(l); l.click(); l.remove(); setTimeout(() => URL.revokeObjectURL(l.href), 3000);
          msg.textContent = 'Imagen descargada. Súbela a tus historias o a tu estado de WhatsApp.';
        }
      } catch (e) {
        if (!e || e.name !== 'AbortError') { console.error(e); msg.textContent = 'No se pudo crear la imagen. Intenta de nuevo.'; }
      }
      btn.disabled = false;
    };
    el.hidden = false;
  }

  // Imagen vertical (1080x1920) para historias, con los colores y el logo del negocio
  const rgb = h => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || '').trim()); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
  const lum = c => { const v = c.map(x => { x /= 255; return x <= .03928 ? x / 12.92 : Math.pow((x + .055) / 1.055, 2.4); }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
  const oscurecer = (c, max) => { let i = 0; while (lum(c) > max && i++ < 40) c = c.map(v => v * .92); return c; };
  const css = c => 'rgb(' + c.map(Math.round).join(',') + ')';

  function cargarLogo(url) {
    return new Promise(ok => {
      if (!url) return ok(null);
      const i = new Image(); i.crossOrigin = 'anonymous';
      const fin = v => { clearTimeout(t); ok(v); }, t = setTimeout(() => ok(null), 6000);
      i.onload = () => fin(i.naturalWidth ? i : null); i.onerror = () => fin(null);
      i.src = url + (url.includes('?') ? '&' : '?') + 'img=1';   // evita reusar una copia en caché sin CORS
    });
  }
  function ajustar(g, txt, peso, tam, fam, max) {
    do { g.font = `${peso} ${tam}px ${fam}`; tam -= 2; } while (g.measureText(txt).width > max && tam > 24);
  }
  async function imagen(b, r, anio) {
    const W = 1080, H = 1920, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const g = cv.getContext('2d'), sans = "'DM Sans',sans-serif", serif = "'Playfair Display',serif", oro = '#F2D48F';
    try { await Promise.all([document.fonts.load('700 80px "Playfair Display"'), document.fonts.load('700 40px "DM Sans"')]); } catch (e) {}
    const logo = await cargarLogo(b.logo_url);
    const p = rgb(b.color_primario) || [124, 58, 237], s = rgb(b.color_secundario) || [91, 33, 182];
    const f = g.createLinearGradient(0, 0, 0, H);
    f.addColorStop(0, css(oscurecer(p, .1))); f.addColorStop(1, css(oscurecer(s, .035)));
    g.fillStyle = f; g.fillRect(0, 0, W, H);
    // Destellos fijos en los bordes: la imagen sale igual cada vez
    g.fillStyle = oro;
    [[110, 260, 26], [210, 420, 12], [940, 230, 18], [985, 480, 30], [860, 360, 9], [90, 900, 14], [1000, 980, 14], [130, 1500, 28], [950, 1540, 22], [240, 1640, 10], [840, 1660, 12]].forEach(([x, y, t]) => {
      g.beginPath();
      for (let k = 0; k < 8; k++) { const q = k % 2 ? t * .22 : t, an = k * Math.PI / 4; g.lineTo(x + Math.cos(an) * q, y + Math.sin(an) * q); }
      g.fill();
    });
    g.textAlign = 'center';
    if (logo) {
      const R = 115, cy = 400, k = Math.min(200 / logo.naturalWidth, 200 / logo.naturalHeight), w = logo.naturalWidth * k, h = logo.naturalHeight * k;
      g.beginPath(); g.arc(W / 2, cy, R, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
      g.save(); g.beginPath(); g.arc(W / 2, cy, R, 0, Math.PI * 2); g.clip(); g.drawImage(logo, W / 2 - w / 2, cy - h / 2, w, h); g.restore();
    }
    g.fillStyle = '#fff';
    ajustar(g, b.nombre || '', 700, 50, sans, 860); g.fillText(b.nombre || '', W / 2, 610);
    let y;
    if (r) {
      g.font = `700 78px ${serif}`; g.fillText(`Gracias por este ${anio}`, W / 2, 800);
      [[r.citas, r.citas === 1 ? 'cita' : 'citas', 330], [r.clientes, r.clientes === 1 ? 'cliente' : 'clientes', 750]].forEach(([n, t, x]) => {
        g.fillStyle = oro; ajustar(g, n.toLocaleString('en-US'), 700, 190, serif, 390); g.fillText(n.toLocaleString('en-US'), x, 1060);
        g.fillStyle = '#fff'; g.font = `500 44px ${sans}`; g.fillText(t, x, 1135);
      });
      y = 1350;
    } else {
      g.font = `700 78px ${serif}`; g.fillText(`Gracias por este ${anio}`, W / 2, 860);
      y = 1090;
    }
    g.fillStyle = oro; g.font = `700 124px ${serif}`; g.fillText(`¡Feliz ${anio + 1}!`, W / 2, y);
    g.fillStyle = '#fff'; g.font = `500 42px ${sans}`; g.fillText('Reserva tu próxima cita en línea', W / 2, y + 110);
    const link = 'annly.app/' + b.slug; ajustar(g, link, 700, 44, sans, 860); g.fillText(link, W / 2, y + 175);
    return await new Promise((ok, no) => cv.toBlob(x => x ? ok(x) : no(new Error('Sin imagen')), 'image/png'));
  }

  window.AnnlyTemporada = { celebrar, pintarSaludo, _imagen: imagen };
  if (document.getElementById('serviceList')) iniciarPublico().catch(e => console.error('Mensaje de temporada:', e));
})();
