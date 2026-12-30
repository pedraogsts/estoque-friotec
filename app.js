/* Controle de Estoque de Peças — versão em nuvem (Supabase), sem build */
(function () {
  'use strict';

  const cfg = window.ESTOQUE_CONFIG || {};
  if (!window.supabase || !cfg.url || !cfg.key) {
    document.body.innerHTML = '<div class="auth-screen"><div class="auth-card"><h1>Configuração ausente</h1><p class="hint" style="margin-top:8px">Verifique supabase-config.js e supabase.js.</p></div></div>';
    return;
  }
  const sb = window.supabase.createClient(cfg.url, cfg.key);

  const state = {
    view: 'dashboard',
    items: [],
    movements: [],
    people: [],
    quick: '',
    filters: { buscaTipo: 'todos', buscaCodigo: '', movTipo: '', movCodigo: '', movQuem: '', movClasse: '', movDe: '', movAte: '', pecasFiltro: 'todas' },
    selectedCode: null,
    settings: null,
    openBoxes: new Set(),
    limit: 40,
    admin: false,
    user: null,
    profile: null,
    profiles: [],
    syncChannel: null,
    pollTimer: null
  };
  let lastSyncAt = 0;
  let reloadSeq = 0;
  let syncTimer = null;
  let starting = null;

  /* ------------------------------- Dados (nuvem) ------------------------------- */
  async function q(promise) {
    const res = await promise;
    if (res && res.error) throw new Error(res.error.message || 'Erro no servidor.');
    return res ? res.data : null;
  }
  const rowOf = (v) => (Array.isArray(v) ? v[0] : v);

  async function ensurePerson(nome, categoria, nivel) {
    const data = await q(sb.rpc('ensure_person', { p_nome: nome, p_categoria: categoria || null, p_nivel: nivel || null }));
    return rowOf(data);
  }

  function normalizeImported(data) {
    const num = (v) => (v === '' || v == null ? 0 : Number(v) || 0);
    const str = (v) => (v == null ? '' : String(v).trim());
    const items = (data.items || []).map((x, i) => ({
      id: i + 1,
      codigo: str(x.codigo),
      descricao: str(x.descricao),
      cor: str(x.cor),
      qtdInicial: num(x.qtdInicial != null ? x.qtdInicial : x.saldo),
      avisoAntigo: str(x.avisoAntigo != null ? x.avisoAntigo : x.aviso)
    }));
    const movements = (data.movements || []).map((x, i) => ({
      id: i + 1,
      data: str(x.data) || todayISO(),
      codigo: str(x.codigo),
      tipo: str(x.tipo),
      quantidade: num(x.quantidade),
      quem: str(x.quem),
      observacao: str(x.observacao),
      categoria: str(x.categoria),
      nivel: str(x.nivel)
    }));
    const people = (data.people || []).map((x, i) => ({ id: i + 1, nome: str(x.nome), categoria: str(x.categoria), nivel: str(x.nivel) }));
    return { items, movements, people };
  }

  function normalizeSettings(s) {
    const n = { ...DEFAULT_SETTINGS, ...(s || {}) };
    const lines = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((v) => String(v).trim()).filter((v) => v && v !== CLIENTE))];
    n.appName = String(n.appName || '').trim() || DEFAULT_SETTINGS.appName;
    n.subtitle = String(n.subtitle || '').trim() || DEFAULT_SETTINGS.subtitle;
    n.color = /^#[0-9a-fA-F]{6}$/.test(String(n.color || '')) ? String(n.color) : DEFAULT_SETTINGS.color;
    n.categorias = lines(n.categorias);
    if (!n.categorias.length) n.categorias = [...DEFAULT_SETTINGS.categorias];
    n.niveis = lines(n.niveis);
    if (!n.niveis.length) n.niveis = [...DEFAULT_SETTINGS.niveis];
    return n;
  }

  async function replaceAll(data) {
    const clean = normalizeImported(data);
    const settings = data.settings ? normalizeSettings(data.settings) : null;
    await q(sb.rpc('admin_replace_all', {
      p_items: clean.items,
      p_movements: clean.movements,
      p_people: clean.people,
      p_settings: settings
    }));
    await reload();
    if (settings) await loadSettings();
  }

  async function reload() {
    const seq = ++reloadSeq;
    const [items, movements, people] = await Promise.all([
      q(sb.from('items').select('*').order('id', { ascending: true })),
      q(sb.from('movements').select('*').order('id', { ascending: true })),
      q(sb.from('people').select('*').order('id', { ascending: true }))
    ]);
    if (seq !== reloadSeq) return;
    state.items = items || [];
    state.movements = movements || [];
    state.people = people || [];
    lastSyncAt = Date.now();
    compute();
  }

  /* --------------------------------- Sessão --------------------------------- */
  function showAuth(message) {
    $('#appShell').hidden = true;
    $('#authScreen').hidden = false;
    const err = $('#authError');
    err.textContent = message || '';
    err.hidden = !message;
    const email = $('#authEmail');
    setTimeout(() => { if (!email.value) email.focus(); else $('#authPass').focus(); }, 30);
  }

  function traduzErroAuth(msg) {
    const m = String(msg || '');
    if (/Invalid login credentials/i.test(m)) return 'E-mail ou senha incorretos.';
    if (/Email not confirmed/i.test(m)) return 'E-mail ainda não confirmado. Fale com o administrador.';
    if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return 'Sem conexão com o servidor. Verifique a internet.';
    if (/rate limit|too many/i.test(m)) return 'Muitas tentativas. Aguarde um pouco e tente de novo.';
    return 'Não foi possível entrar: ' + m;
  }

  async function loadProfiles() {
    state.profiles = (await q(sb.from('profiles').select('*').order('createdAt', { ascending: true }))) || [];
  }

  async function refreshProfile() {
    if (!state.user) return;
    const rows = await q(sb.from('profiles').select('*').eq('id', state.user.id).limit(1));
    const p = rows && rows[0];
    if (!p) return;
    state.profile = p;
    state.admin = p.role === 'admin';
    updateUserUI();
  }

  async function refreshProfiles() {
    if (!state.user) return;
    try {
      const wasAdmin = state.admin;
      await refreshProfile();
      if (state.admin || wasAdmin) await loadProfiles();
      if (wasAdmin && !state.admin && state.view === 'admin') {
        state.view = 'dashboard';
        document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === 'dashboard'));
        $('#viewTitle').textContent = VIEW_META.dashboard[0];
      }
      if (state.summary) render();
    } catch (e) { console.warn(e); }
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      if (!state.user) return;
      try {
        await loadSettings();
        await reload();
        if (state.admin) await loadProfiles();
        if (state.user && state.summary) render();
      } catch (e) { console.warn('Falha ao sincronizar:', e); }
    }, 200);
  }

  function subscribeRealtime() {
    if (state.syncChannel) return;
    const channel = sb.channel('estoque-sync');
    ['items', 'movements', 'people', 'app_settings', 'profiles'].forEach((table) => {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, () => {
        if (table === 'profiles') refreshProfiles();
        else scheduleSync();
      });
    });
    channel.subscribe();
    state.syncChannel = channel;
    if (!state.pollTimer) {
      state.pollTimer = setInterval(() => { if (!document.hidden && state.user) scheduleSync(); }, 45000);
    }
  }

  function resetSession() {
    if (state.syncChannel) {
      try { sb.removeChannel(state.syncChannel); } catch (e) {}
      state.syncChannel = null;
    }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    clearTimeout(syncTimer);
    state.user = null; state.profile = null; state.admin = false; state.profiles = [];
    state.items = []; state.movements = []; state.people = []; state.rows = []; state.movementsSorted = []; state.summary = null;
    state.view = 'dashboard'; state.quick = ''; state.limit = 40;
    state.filters = { buscaTipo: 'todos', buscaCodigo: '', movTipo: '', movCodigo: '', movQuem: '', movClasse: '', movDe: '', movAte: '', pecasFiltro: 'todas' };
    state.openBoxes = new Set();
    const qs = $('#quickSearch'); if (qs) qs.value = '';
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === 'dashboard'));
    const adminNav = document.querySelector('.nav-item[data-view="admin"]'); if (adminNav) adminNav.hidden = true;
    if (!$('#modalBackdrop').hidden) closeModal();
    showAuth('');
  }

  async function doStartApp() {
    const sessRes = await sb.auth.getSession();
    const session = sessRes && sessRes.data && sessRes.data.session;
    if (!session || !session.user) { showAuth(''); return; }
    const user = session.user;
    const profRows = await q(sb.from('profiles').select('*').eq('id', user.id).limit(1));
    const profile = profRows && profRows[0];
    if (!profile) {
      try { await sb.auth.signOut(); } catch (e) {}
      showAuth('Seu usuário não tem perfil de acesso. Fale com o administrador.');
      return;
    }
    state.user = { id: user.id, email: user.email || profile.email || '' };
    state.profile = profile;
    state.admin = profile.role === 'admin';
    state.view = 'dashboard';
    $('#authScreen').hidden = true;
    $('#appShell').hidden = false;
    updateUserUI();
    await loadSettings();
    await reload();
    if (state.admin) await loadProfiles();
    subscribeRealtime();
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === 'dashboard'));
    $('#viewTitle').textContent = VIEW_META.dashboard[0];
    render();
  }

  function startApp() {
    if (starting) return starting;
    starting = doStartApp().finally(() => { starting = null; });
    return starting;
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.user && Date.now() - lastSyncAt > 8000) scheduleSync();
  });
  window.addEventListener('online', () => { if (state.user) scheduleSync(); });

  const isoToBR = (iso) => { if (!iso) return ''; const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? (m[3]+'/'+m[2]+'/'+m[1]) : String(iso); };
  const brToISO = (br) => {
    const s = String(br ?? '').trim(); if (!s) return '';
    let m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); if (m) return m[3]+'-'+m[2]+'-'+m[1];
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/); if (m) return s;
    const digits = s.replace(/\D/g, '');
    if (digits.length === 8) return digits.slice(4,8)+'-'+digits.slice(2,4)+'-'+digits.slice(0,2);
    return '';
  };
  const maskDateBR = (input) => { let v = String(input.value || '').replace(/\D/g,'').slice(0,8); if (v.length>4) v=v.slice(0,2)+'/'+v.slice(2,4)+'/'+v.slice(4); else if (v.length>2) v=v.slice(0,2)+'/'+v.slice(2); input.value=v; };
  /* ------------------------------- Pesquisa ------------------------------- */
  function foldText(s) {
    return String(s ?? '')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }
  function compactText(s) { return foldText(s).replace(/\s+/g, ''); }
  function searchTokens(s) { const f = foldText(s); return f ? f.split(/\s+/).filter(Boolean) : []; }
  function smartIncludes(haystack, query) {
    const qRaw = String(query ?? '').trim();
    if (!qRaw) return true;
    const h = String(haystack ?? '');
    const hFold = foldText(h);
    const qFold = foldText(qRaw);
    if (!qFold) return true;
    if (hFold.includes(qFold)) return true;
    const hCompact = compactText(h);
    const qCompact = compactText(qRaw);
    if (qCompact.length >= 2 && hCompact.includes(qCompact)) return true;
    const toks = searchTokens(qRaw);
    if (toks.length > 1 && toks.every((t) => hFold.includes(t) || (t.length >= 2 && hCompact.includes(t.replace(/\s+/g, ''))))) return true;
    return false;
  }
  function smartMatchAny(query) {
    const qRaw = String(query ?? '').trim();
    if (!qRaw) return true;
    const fields = Array.prototype.slice.call(arguments, 1);
    if (fields.some((f) => smartIncludes(f, qRaw))) return true;
    const toks = searchTokens(qRaw);
    if (toks.length > 1) {
      const combinedFold = foldText(fields.filter(Boolean).join(' '));
      const combinedCompact = compactText(fields.filter(Boolean).join(' '));
      if (toks.every((t) => combinedFold.includes(t) || combinedCompact.includes(t))) return true;
    }
    return false;
  }
  function smartCodeMatch(code, query) {
    const q = String(query ?? '').trim();
    if (!q) return true;
    const c = String(code ?? '');
    if (smartIncludes(c, q)) return true;
    const cCompact = compactText(c);
    const qCompact = compactText(q);
    if (qCompact && cCompact.includes(qCompact)) return true;
    return false;
  }
  /* ---------------------------- Cálculos ------------------------------ */
  function compute() {
    const byCode = new Map();
    state.items.forEach((it) => {
      if (!byCode.has(it.codigo)) byCode.set(it.codigo, { entradas: 0, saidas: 0, movs: 0, initial: 0 });
    });
    state.movements.forEach((m) => {
      if (!byCode.has(m.codigo)) byCode.set(m.codigo, { entradas: 0, saidas: 0, movs: 0, initial: 0 });
      const b = byCode.get(m.codigo);
      b.movs++;
      if (m.tipo === 'Entrada') b.entradas += Number(m.quantidade) || 0;
      else if (m.tipo === 'Saída') b.saidas += Number(m.quantidade) || 0;
    });
    state.items.forEach((it) => { byCode.get(it.codigo).initial += Number(it.qtdInicial) || 0; });

    const counts = new Map();
    state.items.forEach((it) => counts.set(it.codigo, (counts.get(it.codigo) || 0) + 1));
    state.dupCodes = new Set([...counts.entries()].filter(([, n]) => n > 1).map(([c]) => c));

    state.rows = state.items.map((it) => {
      const b = byCode.get(it.codigo) || { entradas: 0, saidas: 0, movs: 0 };
      const saldo = (Number(it.qtdInicial) || 0) + b.entradas - b.saidas;
      const alerts = [];
      if (state.dupCodes.has(it.codigo)) alerts.push('Código repetido');
      if (saldo < 0) alerts.push('Saldo negativo');
      if (saldo === 0) alerts.push('Zerado');
      return { ...it, entradas: b.entradas, saidas: b.saidas, movCount: b.movs, saldo, alerts };
    }).sort((a, b) => a.codigo.localeCompare(b.codigo, 'pt-BR', { numeric: true }));

    state.movementsSorted = [...state.movements].sort((a, b) =>
      (b.data || '').localeCompare(a.data || '') || (Number(b.id) || 0) - (Number(a.id) || 0)
    );

    state.summary = {
      pecas: state.rows.length,
      codigos: byCode.size,
      unidades: state.rows.reduce((s, r) => s + r.saldo, 0),
      entradasTotal: state.movements.filter((m) => m.tipo === 'Entrada').reduce((s, m) => s + (Number(m.quantidade) || 0), 0),
      saidasTotal: state.movements.filter((m) => m.tipo === 'Saída').reduce((s, m) => s + (Number(m.quantidade) || 0), 0),
      duplicated: state.dupCodes.size,
      negative: state.rows.filter((r) => r.saldo < 0).length,
      zero: state.rows.filter((r) => r.saldo === 0).length,
      totalAlerts: state.rows.filter((r) => r.alerts.length).length
    };
    state.byCode = byCode;
  }

  function saldoForCode(code) {
    const rows = state.rows.filter((r) => r.codigo === code);
    if (!rows.length) return null;
    return rows.reduce((s, r) => s + r.saldo, 0);
  }

  /* ----------------------------- Utilitários --------------------------- */
  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const fmtNum = (n) => Number(n || 0).toLocaleString('pt-BR');
  const fmtDate = (s) => { if (!s) return '—'; const p = s.split('-'); return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : s; };
  const codeOptions = () => [...new Set(state.items.map((i) => i.codigo))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const peopleOptions = () => state.people.map((p) => p.nome).filter(Boolean).sort((a, b) => a.localeCompare(b, 'pt-BR'));

  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }
  function badgeAlerts(alerts) {
    if (!alerts.length) return '<span class="badge ok">OK</span>';
    return alerts.map((a) => `<span class="badge ${a === 'Saldo negativo' ? 'neg' : 'warn'}">${esc(a)}</span>`).join(' ');
  }
  function download(name, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function errMsg(err) { return (err && err.message) ? err.message : String(err || 'Erro inesperado.'); }

  /* ------------------------ Classificação e admin ---------------------- */
  const CLIENTE = 'Cliente';
  const DEFAULT_SETTINGS = {
    appName: 'METALFRIO',
    subtitle: 'Estoque de Peças',
    color: '#1B5FBF',
    categorias: ['Técnico interno', 'Técnico externo', 'Terceiros', 'Friotec'],
    niveis: ['Nível 1', 'Nível 2', 'Nível 3']
  };
  const categorias = () => [CLIENTE, ...state.settings.categorias];
  const findPerson = (nome) => state.people.find((p) => p.nome.toLowerCase() === String(nome || '').toLowerCase());
  function classOf(m) {
    if (m.categoria) return { categoria: m.categoria, nivel: m.nivel || '' };
    const p = findPerson(m.quem);
    return { categoria: (p && p.categoria) || '', nivel: (p && p.nivel) || '' };
  }
  const classLabel = (x) => (x.categoria ? x.categoria + (x.nivel ? ' (' + x.nivel + ')' : '') : '');
  function optionsHtml(list, selected, empty) {
    const all = selected && !list.includes(selected) ? [...list, selected] : list;
    return `<option value="">${esc(empty)}</option>` + all.map((v) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(v)}</option>`).join('');
  }
  function classFields(prefix, x) {
    return `<div class="field"><label>Classificação *</label><select name="categoria" id="${prefix}Cat">${optionsHtml(categorias(), x.categoria, 'Selecione...')}</select></div>
      <div class="field" id="${prefix}NivelBox"><label>Nível do cliente *</label><select name="nivel" id="${prefix}Nivel">${optionsHtml(state.settings.niveis, x.nivel, 'Selecione...')}</select></div>`;
  }
  function bindClassFields(prefix) {
    const cat = document.getElementById(prefix + 'Cat');
    const sync = () => { document.getElementById(prefix + 'NivelBox').hidden = cat.value !== CLIENTE; };
    cat.addEventListener('change', sync);
    sync();
  }
  function readClass(prefix) {
    const categoria = document.getElementById(prefix + 'Cat').value;
    const nivel = categoria === CLIENTE ? document.getElementById(prefix + 'Nivel').value : '';
    const error = !categoria ? 'Escolha a classificação.' : (categoria === CLIENTE && !nivel ? 'Escolha o nível do cliente.' : '');
    return { categoria, nivel, error };
  }

  async function loadSettings() {
    const rows = await q(sb.from('app_settings').select('data').eq('id', 1).limit(1));
    const saved = (rows && rows[0] && rows[0].data) || {};
    state.settings = normalizeSettings({ ...DEFAULT_SETTINGS, ...saved });
    applySettings();
  }
  async function saveSettings(next) {
    const clean = normalizeSettings(next);
    const rows = await q(sb.from('app_settings').update({ data: clean, updatedAt: new Date().toISOString() }).eq('id', 1).select('id'));
    if (!rows || !rows.length) throw new Error('Sem permissão para salvar as configurações.');
    state.settings = clean;
    applySettings();
  }
  function applySettings() {
    const c = state.settings;
    if (!c) return;
    document.title = `${c.subtitle} | ${c.appName}`;
    [['.brand-text strong', c.appName], ['.brand-text small', c.subtitle]].forEach(([sel, text]) => { if ($(sel)) $(sel).textContent = text; });
    if (c.color === DEFAULT_SETTINGS.color) document.documentElement.style.removeProperty('--accent');
    else document.documentElement.style.setProperty('--accent', c.color);
  }
  function updateUserUI() {
    const p = state.profile;
    const adminNav = document.querySelector('.nav-item[data-view="admin"]');
    if (adminNav) adminNav.hidden = !state.admin;
    const box = $('#userBox');
    if (box && p) {
      box.hidden = false;
      $('#userName').textContent = p.nome || p.email || 'Usuário';
      $('#userRole').textContent = (state.admin ? 'Administrador' : 'Usuário') + ' • ' + (p.email || '');
    }
  }
  function requireAdmin() {
    if (state.admin) return true;
    toast('Ação permitida apenas para administradores.', 'err');
    return false;
  }
  const canEditMovement = (m) => !!(m && (state.admin || (m.createdBy && state.user && m.createdBy === state.user.id)));

  /* ------------------------------- Modal ------------------------------ */
  let onModalClose = null;
  function openModal(html, wide = false) {
    const m = $('#modal');
    m.className = 'modal' + (wide ? ' wide' : '');
    m.innerHTML = html;
    $('#modalBackdrop').hidden = false;
    m.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModal));
  }
  function closeModal() {
    $('#modalBackdrop').hidden = true; $('#modal').innerHTML = '';
    const cb = onModalClose; onModalClose = null; if (cb) cb();
  }
  $('#modalBackdrop').addEventListener('click', (e) => { if (e.target === $('#modalBackdrop')) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modalBackdrop').hidden) closeModal(); });
  function modalHead(title) {
    return `<div class="modal-head"><h2>${esc(title)}</h2><button class="modal-close" data-close aria-label="Fechar">×</button></div>`;
  }
  function confirmModal(title, message, okLabel = 'Confirmar') {
    return new Promise((resolve) => {
      openModal(`${modalHead(title)}<p style="white-space:pre-line;color:#475569;line-height:1.55">${esc(message)}</p>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancelar</button><button type="button" class="btn btn-danger" id="btnConfirmYes">${esc(okLabel)}</button></div>`);
      let done = false;
      const finish = (val) => { if (done) return; done = true; closeModal(); resolve(val); };
      document.getElementById('btnConfirmYes').addEventListener('click', () => finish(true));
      document.querySelectorAll('#modal [data-close]').forEach((b) => b.addEventListener('click', () => finish(false)));
      const backdropClick = (e) => { if (e.target === $('#modalBackdrop')) { $('#modalBackdrop').removeEventListener('click', backdropClick); finish(false); } };
      $('#modalBackdrop').addEventListener('click', backdropClick);
    });
  }

  /* ------------------------------ Navegação --------------------------- */
  const VIEW_META = {
    dashboard: ['Painel', 'Resumo do estoque'],
    busca: ['Buscar peça', 'Consulte saldo e histórico de qualquer peça'],
    movimentos: ['Movimentações', 'Entradas e saídas registradas'],
    pecas: ['Peças', 'Cadastro de itens e quantidade inicial'],
    pessoas: ['Pessoas', 'Responsáveis pelas movimentações'],
    alertas: ['Alertas', 'Itens que precisam de atenção'],
    dados: ['Banco de dados', 'Backup, restauração e exportação'],
    admin: ['Administrador', 'Configurações do aplicativo']
  };
  function navigate(view) {
    if (view === 'admin' && !state.admin) view = 'dashboard';
    state.view = view;
    state.limit = 40;
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
    $('#viewTitle').textContent = VIEW_META[view][0];
    render();
  }
  $('#nav').addEventListener('click', (e) => {
    const b = e.target.closest('.nav-item');
    if (b) navigate(b.dataset.view);
  });
  $('#quickSearch').addEventListener('input', (e) => {
    state.quick = e.target.value.trim();
    state.limit = 40;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => {
      if (state.quick && state.view !== 'busca' && state.view !== 'pecas') navigate('busca');
      else render();
    }, 220);
  });
  $('#btnNovaMovSide').addEventListener('click', () => openMovementModal());
  $('#btnNovaMovTop').addEventListener('click', () => openMovementModal());

  /* Login e logout */
  $('#formAuth').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('#authEmail').value.trim();
    const pass = $('#authPass').value;
    if (!email || !pass) { showAuth('Informe e-mail e senha.'); return; }
    const btn = $('#btnAuth');
    btn.disabled = true; btn.textContent = 'Entrando...';
    try {
      const { error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) { showAuth(traduzErroAuth(error.message)); return; }
      $('#authPass').value = '';
      $('#authError').hidden = true;
    } catch (err) {
      showAuth('Sem conexão com o servidor. Verifique a internet.');
    } finally {
      btn.disabled = false; btn.textContent = 'Entrar';
    }
  });
  $('#btnLogout').addEventListener('click', async () => {
    try { await sb.auth.signOut(); } catch (e) {}
    resetSession();
    toast('Você saiu.', 'ok');
  });

  /* -------------------------------- Render ---------------------------- */
  let renderTimer = null;
  function renderSoon(after) {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => { render(); if (after) after(); }, 220);
  }
  function render() {
    if (!state.summary) return;
    const s = state.summary;
    $('#navAlertCount').textContent = s.totalAlerts ? s.totalAlerts : '';
    $('#dbStatus').textContent = `Banco na nuvem • ${s.pecas} peças • ${state.movements.length} lançamentos`;
    const views = { dashboard: renderDashboard, busca: renderBusca, movimentos: renderMovimentos, pecas: renderPecas, pessoas: renderPessoas, alertas: renderAlertas, dados: renderDados, admin: renderAdmin };
    $('#content').innerHTML = (views[state.view] || renderDashboard)();
    bindContent();
    animateCounters();
  }

  function animateCounters() {
    document.querySelectorAll('.value[data-count]').forEach((el) => { el.textContent = fmtNum(Number(el.dataset.count) || 0); });
  }

  function renderDashboard() {
    const s = state.summary;
    const alerts = state.rows.filter((r) => r.alerts.length).slice(0, 6);
    const recent = state.movementsSorted.slice(0, 8);
    const days = [...new Set(state.movements.map((m) => m.data).filter(Boolean))].sort().slice(-7);
    const dayTotals = days.map((d) => ({
      d,
      en: state.movements.filter((m) => m.data === d && m.tipo === 'Entrada').reduce((a, m) => a + (Number(m.quantidade) || 0), 0),
      sa: state.movements.filter((m) => m.data === d && m.tipo === 'Saída').reduce((a, m) => a + (Number(m.quantidade) || 0), 0)
    }));
    const maxDay = Math.max(1, ...dayTotals.map((t) => Math.max(t.en, t.sa)));
    const bars = dayTotals.map(({ d, en, sa }) => `<div class="bar-col"><div class="bar-pair" title="${fmtDate(d)}: ${en} entradas / ${sa} saídas">
        <div class="bar-in" style="height:${Math.round(en / maxDay * 100)}%"></div>
        <div class="bar-out" style="height:${Math.round(sa / maxDay * 100)}%"></div>
      </div><span class="bar-label">${fmtDate(d).slice(0, 5)}</span></div>`).join('');

    return `
      <div class="grid kpis">
        <div class="kpi blue clickable" data-jump="pecas"><div class="label">Peças cadastradas</div><div class="value" data-count="${s.pecas}">0</div><div class="sub">${s.codigos} códigos distintos</div></div>
        <div class="kpi green"><div class="label">Saldo total</div><div class="value" data-count="${s.unidades}">0</div><div class="sub">unidades em estoque</div></div>
        <div class="kpi amber clickable" data-jump="alertas"><div class="label">Alertas</div><div class="value" data-count="${s.totalAlerts}">0</div><div class="sub">${s.duplicated} códigos repetidos • ${s.negative} negativos • ${s.zero} zerados</div></div>
        <div class="kpi blue"><div class="label">Movimentações</div><div class="value" data-count="${state.movements.length}">0</div><div class="sub">${fmtNum(s.entradasTotal)} entradas • ${fmtNum(s.saidasTotal)} saídas</div></div>
      </div>
      <div class="grid two-col" style="margin-top:18px">
        <div class="card">
          <div class="card-head"><h2>Últimas movimentações</h2><button class="btn btn-sm" data-jump="movimentos">Ver todas</button></div>
          ${recent.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Código</th><th>Tipo</th><th class="num">Qtd</th><th>Quem</th></tr></thead><tbody>
            ${recent.map((m) => `<tr><td class="nowrap">${fmtDate(m.data)}</td><td class="code">${esc(m.codigo)}</td><td><span class="${m.tipo === 'Entrada' ? 'entry' : 'exit'}">${esc(m.tipo)}</span></td><td class="num">${fmtNum(m.quantidade)}</td><td>${esc(m.quem || '—')}</td></tr>`).join('')}
          </tbody></table></div>` : '<div class="empty">Nenhuma movimentação registrada.</div>'}
        </div>
        <div>
          <div class="card">
            <div class="card-head"><h2>Precisam de atenção</h2><button class="btn btn-sm" data-jump="alertas">Todos</button></div>
            ${alerts.length ? `<div class="alert-list">${alerts.map((r) => `<div class="alert-item">${badgeAlerts(r.alerts)}<div class="txt"><b class="code">${esc(r.codigo)}</b> ${r.descricao ? '— ' + esc(r.descricao) : ''}<small>Saldo: ${fmtNum(r.saldo)} • Inicial: ${fmtNum(r.qtdInicial)} • ↑${fmtNum(r.entradas)} ↓${fmtNum(r.saidas)}</small></div><button class="btn btn-sm" data-detail="${esc(r.codigo)}">Abrir</button></div>`).join('')}</div>` : '<div class="empty">Nenhum item com alerta.</div>'}
          </div>
          <div class="card">
            <div class="card-head"><h2>Entradas × Saídas (últimos dias)</h2></div>
            ${bars ? `<div class="bars">${bars}</div><div class="legend"><span><i style="background:var(--green)"></i>Entrada</span><span><i style="background:var(--red)"></i>Saída</span></div>` : '<div class="empty">Sem dados para o gráfico.</div>'}
          </div>
        </div>
      </div>`;
  }

  function moreButton(total) {
    return total > state.limit ? `<div style="text-align:center;margin-top:12px"><button class="btn" data-more>Mostrar mais (${total - state.limit} restantes)</button></div>` : '';
  }

  function filterRows(list) {
    const q = state.quick;
    if (!q) return list;
    return list.filter((r) => smartMatchAny(q, r.codigo, r.descricao, r.cor));
  }

  function renderBusca() {
    const f = state.filters;
    let list = filterRows(state.rows);
    if (f.buscaCodigo) list = list.filter((r) => smartCodeMatch(r.codigo, f.buscaCodigo) || smartMatchAny(f.buscaCodigo, r.descricao, r.cor));
    if (f.buscaTipo === 'alertas') list = list.filter((r) => r.alerts.length);
    if (f.buscaTipo === 'negativos') list = list.filter((r) => r.saldo < 0);
    if (f.buscaTipo === 'zerados') list = list.filter((r) => r.saldo === 0);

    const totalSaldo = list.reduce((s, r) => s + r.saldo, 0);
    return `
      <div class="card">
        <div class="card-head">
          <h2>Peças encontradas: ${list.length}</h2>
          <div class="hint">Total em estoque (filtrado): <b>${fmtNum(totalSaldo)}</b> unidades</div>
        </div>
        <div class="toolbar">
          <input type="text" id="fBuscaCodigo" placeholder="Filtrar código..." value="${esc(f.buscaCodigo)}" style="width:180px" />
          <select id="fBuscaTipo" style="width:190px">
            <option value="todos" ${f.buscaTipo === 'todos' ? 'selected' : ''}>Todas as peças</option>
            <option value="alertas" ${f.buscaTipo === 'alertas' ? 'selected' : ''}>Com alertas</option>
            <option value="negativos" ${f.buscaTipo === 'negativos' ? 'selected' : ''}>Saldo negativo</option>
            <option value="zerados" ${f.buscaTipo === 'zerados' ? 'selected' : ''}>Zeradas</option>
          </select>
          <div class="spacer"></div>
          ${state.admin ? '<button class="btn btn-primary" data-new-item>+ Cadastrar peça nova</button>' : ''}
        </div>
        ${list.length ? `<div class="table-wrap"><table><thead><tr>
          <th>Código</th><th>O que é</th><th>Cor</th><th class="num">Inicial</th><th class="num">↑ Entr.</th><th class="num">↓ Saíd.</th><th class="num">Saldo</th><th>Aviso</th><th class="nowrap" style="text-align:right">Ações</th>
        </tr></thead><tbody>
          ${list.slice(0, state.limit).map((r) => `<tr>
            <td class="code">${esc(r.codigo)}</td>
            <td class="desc">${esc(r.descricao || '—')}</td>
            <td>${esc(r.cor || '—')}</td>
            <td class="num">${fmtNum(r.qtdInicial)}</td>
            <td class="num entry">${r.entradas ? '+' + fmtNum(r.entradas) : '—'}</td>
            <td class="num exit">${r.saidas ? '−' + fmtNum(r.saidas) : '—'}</td>
            <td class="num"><b style="color:${r.saldo < 0 ? 'var(--red)' : r.saldo === 0 ? 'var(--amber)' : 'var(--green)'}">${fmtNum(r.saldo)}</b></td>
            <td>${badgeAlerts(r.alerts)}</td>
            <td class="actions">
              <button class="btn btn-sm" data-detail="${esc(r.codigo)}">Histórico</button>
              <button class="btn btn-sm btn-primary" data-move="${esc(r.codigo)}">Movimentar</button>
            </td>
          </tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhuma peça encontrada.</div>'}
        ${moreButton(list.length)}
      </div>`;
  }

  function renderMovimentos() {
    const f = state.filters;
    let list = state.movementsSorted.filter((m) => {
      const q = state.quick;
      if (q && !smartMatchAny(q, m.codigo, m.quem, m.observacao, m.tipo)) return false;
      if (f.movTipo && m.tipo !== f.movTipo) return false;
      if (f.movCodigo && !(smartCodeMatch(m.codigo, f.movCodigo) || smartMatchAny(f.movCodigo, m.quem, m.observacao))) return false;
      if (f.movQuem && !smartIncludes(m.quem, f.movQuem)) return false;
      if (f.movClasse && classOf(m).categoria !== f.movClasse) return false;
      if (f.movDe && m.data < f.movDe) return false;
      if (f.movAte && m.data > f.movAte) return false;
      return true;
    });
    const en = list.filter((m) => m.tipo === 'Entrada').reduce((s, m) => s + (Number(m.quantidade) || 0), 0);
    const sa = list.filter((m) => m.tipo === 'Saída').reduce((s, m) => s + (Number(m.quantidade) || 0), 0);
    const codes = codeOptions();

    return `
      <div class="card">
        <div class="card-head">
          <h2>Lançamentos: ${list.length}</h2>
          <div class="hint">↑ ${fmtNum(en)} entradas • ↓ ${fmtNum(sa)} saídas</div>
        </div>
        <div class="toolbar">
          <input type="text" id="fMovCodigo" list="codeList" placeholder="Código..." value="${esc(f.movCodigo)}" style="width:140px" />
          <select id="fMovTipo" style="width:130px"><option value="">Todos os tipos</option><option value="Entrada" ${f.movTipo === 'Entrada' ? 'selected' : ''}>Entrada</option><option value="Saída" ${f.movTipo === 'Saída' ? 'selected' : ''}>Saída</option></select>
          <select id="fMovQuem" style="width:150px"><option value="">Todas as pessoas</option>${peopleOptions().map((p) => `<option value="${esc(p)}" ${f.movQuem === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select>
          <select id="fMovClasse" style="width:180px">${optionsHtml(categorias(), f.movClasse, 'Todas as classificações')}</select>
          <input type="text" id="fMovDe" value="${esc(isoToBR(f.movDe))}" placeholder="De: dd/mm/aaaa" inputmode="numeric" maxlength="10" title="Data inicial" style="width:155px" />
          <input type="text" id="fMovAte" value="${esc(isoToBR(f.movAte))}" placeholder="Até: dd/mm/aaaa" inputmode="numeric" maxlength="10" title="Data final" style="width:155px" />
          <button class="btn btn-sm" data-clear-mov>Limpar</button>
          <div class="spacer"></div>
          <button class="btn btn-primary" data-new-mov>+ Registrar entrada / saída</button>
        </div>
        <datalist id="codeList">${codes.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
        ${list.length ? `<div class="table-wrap"><table><thead><tr>
          <th>Data</th><th>Código</th><th>Tipo</th><th class="num">Quantidade</th><th class="num">Saldo da peça</th><th>Quem</th><th>Classificação</th><th>Observação</th><th>Conferência</th><th class="nowrap" style="text-align:right">Ações</th>
        </tr></thead><tbody>
          ${list.slice(0, state.limit).map((m) => {
            const saldo = saldoForCode(m.codigo);
            const conf = (!m.data || !m.codigo || !m.tipo || !(Number(m.quantidade) > 0) || !m.quem) ? 'Falta preencher' : (saldo != null && saldo < 0 ? 'Saldo negativo' : 'OK');
            return `<tr>
              <td class="nowrap">${fmtDate(m.data)}</td>
              <td class="code">${esc(m.codigo)}</td>
              <td><span class="${m.tipo === 'Entrada' ? 'entry' : 'exit'}">${esc(m.tipo)}</span></td>
              <td class="num">${fmtNum(m.quantidade)}</td>
              <td class="num">${saldo == null ? '<span class="badge warn">Código não existe</span>' : (saldo < 0 ? `<b style="color:var(--red)">${fmtNum(saldo)}</b>` : fmtNum(saldo))}</td>
              <td>${esc(m.quem || '—')}</td>
              <td>${esc(classLabel(classOf(m)) || '—')}</td>
              <td class="desc">${esc(m.observacao || '—')}</td>
              <td><span class="badge ${conf === 'OK' ? 'ok' : 'warn'}">${conf}</span></td>
              <td class="actions">${canEditMovement(m)
                ? `<button class="btn btn-sm" data-edit-mov="${m.id}">Editar</button>
                   <button class="btn btn-sm btn-danger" data-del-mov="${m.id}">Excluir</button>`
                : '<span class="hint">—</span>'}</td>
            </tr>`;
          }).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhum lançamento com esses filtros.</div>'}
        ${moreButton(list.length)}
      </div>`;
  }

  function renderPecas() {
    const f = state.filters;
    const admin = state.admin;
    let list = filterRows(state.rows);
    if (f.pecasFiltro === 'duplicadas') list = list.filter((r) => state.dupCodes.has(r.codigo));
    return `
      <div class="card">
        <div class="card-head"><h2>Cadastro de peças: ${list.length}</h2>${admin ? '<button class="btn btn-primary" data-new-item>+ Cadastrar peça nova</button>' : ''}</div>
        <div class="toolbar">
          <select id="fPecasFiltro" style="width:210px"><option value="todas" ${f.pecasFiltro === 'todas' ? 'selected' : ''}>Todas</option><option value="duplicadas" ${f.pecasFiltro === 'duplicadas' ? 'selected' : ''}>Só códigos repetidos</option></select>
        </div>
        ${list.length ? `<div class="table-wrap"><table><thead><tr>
          <th>Código</th><th>O que é</th><th>Cor</th><th class="num">Qtd. inicial</th><th class="num">Saldo</th><th>Aviso</th>${admin ? '<th class="nowrap" style="text-align:right">Ações</th>' : ''}
        </tr></thead><tbody>
          ${list.slice(0, state.limit).map((r) => `<tr>
            <td class="code">${esc(r.codigo)}</td><td>${esc(r.descricao || '—')}</td><td>${esc(r.cor || '—')}</td>
            <td class="num">${fmtNum(r.qtdInicial)}</td><td class="num"><b>${fmtNum(r.saldo)}</b></td><td>${badgeAlerts(r.alerts)}</td>
            ${admin ? `<td class="actions"><button class="btn btn-sm" data-edit-item="${r.id}">Editar</button><button class="btn btn-sm btn-danger" data-del-item="${r.id}">Excluir</button></td>` : ''}
          </tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhuma peça.</div>'}
        ${moreButton(list.length)}
      </div>`;
  }

  function renderPessoas() {
    const admin = state.admin;
    const list = [...state.people].sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    return `
      <div class="card">
        <div class="card-head"><h2>Pessoas: ${list.length}</h2>${admin ? '<button class="btn btn-primary" data-new-person>+ Nova pessoa</button>' : ''}</div>
        ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Nome</th><th>Classificação</th><th class="num">Lançamentos</th>${admin ? '<th style="text-align:right">Ações</th>' : ''}</tr></thead><tbody>
          ${list.map((p) => `<tr><td>${esc(p.nome)}</td><td>${p.categoria ? esc(classLabel(p)) : '<span class="badge warn">Sem classificação</span>'}</td><td class="num">${state.movements.filter((m) => m.quem === p.nome).length}</td>
          ${admin ? `<td class="actions"><button class="btn btn-sm" data-edit-person="${p.id}">Editar</button><button class="btn btn-sm btn-danger" data-del-person="${p.id}">Excluir</button></td>` : ''}</tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhuma pessoa cadastrada.</div>'}
      </div>`;
  }

  function renderAlertas() {
    const admin = state.admin;
    const dups = [...state.dupCodes].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
    const neg = state.rows.filter((r) => r.saldo < 0);
    const zero = state.rows.filter((r) => r.saldo === 0);
    const boxAttr = (key) => `class="card alert-box" data-box="${esc(key)}" ${state.openBoxes.has(key) ? 'open' : ''}`;
    const block = (title, sub, list, action) => `
      <details ${boxAttr(title)}>
        <summary class="card-head"><div><h2>${title}</h2><div class="hint">${sub}</div></div><span class="badge ${list.length ? 'warn' : 'ok'}">${list.length}</span></summary>
        ${list.length ? `<div class="table-wrap"><table><thead><tr><th>Código</th><th>O que é</th><th class="num">Qtd. inicial</th><th class="num">↑</th><th class="num">↓</th><th class="num">Saldo</th><th style="text-align:right">Ação</th></tr></thead><tbody>
          ${list.map((r) => `<tr><td class="code">${esc(r.codigo)}</td><td>${esc(r.descricao || '—')}</td><td class="num">${fmtNum(r.qtdInicial)}</td><td class="num">${fmtNum(r.entradas)}</td><td class="num">${fmtNum(r.saidas)}</td><td class="num"><b>${fmtNum(r.saldo)}</b></td><td class="actions">${action(r)}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Nenhum item.</div>'}
      </details>`;
    return `
      ${block('Códigos repetidos', admin ? 'Mesmo código em mais de uma linha — use "Corrigir" para mesclar ou renomear.' : 'Mesmo código em mais de uma linha.',
        state.rows.filter((r) => state.dupCodes.has(r.codigo)),
        (r) => admin ? `<button class="btn btn-sm btn-primary" data-fix-code="${esc(r.codigo)}">Corrigir</button><button class="btn btn-sm btn-danger" data-del-item="${r.id}">Excluir</button>` : '')}
      ${block('Saldo negativo', 'Saídas maiores que o disponível.', neg, (r) => `<button class="btn btn-sm btn-primary" data-move="${esc(r.codigo)}">Repor</button>`)}
      ${block('Peças zeradas', 'Sem unidades disponíveis.', zero, (r) => `<button class="btn btn-sm btn-primary" data-move="${esc(r.codigo)}">Movimentar</button>`)}
      <details ${boxAttr('resumo')}><summary class="card-head"><h2>Resumo dos códigos duplicados</h2><span class="badge ${dups.length ? 'warn' : 'ok'}">${dups.length}</span></summary>
        ${admin && dups.length ? '<div class="toolbar"><button class="btn btn-sm btn-primary" data-fix-dups>Corrigir códigos repetidos</button></div>' : ''}
        ${dups.length ? `<div class="alert-list">${dups.map((c) => `<div class="alert-item"><span class="code">${esc(c)}</span><span class="txt">${state.rows.filter((r) => r.codigo === c).length} linhas com este código<small>Saldo somado das linhas: ${fmtNum(saldoForCode(c))}</small></span>${admin ? `<button class="btn btn-sm btn-primary" data-fix-code="${esc(c)}">Corrigir</button>` : ''}<button class="btn btn-sm" data-detail="${esc(c)}">Histórico</button></div>`).join('')}</div>` : '<div class="empty">Nenhum código repetido.</div>'}
      </details>`;
  }

  function renderDados() {
    const admin = state.admin;
    return `
      <div class="grid two-col">
        <div class="card">
          <div class="card-head"><h2>Backup e restauração</h2></div>
          <p class="hint" style="margin-bottom:14px">Os dados ficam salvos no banco na nuvem e são sincronizados entre os aparelhos. Exporte um backup JSON para guardar uma cópia.</p>
          <div class="toolbar">
            <button class="btn btn-primary" data-export-json>Exportar backup (.json)</button>
            ${admin ? '<button class="btn" data-import-json>Importar backup (.json)</button><input type="file" id="importFile" accept=".json,application/json" hidden />' : ''}
          </div>
          ${admin ? '' : '<p class="hint" style="margin-top:8px">Importar backup é permitido apenas para administradores.</p>'}
          <hr style="border:0;border-top:1px solid var(--border);margin:18px 0" />
          <div class="card-head"><h2>Exportar para planilha</h2></div>
          <div class="toolbar">
            <button class="btn" data-export-csv-itens>Peças (.csv)</button>
            <button class="btn" data-export-csv-mov>Movimentações (.csv)</button>
          </div>
        </div>
        <div class="card">
          <div class="card-head"><h2>Dados da planilha original</h2></div>
          <p class="hint" style="margin-bottom:6px">Origem: <b>${esc((window.ESTOQUE_SEED && window.ESTOQUE_SEED.meta && window.ESTOQUE_SEED.meta.source) || 'Estoque_de_Pecas otimização.xlsx')}</b></p>
          <p class="hint" style="margin-bottom:16px">${window.ESTOQUE_SEED ? `${window.ESTOQUE_SEED.items.length} peças • ${window.ESTOQUE_SEED.movements.length} movimentações • ${window.ESTOQUE_SEED.people.length} pessoas` : 'seed-data.js não encontrado'}</p>
          ${admin ? '<button class="btn btn-danger" data-restore-seed>Restaurar dados da planilha original</button>' : '<p class="hint">Restaurar a planilha original é permitido apenas para administradores.</p>'}
          ${admin ? '<div class="preview" style="margin-top:14px">A restauração substitui todos os lançamentos atuais pelos dados originais da planilha em todos os aparelhos. Faça um backup antes.</div>' : ''}
        </div>
      </div>`;
  }

  /* ----------------------------- Administrador ----------------------------- */
  function renderAdmin() {
    if (!state.admin) return '<div class="card"><div class="empty">Área restrita aos administradores.</div></div>';
    const c = state.settings;
    const me = state.profile || {};
    const users = [...state.profiles].sort((a, b) => String(a.email || '').localeCompare(String(b.email || '')));
    return `
      <div class="grid two-col">
        <div class="card">
          <div class="card-head"><h2>Aparência e listas</h2></div>
          <form id="formSettings">
            <div class="form-grid">
              <div class="field"><label>Nome da empresa</label><input type="text" name="appName" value="${esc(c.appName)}" required></div>
              <div class="field"><label>Subtítulo</label><input type="text" name="subtitle" value="${esc(c.subtitle)}" required></div>
              <div class="field"><label>Cor dos botões e destaques</label><input type="color" name="color" value="${esc(c.color)}" style="height:40px"></div>
              <div class="field full"><label>Classificações (uma por linha; "Cliente" é fixa)</label><textarea name="categorias" rows="5">${esc(c.categorias.join('\n'))}</textarea></div>
              <div class="field full"><label>Níveis de cliente (um por linha)</label><textarea name="niveis" rows="4">${esc(c.niveis.join('\n'))}</textarea></div>
            </div>
            <div class="modal-foot"><button type="button" class="btn" data-reset-settings>Voltar ao padrão</button><button type="submit" class="btn btn-primary">Salvar configurações</button></div>
          </form>
        </div>
        <div>
          <div class="card">
            <div class="card-head"><h2>Minha conta</h2></div>
            <p class="hint" style="margin-bottom:12px">${esc(me.nome || '')} • ${esc(me.email || '')}</p>
            <form id="formPass">
              <div class="field"><label>Nova senha (mínimo 6 caracteres)</label><input type="password" name="nova" autocomplete="new-password"></div>
              <div class="modal-foot"><button type="submit" class="btn btn-primary">Trocar senha</button></div>
            </form>
          </div>
          <div class="card">
            <div class="card-head"><h2>Usuários e permissões</h2><span class="hint">${users.length} conta(s)</span></div>
            <div class="table-wrap"><table><thead><tr><th>Nome</th><th>E-mail</th><th>Permissão</th></tr></thead><tbody>
              ${users.map((u) => {
                const self = u.id === state.user.id;
                return `<tr><td>${esc(u.nome || '—')}</td><td>${esc(u.email || '—')}</td><td><select data-role-user="${esc(u.id)}" ${self ? 'disabled title="Você não pode alterar a própria permissão"' : ''} style="width:160px">
                  <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Administrador</option>
                  <option value="operador" ${u.role === 'operador' ? 'selected' : ''}>Usuário</option>
                </select></td></tr>`;
              }).join('')}
            </tbody></table></div>
            <p class="hint" style="margin-top:10px">Administradores editam e excluem qualquer registro e gerenciam peças, pessoas, configurações e backup. Usuários registram entradas e saídas e editam apenas os próprios lançamentos.</p>
          </div>
        </div>
      </div>`;
  }

  function bindAdmin(c) {
    const errorText = (err) => /permission|row-level security|42501/i.test(String(err && err.message)) ? 'Sem permissão para esta ação.' : errMsg(err);
    const form = c.querySelector('#formSettings');
    if (form) form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const lines = (k) => [...new Set(String(fd.get(k)).split('\n').map((v) => v.trim()).filter((v) => v && v !== CLIENTE))];
      const next = {
        appName: String(fd.get('appName')).trim() || DEFAULT_SETTINGS.appName,
        subtitle: String(fd.get('subtitle')).trim() || DEFAULT_SETTINGS.subtitle,
        color: String(fd.get('color')),
        categorias: lines('categorias'),
        niveis: lines('niveis')
      };
      if (!next.niveis.length) return toast('Informe pelo menos um nível de cliente.', 'err');
      try {
        await saveSettings(next);
        render(); toast('Configurações salvas.', 'ok');
      } catch (err) { toast('Erro ao salvar: ' + errorText(err), 'err'); }
    });
    const reset = c.querySelector('[data-reset-settings]');
    if (reset) reset.addEventListener('click', async () => {
      try { await saveSettings(DEFAULT_SETTINGS); render(); toast('Padrão restaurado.', 'ok'); }
      catch (err) { toast('Erro ao salvar: ' + errorText(err), 'err'); }
    });
    const pass = c.querySelector('#formPass');
    if (pass) pass.addEventListener('submit', async (e) => {
      e.preventDefault();
      const nova = String(new FormData(pass).get('nova'));
      if (nova.length < 6) return toast('A senha precisa de pelo menos 6 caracteres.', 'err');
      try {
        const { error } = await sb.auth.updateUser({ password: nova });
        if (error) throw error;
        pass.reset(); toast('Senha alterada.', 'ok');
      } catch (err) { toast('Erro ao trocar a senha: ' + errorText(err), 'err'); }
    });
    c.querySelectorAll('[data-role-user]').forEach((sel) => sel.addEventListener('change', async () => {
      const id = sel.dataset.roleUser;
      if (id === state.user.id) { sel.value = state.profile.role; return; }
      sel.disabled = true;
      try {
        const rows = await q(sb.from('profiles').update({ role: sel.value }).eq('id', id).select('id'));
        if (!rows || !rows.length) throw new Error('Sem permissão para alterar esta conta.');
        await loadProfiles();
        render(); toast('Permissão atualizada.', 'ok');
      } catch (err) {
        await loadProfiles().catch(() => {});
        render(); toast('Erro ao atualizar: ' + errorText(err), 'err');
      }
    }));
  }

  /* --------------------------- Ações / Eventos ------------------------- */
  function bindContent() {
    const c = $('#content');
    bindAdmin(c);
    const more = c.querySelector('[data-more]');
    if (more) more.addEventListener('click', () => { state.limit += 40; const y = window.scrollY; render(); window.scrollTo({ top: y, behavior: 'instant' }); });
    c.querySelectorAll('[data-box]').forEach((d) => d.addEventListener('toggle', () => state.openBoxes[d.open ? 'add' : 'delete'](d.dataset.box)));
    const guard = (fn) => async (...args) => { if (!requireAdmin()) return; try { return await fn(...args); } catch (err) { toast('Erro: ' + errMsg(err), 'err'); } };
    c.querySelectorAll('[data-jump]').forEach((b) => b.addEventListener('click', () => navigate(b.dataset.jump)));
    c.querySelectorAll('[data-detail]').forEach((b) => b.addEventListener('click', () => openDetailModal(b.dataset.detail)));
    c.querySelectorAll('[data-move]').forEach((b) => b.addEventListener('click', () => openMovementModal({ codigo: b.dataset.move })));
    c.querySelectorAll('[data-new-mov]').forEach((b) => b.addEventListener('click', () => openMovementModal()));
    c.querySelectorAll('[data-new-item]').forEach((b) => b.addEventListener('click', () => guard(openItemModal)()));
    c.querySelectorAll('[data-edit-item]').forEach((b) => b.addEventListener('click', () => guard(openItemModal)(Number(b.dataset.editItem))));
    c.querySelectorAll('[data-del-item]').forEach((b) => b.addEventListener('click', () => guard(deleteItem)(Number(b.dataset.delItem))));
    c.querySelectorAll('[data-fix-code]').forEach((b) => b.addEventListener('click', () => guard(openFixDuplicateModal)(b.dataset.fixCode)));
    const fixDups = c.querySelector('[data-fix-dups]');
    if (fixDups) fixDups.addEventListener('click', () => guard(openFixDuplicateModal)());
    c.querySelectorAll('[data-edit-mov]').forEach((b) => b.addEventListener('click', () => openMovementModal({ id: Number(b.dataset.editMov) })));
    c.querySelectorAll('[data-del-mov]').forEach((b) => b.addEventListener('click', () => deleteMovement(Number(b.dataset.delMov))));
    c.querySelectorAll('[data-new-person]').forEach((b) => b.addEventListener('click', () => guard(openPersonModal)()));
    c.querySelectorAll('[data-edit-person]').forEach((b) => b.addEventListener('click', () => guard(openPersonModal)(Number(b.dataset.editPerson))));
    c.querySelectorAll('[data-del-person]').forEach((b) => b.addEventListener('click', () => guard(deletePerson)(Number(b.dataset.delPerson))));

    const bind = (id, key) => { const el = document.getElementById(id); if (el) el.addEventListener('input', (e) => { state.filters[key] = e.target.value; state.limit = 40; renderSoon(() => { const n = document.getElementById(id); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }); }); };
    bind('fBuscaCodigo', 'buscaCodigo');
    bind('fMovCodigo', 'movCodigo');
    const bindDate = (id, key) => { const el = document.getElementById(id); if (el) { el.addEventListener('input', () => { maskDateBR(el); const iso = brToISO(el.value); if (el.value.length === 10 && iso) { state.filters[key] = iso; render(); const n = document.getElementById(id); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } } else if (!el.value) { state.filters[key] = ''; render(); const n = document.getElementById(id); if (n) n.focus(); } }); el.addEventListener('blur', () => { if (el.value && !brToISO(el.value)) toast('Data invalida. Use dd/mm/aaaa.', 'err'); }); } };
    bindDate('fMovDe', 'movDe');
    bindDate('fMovAte', 'movAte');
    const bindChange = (id, key) => { const el = document.getElementById(id); if (el) el.addEventListener('change', (e) => { state.filters[key] = e.target.value; state.limit = 40; render(); }); };
    bindChange('fBuscaTipo', 'buscaTipo');
    bindChange('fMovTipo', 'movTipo');
    bindChange('fMovQuem', 'movQuem');
    bindChange('fMovClasse', 'movClasse');
    bindChange('fPecasFiltro', 'pecasFiltro');
    const clear = c.querySelector('[data-clear-mov]');
    if (clear) clear.addEventListener('click', () => { Object.assign(state.filters, { movTipo: '', movCodigo: '', movQuem: '', movClasse: '', movDe: '', movAte: '' }); render(); });

    const expJson = c.querySelector('[data-export-json]');
    if (expJson) expJson.addEventListener('click', () => download(`estoque-backup-${todayISO()}.json`, JSON.stringify({ meta: { exportedAt: new Date().toISOString() }, settings: state.settings, items: state.items, movements: state.movements, people: state.people }, null, 2), 'application/json'));
    const impJson = c.querySelector('[data-import-json]');
    if (impJson) impJson.addEventListener('click', () => guard(() => document.getElementById('importFile').click())());
    const impFile = document.getElementById('importFile');
    if (impFile) impFile.addEventListener('change', async (e) => {
      const file = e.target.files[0]; if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data.items) || !Array.isArray(data.movements)) throw new Error('Arquivo inválido');
        await replaceAll(data);
        render();
        toast('Backup importado.', 'ok');
      } catch (err) { toast('Erro ao importar: ' + errMsg(err), 'err'); }
      e.target.value = '';
    });
    const csvItens = c.querySelector('[data-export-csv-itens]');
    if (csvItens) csvItens.addEventListener('click', () => exportCSV('pecas', [
      ['Código', 'O que é', 'Cor', 'Quantidade inicial', 'Entradas', 'Saídas', 'Saldo', 'Aviso'],
      ...state.rows.map((r) => [r.codigo, r.descricao, r.cor, r.qtdInicial, r.entradas, r.saidas, r.saldo, r.alerts.join('; ')])
    ]));
    const csvMov = c.querySelector('[data-export-csv-mov]');
    if (csvMov) csvMov.addEventListener('click', () => exportCSV('movimentacoes', [
      ['Data', 'Código', 'Entrada ou Saída', 'Quantidade', 'Quem', 'Classificação', 'Nível', 'Observação'],
      ...state.movementsSorted.map((m) => [m.data, m.codigo, m.tipo, m.quantidade, m.quem, classOf(m).categoria, classOf(m).nivel, m.observacao])
    ]));
    const restore = c.querySelector('[data-restore-seed]');
    if (restore) restore.addEventListener('click', async () => {
      if (!window.ESTOQUE_SEED) return toast('Arquivo seed-data.js não encontrado.', 'err');
      if (!await confirmModal('Restaurar dados originais', 'Substituir TODOS os dados atuais pelos dados originais da planilha em todos os aparelhos?\n\nFaça um backup antes, se houver lançamentos novos.', 'Restaurar')) return;
      try {
        const keepClasses = new Map(state.people.filter((p) => p.categoria).map((p) => [p.nome.toLowerCase(), p]));
        const peopleSeed = (window.ESTOQUE_SEED.people || []).map((p) => {
          const old = keepClasses.get(String(p.nome || '').toLowerCase());
          return old ? { ...p, categoria: old.categoria, nivel: old.nivel } : p;
        });
        await replaceAll({ items: window.ESTOQUE_SEED.items, movements: window.ESTOQUE_SEED.movements, people: peopleSeed, settings: state.settings });
        toast('Dados originais restaurados.', 'ok');
        render();
      } catch (err) { toast('Erro ao restaurar: ' + errMsg(err), 'err'); }
    });
  }

  function exportCSV(name, rows) {
    const csv = '\uFEFF' + rows.map((r) => r.map((v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(';')).join('\r\n');
    download(`estoque-${name}-${todayISO()}.csv`, csv, 'text/csv;charset=utf-8');
  }

  /* ------------------------- Modais de formulário ---------------------- */
  function openDetailModal(code) {
    const rows = state.rows.filter((r) => r.codigo === code);
    if (!rows.length) return toast('Peça não encontrada.', 'err');
    const r0 = rows[0];
    const movs = state.movementsSorted.filter((m) => m.codigo === code);
    const totalSaldo = saldoForCode(code);
    openModal(`
      ${modalHead(`Peça ${code}`)}
      <div class="piece-detail">
        <div class="detail-stats">
          <div class="detail-stat"><b style="color:${totalSaldo < 0 ? 'var(--red)' : 'var(--green)'}">${fmtNum(totalSaldo)}</b><small>Saldo</small></div>
          <div class="detail-stat"><b>${fmtNum(r0.qtdInicial)}</b><small>Inicial</small></div>
          <div class="detail-stat"><b class="entry">+${fmtNum(r0.entradas)}</b><small>Entradas</small></div>
          <div class="detail-stat"><b class="exit">−${fmtNum(r0.saidas)}</b><small>Saídas</small></div>
        </div>
        <div class="preview"><b>${esc(r0.descricao || 'Sem descrição')}</b>${r0.cor ? ' • Cor: ' + esc(r0.cor) : ''}<br/>Avisos: ${r0.alerts.length ? esc(r0.alerts.join(', ')) : 'OK'} ${rows.length > 1 ? `• <b>${rows.length} linhas com este código</b>` : ''}</div>
        <div class="card-head" style="margin-bottom:0"><h2>Histórico (${movs.length})</h2><div><button class="btn btn-sm" data-close>Fechar</button> <button class="btn btn-sm btn-primary" id="detMov">+ Movimentar</button></div></div>
        ${movs.length ? `<div class="table-wrap"><table><thead><tr><th>Data</th><th>Tipo</th><th class="num">Qtd</th><th>Quem</th><th>Classificação</th><th>Obs.</th></tr></thead><tbody>
          ${movs.map((m) => `<tr><td class="nowrap">${fmtDate(m.data)}</td><td class="${m.tipo === 'Entrada' ? 'entry' : 'exit'}">${esc(m.tipo)}</td><td class="num">${fmtNum(m.quantidade)}</td><td>${esc(m.quem || '—')}</td><td>${esc(classLabel(classOf(m)) || '—')}</td><td>${esc(m.observacao || '—')}</td></tr>`).join('')}
        </tbody></table></div>` : '<div class="empty">Sem movimentações para esta peça.</div>'}
      </div>`, true);
    $('#detMov').addEventListener('click', () => openMovementModal({ codigo: code }));
  }

  function openMovementModal(opts = {}) {
    const existing = opts.id != null ? state.movements.find((m) => Number(m.id) === Number(opts.id)) : null;
    if (opts.id != null && !existing) return toast('Lançamento não encontrado.', 'err');
    if (existing && !canEditMovement(existing)) return toast('Você só pode editar os próprios lançamentos.', 'err');
    const m = existing || { data: todayISO(), codigo: opts.codigo || '', tipo: 'Saída', quantidade: '', quem: '', observacao: '' };
    const codes = codeOptions();
    const names = peopleOptions();
    openModal(`
      ${modalHead(existing ? 'Editar movimentação' : 'Registrar entrada / saída')}
      <form id="formMov">
        <div class="form-grid">
          <div class="field"><label>Data *</label><div style="display:flex;gap:6px"><input type="text" name="data" id="movData" value="${esc(isoToBR(m.data))}" required placeholder="dd/mm/aaaa" inputmode="numeric" maxlength="10" autocomplete="off"><button type="button" class="btn btn-sm" id="btnDataHoje" title="Usar data de hoje">Hoje</button></div><small class="hint">Digite só números (ex.: 29122026)</small></div>
          <div class="field"><label>Código *</label><input type="text" name="codigo" list="modalCodes" value="${esc(m.codigo)}" required placeholder="Ex.: M141"></div>
          <div class="field"><label>Entrada ou Saída *</label><select name="tipo"><option value="Entrada" ${m.tipo === 'Entrada' ? 'selected' : ''}>Entrada</option><option value="Saída" ${m.tipo === 'Saída' ? 'selected' : ''}>Saída</option></select></div>
          <div class="field"><label>Quantidade *</label><input type="number" name="quantidade" min="0.0001" step="any" value="${esc(m.quantidade)}" required></div>
          <div class="field">
            <label>Quem *</label>
            <div style="display:flex;gap:6px">
              <select name="quem" id="movQuem" required>
                <option value="">Selecione...</option>
                ${names.map((n) => `<option value="${esc(n)}" ${m.quem === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}
                ${m.quem && !names.includes(m.quem) ? `<option value="${esc(m.quem)}" selected>${esc(m.quem)}</option>` : ''}
              </select>
              <button type="button" class="btn btn-sm" id="btnAddPersonInline" title="Cadastrar nova pessoa">+ Pessoa</button>
            </div>
            <div id="newPersonBox" hidden style="display:flex;gap:6px;margin-top:6px">
              <input type="text" id="newPersonName" placeholder="Nome da nova pessoa" />
              <button type="button" class="btn btn-sm btn-primary" id="btnConfirmNewPerson">Adicionar</button>
            </div>
          </div>
          ${classFields('mov', classOf(m))}
          <div class="field"><label>Observação</label><input type="text" name="observacao" value="${esc(m.observacao)}" placeholder="Opcional"></div>
        </div>
        <datalist id="modalCodes">${codes.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
        <div class="preview" id="movPreview"></div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close>Cancelar</button>
          <button type="button" class="btn btn-primary" id="btnSaveMov">${existing ? 'Salvar alterações' : 'Registrar'}</button>
        </div>
      </form>`);
    const form = document.getElementById('formMov');
    const preview = document.getElementById('movPreview');
    const updatePreview = () => {
      const fd = new FormData(form);
      const code = String(fd.get('codigo') || '').trim();
      const tipo = fd.get('tipo');
      const q = Number(fd.get('quantidade')) || 0;
      const saldo = saldoForCode(code);
      if (!code) { preview.className = 'preview'; preview.textContent = 'Selecione uma peça para ver o saldo atual.'; return; }
      if (saldo == null) { preview.className = 'preview danger'; preview.textContent = 'Código não cadastrado. Cadastre a peça antes de movimentar.'; return; }
      let future = saldo + (tipo === 'Entrada' ? q : -q);
      if (existing) {
        const old = existing.tipo === 'Entrada' ? Number(existing.quantidade) : -Number(existing.quantidade);
        future = saldo - old + (tipo === 'Entrada' ? q : -q);
      }
      preview.className = future < 0 ? 'preview danger' : 'preview';
      preview.innerHTML = `Saldo atual de <b>${esc(code)}</b>: <b>${fmtNum(saldo)}</b> → após lançamento: <b>${fmtNum(future)}</b>${future < 0 ? ' (saldo negativo)' : ''}`;
    };
    const quemSelect = document.getElementById('movQuem');
    bindClassFields('mov');
    quemSelect.addEventListener('change', () => {
      const p = findPerson(quemSelect.value) || {};
      const cat = document.getElementById('movCat');
      cat.value = p.categoria || '';
      document.getElementById('movNivel').value = p.nivel || '';
      cat.dispatchEvent(new Event('change'));
    });
    const newPersonBox = document.getElementById('newPersonBox');
    const newPersonName = document.getElementById('newPersonName');
    document.getElementById('btnAddPersonInline').addEventListener('click', () => {
      newPersonBox.hidden = !newPersonBox.hidden;
      if (!newPersonBox.hidden) newPersonName.focus();
    });
    document.getElementById('btnConfirmNewPerson').addEventListener('click', async () => {
      const nome = newPersonName.value.trim();
      if (!nome) return toast('Digite o nome da pessoa.', 'err');
      try {
        let person = findPerson(nome);
        if (!person) {
          person = await ensurePerson(nome, null, null);
          if (person) state.people.push(person);
        }
        const finalName = (person && person.nome) || nome;
        if (![...quemSelect.options].some((o) => o.value.toLowerCase() === finalName.toLowerCase())) {
          const opt = document.createElement('option');
          opt.value = finalName; opt.textContent = finalName;
          quemSelect.appendChild(opt);
          [...quemSelect.options].filter((o) => o.value).sort((a, b) => a.value.localeCompare(b.value, 'pt-BR')).forEach((o) => quemSelect.appendChild(o));
        }
        quemSelect.value = finalName;
        newPersonName.value = '';
        newPersonBox.hidden = true;
        quemSelect.dispatchEvent(new Event('change'));
        updatePreview();
        toast('Pessoa adicionada à lista.', 'ok');
      } catch (err) { toast('Erro ao adicionar pessoa: ' + errMsg(err), 'err'); }
    });
    newPersonName.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('btnConfirmNewPerson').click(); } });
    const dataInput = document.getElementById('movData');
    if (dataInput) {
      dataInput.addEventListener('input', () => maskDateBR(dataInput));
      dataInput.addEventListener('blur', () => { const iso = brToISO(dataInput.value); if (iso) dataInput.value = isoToBR(iso); });
      document.getElementById('btnDataHoje').addEventListener('click', () => { dataInput.value = isoToBR(todayISO()); updatePreview(); });
    }
    form.addEventListener('input', updatePreview);
    form.addEventListener('change', updatePreview);
    updatePreview();
    let savingMov = false;
    const saveMov = async () => {
      if (savingMov) return;
      const btn = document.getElementById('btnSaveMov');
      try {
        const fd = new FormData(form);
        const code = String(fd.get('codigo') || '').trim();
        const quantidade = Number(fd.get('quantidade'));
        const quem = String(fd.get('quem') || '').trim();
        if (!code || !(quantidade > 0) || !quem) return toast('Preencha código, quantidade e quem.', 'err');
        if (!state.items.some((i) => i.codigo === code)) return toast(`Peça "${code}" não está cadastrada.`, 'err');
        const { categoria, nivel, error } = readClass('mov');
        if (error) return toast(error, 'err');
        const iso = brToISO(fd.get('data'));
        if (!iso) return toast('Informe uma data válida (dd/mm/aaaa).', 'err');
        const record = { categoria, nivel, data: iso, codigo: code, tipo: fd.get('tipo'), quantidade, quem, observacao: String(fd.get('observacao') || '').trim() };
        savingMov = true;
        if (btn) btn.disabled = true;
        const person = await ensurePerson(quem, categoria, nivel);
        if (person) {
          const idx = state.people.findIndex((p) => Number(p.id) === Number(person.id));
          if (idx >= 0) state.people[idx] = person; else state.people.push(person);
        }
        if (existing) {
          await q(sb.from('movements').update(record).eq('id', existing.id));
        } else {
          await q(sb.from('movements').insert({ ...record, createdBy: state.user.id }));
        }
        await reload();
        closeModal();
        render();
        toast(existing ? 'Movimentação atualizada.' : 'Movimentação registrada.', 'ok');
      } catch (err) {
        savingMov = false;
        if (btn) btn.disabled = false;
        const msg = errMsg(err);
        toast(/row-level security|permission/i.test(msg) ? 'Sem permissão para alterar este lançamento.' : 'Erro ao salvar: ' + msg, 'err');
      }
    };
    document.getElementById('btnSaveMov').addEventListener('click', saveMov);
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); saveMov(); } });
  }

  /* ------------------- Correção de códigos repetidos ------------------- */
  function openFixDuplicateModal(code = null) {
    if (!requireAdmin()) return;
    const dups = [...state.dupCodes].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
    if (!dups.length) return toast('Não há códigos repetidos para corrigir.', 'ok');
    if (!code || !dups.includes(code)) code = dups[0];
    const rows = state.rows.filter((r) => r.codigo === code);
    const movCount = state.movements.filter((m) => m.codigo === code).length;
    const totalInitial = rows.reduce((s, r) => s + (Number(r.qtdInicial) || 0), 0);

    openModal(`
      ${modalHead('Corrigir código repetido')}
      <div class="toolbar">
        <div class="field" style="flex:1"><label>Código para corrigir</label>
          <select id="fixCodePicker">${dups.map((c) => `<option value="${esc(c)}" ${c === code ? 'selected' : ''}>${esc(c)} (${state.rows.filter((r) => r.codigo === c).length} linhas)</option>`).join('')}</select>
        </div>
        <button type="button" class="btn" data-close>Fechar</button>
      </div>
      <div class="preview"><b>${esc(code)}</b>: ${rows.length} linhas • ${movCount} lançamento(s) • quantidade inicial somada: <b>${fmtNum(totalInitial)}</b> • saldo somado: <b>${fmtNum(saldoForCode(code))}</b></div>
      <div class="card" style="margin-top:14px;box-shadow:none">
        <div class="card-head"><h2>Linhas com este código</h2><span class="hint">Renomeie uma linha ou exclua a que estiver sobrando.</span></div>
        <div class="table-wrap"><table><thead><tr><th>#</th><th>O que é</th><th>Cor</th><th class="num">Inicial</th><th class="num">Saldo</th><th class="nowrap" style="text-align:right">Ações</th></tr></thead><tbody>
          ${rows.map((r, i) => `<tr>
            <td>${i + 1}</td><td>${esc(r.descricao || '—')}</td><td>${esc(r.cor || '—')}</td>
            <td class="num">${fmtNum(r.qtdInicial)}</td><td class="num"><b>${fmtNum(r.saldo)}</b></td>
            <td class="actions"><button type="button" class="btn btn-sm" data-rename="${r.id}">Renomear</button><button type="button" class="btn btn-sm btn-danger" data-fix-del="${r.id}">Excluir</button></td>
          </tr>
          <tr id="renameRow_${r.id}" hidden><td colspan="6">
            <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
              <div class="field" style="flex:1;min-width:180px"><label>Novo código para esta linha</label><input type="text" id="renameInput_${r.id}" placeholder="Ex.: ${esc(code)}-2" /></div>
              <button type="button" class="btn btn-primary" data-rename-save="${r.id}">Salvar novo código</button>
              <button type="button" class="btn" data-rename-cancel>Cancelar</button>
            </div>
            <div class="hint" style="margin-top:6px">Os ${movCount} lançamento(s) continuam no código <b>${esc(code)}</b>, que permanece nas demais linhas.</div>
          </td></tr>`).join('')}
        </tbody></table></div>
      </div>
      <div class="card" style="margin-top:14px;box-shadow:none">
        <div class="card-head"><h2>Mesclar todas as ${rows.length} linhas em uma só</h2></div>
        <p class="hint" style="margin-bottom:10px">A quantidade inicial das linhas é somada na peça escolhida; as demais linhas são removidas. Os lançamentos já usam este código e não precisam mudar.</p>
        <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap">
          <div class="field" style="flex:1;min-width:220px"><label>Manter esta linha</label>
            <select id="fixKeepId">${rows.map((r, i) => `<option value="${r.id}">Linha ${i + 1} — ${esc(r.descricao || 'sem descrição')} ${r.cor ? '(' + esc(r.cor) + ')' : ''} • inicial ${fmtNum(r.qtdInicial)}</option>`).join('')}</select>
          </div>
          <button type="button" class="btn btn-success" id="btnMergeDups">Mesclar ${rows.length} linhas</button>
        </div>
      </div>`, true);

    document.getElementById('fixCodePicker').addEventListener('change', (e) => openFixDuplicateModal(e.target.value));

    const refreshOrClose = async (nextCode) => {
      await reload();
      render();
      if (state.dupCodes.has(nextCode)) openFixDuplicateModal(nextCode);
      else if (state.dupCodes.size) openFixDuplicateModal();
      else { closeModal(); render(); toast('Código repetido corrigido.', 'ok'); }
    };

    $('#modal').querySelectorAll('[data-rename]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.rename;
      const tr = document.getElementById('renameRow_' + id);
      const input = document.getElementById('renameInput_' + id);
      tr.hidden = !tr.hidden;
      if (!tr.hidden) input.focus();
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); document.querySelector(`[data-rename-save="${id}"]`).click(); } });
    }));
    $('#modal').querySelectorAll('[data-rename-cancel]').forEach((b) => b.addEventListener('click', () => {
      document.querySelectorAll('[id^="renameRow_"]').forEach((tr) => tr.hidden = true);
    }));
    $('#modal').querySelectorAll('[data-rename-save]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.dataset.renameSave);
      const item = state.items.find((i) => Number(i.id) === id);
      const newCode = (document.getElementById('renameInput_' + id).value || '').trim();
      if (!item || !newCode) return toast('Digite o novo código.', 'err');
      if (newCode === code) return toast('O novo código deve ser diferente.', 'err');
      if (state.items.some((i) => i.codigo === newCode)) return toast(`O código "${newCode}" já existe.`, 'err');
      try {
        await q(sb.from('items').update({ codigo: newCode }).eq('id', id));
        toast(`Linha renomeada para ${newCode}.`, 'ok');
        await refreshOrClose(code);
      } catch (err) { toast('Erro ao renomear: ' + errMsg(err), 'err'); }
    }));
    $('#modal').querySelectorAll('[data-fix-del]').forEach((b) => b.addEventListener('click', async () => {
      const id = Number(b.dataset.fixDel);
      const it = state.items.find((i) => Number(i.id) === id);
      if (!it) return;
      if (!await confirmModal('Excluir linha duplicada', `Excluir a linha do código "${it.codigo}"?${it.descricao ? '\nDescrição: ' + it.descricao : ''}\n\nOs lançamentos do código serão mantidos.`, 'Excluir')) return openFixDuplicateModal(code);
      try {
        await q(sb.from('items').delete().eq('id', id));
        toast('Linha excluída.', 'ok');
        await refreshOrClose(code);
      } catch (err) { toast('Erro ao excluir: ' + errMsg(err), 'err'); }
    }));
    document.getElementById('btnMergeDups').addEventListener('click', async () => {
      const keepId = Number(document.getElementById('fixKeepId').value);
      const keep = state.items.find((i) => Number(i.id) === keepId);
      if (!keep) return;
      if (!await confirmModal('Mesclar linhas', `Mesclar as ${rows.length} linhas do código "${code}" na linha escolhida?\n\nQuantidade inicial resultante: ${fmtNum(totalInitial)}`, 'Mesclar')) return openFixDuplicateModal(code);
      try {
        await q(sb.from('items').update({ qtdInicial: totalInitial, avisoAntigo: '' }).eq('id', keepId));
        const rest = rows.filter((x) => Number(x.id) !== keepId).map((x) => x.id);
        if (rest.length) await q(sb.from('items').delete().in('id', rest));
        await refreshOrClose(code);
      } catch (err) { toast('Erro ao mesclar: ' + errMsg(err), 'err'); }
    });
  }

  function openItemModal(id = null) {
    if (!requireAdmin()) return;
    const existing = id != null ? state.items.find((i) => Number(i.id) === Number(id)) : null;
    const it = existing || { codigo: '', descricao: '', cor: '', qtdInicial: 0 };
    openModal(`
      ${modalHead(existing ? 'Editar peça' : 'Cadastrar peça nova')}
      <form id="formItem">
        <div class="form-grid">
          <div class="field"><label>Código *</label><input type="text" name="codigo" value="${esc(it.codigo)}" required placeholder="Ex.: M141"></div>
          <div class="field"><label>Cor</label><input type="text" name="cor" value="${esc(it.cor)}" placeholder="Opcional"></div>
          <div class="field full"><label>O que é</label><input type="text" name="descricao" value="${esc(it.descricao)}" placeholder="Descrição da peça"></div>
          <div class="field"><label>Quantidade inicial *</label><input type="number" name="qtdInicial" step="any" value="${esc(it.qtdInicial)}" required></div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" data-close>Cancelar</button>
          <button type="button" class="btn btn-primary" id="btnSaveItem">${existing ? 'Salvar' : 'Cadastrar'}</button>
        </div>
      </form>`);
    const form = document.getElementById('formItem');
    let savingItem = false;
    const saveItem = async () => {
      if (savingItem) return;
      const fd = new FormData(form);
      const codigo = String(fd.get('codigo') || '').trim();
      if (!codigo) return toast('Informe o código.', 'err');
      const qtdInicial = Number(fd.get('qtdInicial')) || 0;
      const record = { codigo, descricao: String(fd.get('descricao') || '').trim(), cor: String(fd.get('cor') || '').trim(), qtdInicial };
      const btn = document.getElementById('btnSaveItem');
      try {
        savingItem = true;
        if (btn) btn.disabled = true;
        if (existing) await q(sb.from('items').update(record).eq('id', existing.id));
        else await q(sb.from('items').insert(record));
        await reload();
        closeModal();
        const duplicate = state.dupCodes.has(codigo);
        toast(duplicate ? 'Peça salva, mas este código está repetido.' : (existing ? 'Peça atualizada.' : 'Peça cadastrada.'), duplicate ? 'err' : 'ok');
        render();
      } catch (err) {
        savingItem = false;
        if (btn) btn.disabled = false;
        toast('Erro ao salvar: ' + errMsg(err), 'err');
      }
    };
    document.getElementById('btnSaveItem').addEventListener('click', saveItem);
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveItem(); } });
  }

  function openPersonModal(id = null) {
    if (!requireAdmin()) return;
    const existing = id != null ? state.people.find((p) => Number(p.id) === Number(id)) : null;
    openModal(`
      ${modalHead(existing ? 'Editar pessoa' : 'Nova pessoa')}
      <form id="formPerson">
        <div class="field"><label>Nome *</label><input type="text" name="nome" value="${esc(existing ? existing.nome : '')}" required></div>
        <div class="form-grid" style="margin-top:12px">${classFields('pes', existing || {})}</div>
        <div class="modal-foot"><button type="button" class="btn" data-close>Cancelar</button><button type="button" class="btn btn-primary" id="btnSavePerson">Salvar</button></div>
      </form>`);
    const form = document.getElementById('formPerson');
    bindClassFields('pes');
    let savingPerson = false;
    const savePerson = async () => {
      if (savingPerson) return;
      const nome = String(new FormData(form).get('nome') || '').trim();
      if (!nome) return toast('Informe o nome.', 'err');
      const { categoria, nivel, error } = readClass('pes');
      if (error) return toast(error, 'err');
      const btn = document.getElementById('btnSavePerson');
      try {
        savingPerson = true;
        if (btn) btn.disabled = true;
        if (existing && existing.nome !== nome) {
          await q(sb.from('movements').update({ quem: nome }).eq('quem', existing.nome));
        }
        if (existing) await q(sb.from('people').update({ nome, categoria, nivel }).eq('id', existing.id));
        else await q(sb.from('people').insert({ nome, categoria, nivel }));
        await reload(); closeModal(); toast('Pessoa salva.', 'ok'); render();
      } catch (err) {
        savingPerson = false;
        if (btn) btn.disabled = false;
        toast('Erro ao salvar: ' + errMsg(err), 'err');
      }
    };
    document.getElementById('btnSavePerson').addEventListener('click', savePerson);
    form.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); savePerson(); } });
  }

  async function deleteItem(id) {
    const it = state.items.find((i) => Number(i.id) === Number(id));
    if (!it) return;
    const linked = state.movements.filter((m) => m.codigo === it.codigo).length;
    if (!await confirmModal('Excluir peça', `Excluir a peça "${it.codigo}"?${linked ? `\n\nAtenção: há ${linked} movimentação(ões) com este código.` : ''}`, 'Excluir')) return;
    try {
      await q(sb.from('items').delete().eq('id', id));
      await reload(); toast('Peça excluída.', 'ok'); render();
    } catch (err) { toast('Erro ao excluir: ' + errMsg(err), 'err'); }
  }
  async function deleteMovement(id) {
    const m = state.movements.find((x) => Number(x.id) === Number(id));
    if (!m) return;
    if (!canEditMovement(m)) return toast('Você só pode excluir os próprios lançamentos.', 'err');
    if (!await confirmModal('Excluir lançamento', `Excluir o lançamento de ${m.tipo} de ${fmtNum(m.quantidade)} unidade(s) da peça ${m.codigo} (${fmtDate(m.data)})?`, 'Excluir')) return;
    try {
      await q(sb.from('movements').delete().eq('id', id));
      await reload(); toast('Lançamento excluído.', 'ok'); render();
    } catch (err) { toast('Erro ao excluir: ' + errMsg(err), 'err'); }
  }
  async function deletePerson(id) {
    const p = state.people.find((x) => Number(x.id) === Number(id));
    if (!p) return;
    if (!await confirmModal('Excluir pessoa', `Excluir "${p.nome}" da lista de pessoas?`, 'Excluir')) return;
    try {
      await q(sb.from('people').delete().eq('id', id));
      await reload(); toast('Pessoa excluída.', 'ok'); render();
    } catch (err) { toast('Erro ao excluir: ' + errMsg(err), 'err'); }
  }

  /* ------------------------------- Init -------------------------------- */
  async function init() {
    try {
      const { data } = await sb.auth.getSession();
      if (data && data.session && data.session.user) await startApp();
      else showAuth('');
    } catch (err) {
      console.error(err);
      showAuth('Não foi possível conectar ao servidor. Verifique a internet.');
    }
    sb.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        resetSession();
      } else if (session && session.user && (!state.user || state.user.id !== session.user.id)) {
        setTimeout(() => {
          startApp().catch((err) => {
            console.error(err);
            showAuth('Erro ao carregar seus dados: ' + errMsg(err));
          });
        }, 0);
      }
    });
  }
  init();
})();
