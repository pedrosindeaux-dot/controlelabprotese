'use strict';

/* ==========================================================================
   CONTROLE DE LABORATÓRIO DE PRÓTESE DENTÁRIA
   --------------------------------------------------------------------------
   Versão 1 — funciona 100% no navegador (localStorage), sem build.
   Toda leitura/escrita passa pela camada assíncrona `LabRepository`,
   que hoje usa o `LocalAdapter` e amanhã poderá usar o `CloudflareAdapter`
   (Worker + D1 + R2) apenas trocando APP_CONFIG.mode.
   ========================================================================== */


/* ==========================================================================
   1. CONFIGURAÇÃO CENTRAL
   ========================================================================== */
const APP_CONFIG = {
  /**
   * 'local'      → dados no localStorage do navegador (versão atual).
   * 'cloudflare' → dados via API REST de um Cloudflare Worker (D1 + R2).
   *                ⚠️ NÃO ATIVAR ainda: o Worker precisa existir antes.
   */
  mode: 'cloudflare',

  /**
   * URL base do Cloudflare Worker "controlelabprotese-api".
   * Cole aqui o endereço mostrado no painel do Cloudflare após publicar o Worker.
   * Exemplo: 'https://controlelabprotese-api.SEU-SUBDOMINIO.workers.dev'
   * Enquanto estiver vazio, o sistema funciona no modo local (navegador).
   */
  apiBaseUrl: 'https://controlelabprotese-api.pedrosindeaux.workers.dev',

  /** Prefixo das chaves no localStorage. */
  storagePrefix: 'labprotese:v1:',

  /** Limite por anexo: 2 MB no modo local; 10 MB no Cloudflare R2. */
  get maxAnexoBytes() { return this.mode === 'cloudflare' ? 10 * 1024 * 1024 : 2 * 1024 * 1024; },

  /** Capacidade estimada do localStorage (a maioria dos navegadores: ~5 MB). */
  limiteLocalBytes: 5 * 1024 * 1024,

  /** Imagens são reduzidas antes de salvar localmente (lado maior em px). */
  imagemMaxLado: 1600,
  imagemQualidade: 0.82,

  versaoBackup: 1,
};
// Sem URL do Worker configurada, cai automaticamente para o modo local.
if (APP_CONFIG.mode === 'cloudflare' && !APP_CONFIG.apiBaseUrl) APP_CONFIG.mode = 'local';


/* ==========================================================================
   2. MODELO DE DADOS — compatível com Cloudflare D1 (SQLite) + R2
   --------------------------------------------------------------------------
   Os objetos salvos localmente têm exatamente estes campos (camelCase no JS).
   No D1, use snake_case; o Worker converte (clienteId ⇄ cliente_id).
   Todos os registros têm: id (TEXT, UUID), createdAt e updatedAt (ISO 8601).

   -- schema.sql (rodar com: npx wrangler d1 execute controlelab --file=schema.sql)
   CREATE TABLE usuarios (
     id TEXT PRIMARY KEY, nome TEXT NOT NULL, login TEXT NOT NULL UNIQUE,
     senha_hash TEXT NOT NULL,
     perfil TEXT NOT NULL CHECK (perfil IN ('admin','recepcao','tecnico')),
     ativo INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE TABLE clientes (
     id TEXT PRIMARY KEY, nome TEXT NOT NULL,
     tipo TEXT NOT NULL CHECK (tipo IN ('clinica','orgao_publico','particular')),
     documento TEXT, telefone TEXT, email TEXT, observacoes TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE TABLE pacientes (
     id TEXT PRIMARY KEY,
     cliente_id TEXT NOT NULL REFERENCES clientes(id),
     nome TEXT NOT NULL, cpf TEXT, data_nascimento TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE INDEX idx_pacientes_cliente ON pacientes(cliente_id);
   CREATE TABLE etapas (
     id TEXT PRIMARY KEY, nome TEXT NOT NULL, ordem INTEGER NOT NULL DEFAULT 0,
     custo REAL NOT NULL DEFAULT 0, faturamento REAL NOT NULL DEFAULT 0,
     pergunta_cobranca INTEGER NOT NULL DEFAULT 0,   -- 1 = pergunta "Gera cobrança?" (ex.: Conserto)
     ativo INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE TABLE trabalhos (
     id TEXT PRIMARY KEY, numero INTEGER NOT NULL,
     cliente_id TEXT NOT NULL REFERENCES clientes(id),
     paciente_id TEXT NOT NULL REFERENCES pacientes(id),
     etapa_id TEXT NOT NULL REFERENCES etapas(id),
     descricao TEXT NOT NULL,
     gera_cobranca INTEGER NOT NULL DEFAULT 1,
     data_recebimento TEXT NOT NULL, data_prazo TEXT NOT NULL,   -- 'YYYY-MM-DD'
     status TEXT NOT NULL CHECK (status IN ('a_comecar','em_andamento','pronto_envio','enviado')),
     criado_por_id TEXT, tecnico_id TEXT, enviado_por_id TEXT,
     iniciado_em TEXT, concluido_em TEXT, enviado_em TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE INDEX idx_trabalhos_status ON trabalhos(status);
   CREATE TABLE trabalho_eventos (
     id TEXT PRIMARY KEY, trabalho_id TEXT NOT NULL REFERENCES trabalhos(id),
     tipo TEXT NOT NULL, descricao TEXT, usuario_id TEXT, usuario_nome TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE TABLE etapas_concluidas (           -- histórico financeiro (snapshot)
     id TEXT PRIMARY KEY, trabalho_id TEXT NOT NULL REFERENCES trabalhos(id),
     cliente_id TEXT, paciente_id TEXT, etapa_id TEXT,
     cliente_nome TEXT, cliente_tipo TEXT, paciente_nome TEXT, etapa_nome TEXT,
     gera_cobranca INTEGER, custo REAL NOT NULL, faturamento REAL NOT NULL,
     tecnico_id TEXT, tecnico_nome TEXT, concluido_em TEXT NOT NULL,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   CREATE INDEX idx_concluidas_data ON etapas_concluidas(concluido_em);
   CREATE TABLE anexos (                       -- metadados; o arquivo fica no R2
     id TEXT PRIMARY KEY,                      -- = anexoId
     trabalho_id TEXT NOT NULL REFERENCES trabalhos(id),
     nome TEXT, mime_type TEXT, tamanho INTEGER,
     armazenamento TEXT NOT NULL DEFAULT 'r2', -- 'local' | 'r2'
     r2_key TEXT, anexo_url TEXT,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL
   );
   -- Na versão local, cada anexo também guarda `dataUrl` (base64). No R2,
   -- o conteúdo vai para o bucket e o D1 guarda só r2_key / anexo_url.
   ========================================================================== */

const TABELAS = ['usuarios', 'clientes', 'pacientes', 'etapas', 'trabalhos',
  'trabalho_eventos', 'etapas_concluidas', 'anexos'];

const STATUS = {
  A_COMECAR: 'a_comecar',
  EM_ANDAMENTO: 'em_andamento',
  PRONTO: 'pronto_envio',
  ENVIADO: 'enviado',
};
const STATUS_LABEL = {
  a_comecar: 'A começar',
  em_andamento: 'Em andamento',
  pronto_envio: 'Pronto para envio',
  enviado: 'Trabalho enviado',
};
const PERFIS = { admin: 'Admin', recepcao: 'Recepção', tecnico: 'Técnico' };
const PERFIS_TODOS = { ...PERFIS, master: 'Master' };
const SENHA_PADRAO = '123456'; // senha aplicada no reset feito pelo master
const TIPOS_CLIENTE = { clinica: 'Clínica', orgao_publico: 'Órgão Público', particular: 'Particular' };


/* ==========================================================================
   3. UTILITÁRIOS
   ========================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const pad = (n) => String(n).padStart(2, '0');
/** Ícone Lucide do sprite em index.html (ex.: ico('truck')). */
const ico = (nome, cls = '') => `<svg class="ico${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#i-${nome}"/></svg>`;
const nowISO = () => new Date().toISOString();

function uid(prefixo) {
  const rand = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
  return `${prefixo}_${rand}`;
}

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const BRL = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const money = (v) => BRL.format(Number(v) || 0);
const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function isoToLocalDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function dayNum(str) {
  const [y, m, d] = str.slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}
const diffDays = (a, b) => Math.round(dayNum(b) - dayNum(a));
function addDays(str, n) {
  const [y, m, d] = str.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
function fmtDate(str) {
  if (!str) return '—';
  const [y, m, d] = str.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}
function idade(nasc) {
  if (!nasc) return '';
  const hoje = todayStr();
  let anos = Number(hoje.slice(0, 4)) - Number(nasc.slice(0, 4));
  if (hoje.slice(5) < nasc.slice(5, 10)) anos--;
  return anos >= 0 ? `${anos} anos` : '';
}
const onlyDigits = (s) => String(s || '').replace(/\D/g, '');
function fmtCPF(s) {
  const d = onlyDigits(s);
  if (d.length !== 11) return d || '—';
  return d.replace(/(\d{3})(\d{3})(\d{3})(\d{2})/, '$1.$2.$3-$4');
}
function maskCPF(s) {
  const d = onlyDigits(s).slice(0, 11);
  let out = d.slice(0, 3);
  if (d.length > 3) out += '.' + d.slice(3, 6);
  if (d.length > 6) out += '.' + d.slice(6, 9);
  if (d.length > 9) out += '-' + d.slice(9, 11);
  return out;
}
function validarCPF(cpf) {
  const d = onlyDigits(cpf);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const calc = (len) => {
    let soma = 0;
    for (let i = 0; i < len; i++) soma += Number(d[i]) * (len + 1 - i);
    const r = (soma * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
}
function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const numTrab = (n) => '#' + String(n || 0).padStart(4, '0');

async function hashSenha(senha) {
  const txt = 'controlelabprotese::' + senha;
  if (window.crypto && crypto.subtle && window.TextEncoder) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(txt));
    return 'sha256:' + Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback para contextos sem crypto.subtle. No Cloudflare, o hash será feito no Worker.
  let h = 0;
  for (let i = 0; i < txt.length; i++) h = (Math.imul(31, h) + txt.charCodeAt(i)) | 0;
  return 'simple:' + (h >>> 0).toString(16);
}

function lerArquivoComoDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}
function comprimirImagem(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth, h = img.naturalHeight;
      const max = APP_CONFIG.imagemMaxLado;
      if (Math.max(w, h) > max) {
        const k = max / Math.max(w, h);
        w = Math.round(w * k); h = Math.round(h * k);
      }
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      resolve(c.toDataURL('image/jpeg', APP_CONFIG.imagemQualidade));
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}
function dataUrlToBlob(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = (head.match(/data:(.*?);/) || [])[1] || 'application/octet-stream';
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
function baixarArquivo(nome, conteudo, mime) {
  const blob = conteudo instanceof Blob ? conteudo : new Blob([conteudo], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = nome;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}


/* ==========================================================================
   4. ADAPTADORES DE ARMAZENAMENTO
   ========================================================================== */

/** Adaptador local: cada tabela é um array JSON no localStorage. */
class LocalAdapter {
  constructor(prefixo) { this.prefixo = prefixo; }

  _key(t) { return this.prefixo + t; }
  _read(t) {
    try { return JSON.parse(localStorage.getItem(this._key(t)) || '[]'); }
    catch { return []; }
  }
  _write(t, rows) {
    try { localStorage.setItem(this._key(t), JSON.stringify(rows)); }
    catch (e) {
      if (e && (e.name === 'QuotaExceededError' || e.code === 22 || e.code === 1014)) {
        throw new Error('Armazenamento local do navegador está cheio. Remova anexos antigos ou exporte um backup e limpe os dados.');
      }
      throw e;
    }
  }

  async list(t, filtro) {
    const rows = this._read(t);
    if (!filtro) return rows;
    return rows.filter((r) => Object.entries(filtro).every(([k, v]) => r[k] === v));
  }
  async get(t, id) { return this._read(t).find((r) => r.id === id) || null; }
  async insert(t, row) {
    const rows = this._read(t);
    rows.push(row);
    this._write(t, rows);
    return row;
  }
  async update(t, id, patch) {
    const rows = this._read(t);
    const i = rows.findIndex((r) => r.id === id);
    if (i < 0) throw new Error('Registro não encontrado.');
    rows[i] = { ...rows[i], ...patch, id, updatedAt: nowISO() };
    this._write(t, rows);
    return rows[i];
  }
  async remove(t, id) {
    this._write(t, this._read(t).filter((r) => r.id !== id));
  }
  async replaceAll(t, rows) { this._write(t, Array.isArray(rows) ? rows : []); }

  async getMeta(k) {
    try { return (JSON.parse(localStorage.getItem(this._key('meta')) || '{}'))[k]; }
    catch { return undefined; }
  }
  async setMeta(k, v) {
    let meta = {};
    try { meta = JSON.parse(localStorage.getItem(this._key('meta')) || '{}'); } catch { /* vazio */ }
    meta[k] = v;
    localStorage.setItem(this._key('meta'), JSON.stringify(meta));
  }

  usoBytes() {
    let total = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(this.prefixo)) total += (k.length + (localStorage.getItem(k) || '').length) * 2;
    }
    return total;
  }
  async limparTudo() {
    const chaves = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(this.prefixo)) chaves.push(k);
    }
    chaves.forEach((k) => localStorage.removeItem(k));
  }
}

/**
 * ☁️ ADAPTADOR CLOUDFLARE (ainda NÃO usado — APP_CONFIG.mode = 'local').
 * --------------------------------------------------------------------------
 * Contrato REST esperado do Worker (mesmos nomes de tabela):
 *   POST   /api/auth/login              { login, senha } → { token, usuario }
 *   GET    /api/:tabela                 → [registros]
 *   GET    /api/:tabela/:id             → registro
 *   POST   /api/:tabela                 → cria (body = registro)
 *   PATCH  /api/:tabela/:id             → atualiza (body = campos)
 *   DELETE /api/:tabela/:id             → remove
 *   POST   /api/anexos/upload           multipart (arquivo, trabalhoId)
 *          → Worker grava no R2 (env.BUCKET.put(r2Key, file)) e insere metadados
 *            no D1, devolvendo { id, trabalhoId, nome, mimeType, tamanho, r2Key, anexoUrl }
 *   GET    /api/anexos/:id/arquivo      → stream do arquivo vindo do R2
 *   GET    /api/meta/:chave | PUT /api/meta/:chave
 *
 * Recomendação: no Worker, faça as transições de status (iniciar/concluir/enviar)
 * e o registro em `etapas_concluidas` numa transação D1 (db.batch), validando o perfil.
 */
class CloudflareAdapter {
  constructor(baseUrl) { this.baseUrl = String(baseUrl || '').replace(/\/$/, ''); }

  async _req(path, { method = 'GET', body, raw = false } = {}) {
    const token = Session.getToken();
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
    const res = await fetch(this.baseUrl + path, {
      method, headers,
      body: body instanceof FormData ? body : (body ? JSON.stringify(body) : undefined),
    });
    if (!res.ok) {
      let msg = `Erro ${res.status}`;
      try { const j = await res.json(); if (j && j.erro) msg = j.erro; } catch { /* sem corpo */ }
      if (res.status === 401 && !path.startsWith('/api/auth/')) {
        Session.clear();
        if (state.user) { state.user = null; setTimeout(render, 0); }
      }
      throw new Error(msg);
    }
    if (raw) return res;
    return res.status === 204 ? null : res.json();
  }
  list(t, filtro) {
    const qs = filtro ? '?' + new URLSearchParams(filtro).toString() : '';
    return this._req(`/api/${t}${qs}`);
  }
  login(login, senha) { return this._req('/api/auth/login', { method: 'POST', body: { login, senha } }); }
  importar(backup) { return this._req('/api/admin/import', { method: 'POST', body: backup }); }
  get(t, id) { return this._req(`/api/${t}/${encodeURIComponent(id)}`); }
  insert(t, row) { return this._req(`/api/${t}`, { method: 'POST', body: row }); }
  update(t, id, patch) { return this._req(`/api/${t}/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }); }
  remove(t, id) { return this._req(`/api/${t}/${encodeURIComponent(id)}`, { method: 'DELETE' }); }
  replaceAll() { throw new Error('Use importarBackup() no modo Cloudflare.'); }
  getMeta(k) { return this._req(`/api/meta/${encodeURIComponent(k)}`).then((r) => r && r.valor); }
  me() { return this._req('/api/me'); }
  trocarSenha(senhaAtual, novaSenha) { return this._req('/api/me/senha', { method: 'POST', body: { senhaAtual, novaSenha } }); }
  /** Rotas exclusivas do usuário master (gestão de laboratórios). */
  master(path, opts) { return this._req('/api/master' + path, opts); }
  setMeta(k, v) { return this._req(`/api/meta/${encodeURIComponent(k)}`, { method: 'PUT', body: { valor: v } }); }
  usoBytes() { return 0; }
  async limparTudo() { throw new Error('Por segurança, apagar tudo não está disponível na nuvem.'); }

  /** Upload para o R2 através do Worker. */
  uploadAnexo(trabalhoId, file) {
    const fd = new FormData();
    fd.append('trabalhoId', trabalhoId);
    fd.append('arquivo', file, file.name);
    return this._req('/api/anexos/upload', { method: 'POST', body: fd });
  }
  /** Busca o arquivo no R2 e devolve um Blob. */
  async baixarAnexo(id) {
    const res = await this._req(`/api/anexos/${encodeURIComponent(id)}/arquivo`, { raw: true });
    return res.blob();
  }
}


/* ==========================================================================
   5. LabRepository — camada única de acesso a dados (async/await)
   --------------------------------------------------------------------------
   As telas NUNCA acessam localStorage diretamente: só chamam `repo.*`.
   ========================================================================== */
class LabRepository {
  constructor(config) {
    this.config = config;
    this.db = config.mode === 'cloudflare'
      ? new CloudflareAdapter(config.apiBaseUrl)
      : new LocalAdapter(config.storagePrefix);
  }

  _novo(prefixo, dados) {
    const t = nowISO();
    return { id: uid(prefixo), ...dados, createdAt: t, updatedAt: t };
  }
  _semSenha(u) {
    if (!u) return u;
    const { senhaHash, ...resto } = u;
    return resto;
  }

  /* ---------- Inicialização / dados padrão ---------- */
  async init() {
    if (this.config.mode !== 'local') return; // no D1 o seed é feito via SQL
    if (await this.db.getMeta('seededAt')) return;
    const usuarios = [
      { nome: 'Administrador', login: 'admin', senha: 'admin123', perfil: 'admin' },
      { nome: 'Recepção', login: 'recepcao', senha: 'recepcao123', perfil: 'recepcao' },
      { nome: 'Técnico', login: 'tecnico', senha: 'tecnico123', perfil: 'tecnico' },
    ];
    for (const u of usuarios) {
      await this.db.insert('usuarios', this._novo('usr', {
        nome: u.nome, login: u.login, perfil: u.perfil, ativo: true,
        senhaHash: await hashSenha(u.senha),
      }));
    }
    const etapas = [
      ['Grade', 40, 120, false],
      ['Mont. Dentes', 60, 180, false],
      ['Acrilização', 50, 150, false],
      ['Plano de Cera', 20, 60, false],
      ['Conserto', 30, 90, true],
      ['Ajustes', 15, 50, false],
    ];
    let ordem = 1;
    for (const [nome, custo, faturamento, perguntaCobranca] of etapas) {
      await this.db.insert('etapas', this._novo('etp', {
        nome, ordem: ordem++, custo, faturamento, perguntaCobranca, ativo: true,
      }));
    }
    await this.db.setMeta('seqTrabalho', 0);
    await this.db.setMeta('seededAt', nowISO());
  }

  /* ---------- Usuários ---------- */
  async listUsuarios() {
    return (await this.db.list('usuarios')).map((u) => this._semSenha(u))
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  }
  async getUsuario(id) { return this._semSenha(await this.db.get('usuarios', id)); }

  async autenticar(login, senha) {
    if (this.config.mode === 'cloudflare') {
      const { token, usuario } = await this.db.login(login, senha);
      this.tokenSessao = token;
      return usuario;
    }
    const users = await this.db.list('usuarios');
    const u = users.find((x) => x.login.toLowerCase() === String(login).trim().toLowerCase());
    if (!u) throw new Error('Usuário não encontrado.');
    if (!u.ativo) throw new Error('Este acesso está desativado. Procure o administrador.');
    if (u.senhaHash !== await hashSenha(senha)) throw new Error('Senha incorreta.');
    return this._semSenha(u);
  }

  async salvarUsuario(dados, atual) {
    const nome = String(dados.nome || '').trim();
    const login = String(dados.login || '').trim().toLowerCase();
    if (!nome || !login) throw new Error('Informe nome e usuário.');
    if (!/^[a-z0-9._-]{3,}$/.test(login)) throw new Error('Usuário: mínimo 3 caracteres (letras, números, ponto, hífen).');
    if (!PERFIS[dados.perfil]) throw new Error('Perfil inválido.');
    const todos = await this.db.list('usuarios');
    if (todos.some((u) => u.login === login && u.id !== dados.id)) throw new Error('Já existe um usuário com esse login.');

    const ativo = !!dados.ativo;
    if (dados.id) {
      const antes = todos.find((u) => u.id === dados.id);
      if (!antes) throw new Error('Usuário não encontrado.');
      const restamAdmins = todos.filter((u) => u.id !== dados.id && u.perfil === 'admin' && u.ativo).length;
      if (antes.perfil === 'admin' && (dados.perfil !== 'admin' || !ativo) && restamAdmins === 0) {
        throw new Error('É preciso manter pelo menos um Admin ativo.');
      }
      if (atual && atual.id === dados.id && !ativo) throw new Error('Você não pode desativar o próprio acesso.');
      const patch = { nome, login, perfil: dados.perfil, ativo };
      if (dados.senha) {
        if (String(dados.senha).length < 4) throw new Error('A senha deve ter pelo menos 4 caracteres.');
        patch.senhaHash = await hashSenha(dados.senha);
      }
      return this._semSenha(await this.db.update('usuarios', dados.id, patch));
    }
    if (!dados.senha || String(dados.senha).length < 4) throw new Error('Defina uma senha com pelo menos 4 caracteres.');
    return this._semSenha(await this.db.insert('usuarios', this._novo('usr', {
      nome, login, perfil: dados.perfil, ativo, senhaHash: await hashSenha(dados.senha),
    })));
  }

  /** Usuário da sessão atual (na nuvem vem do token; inclui laboratório e troca de senha pendente). */
  async usuarioAtual(id) {
    if (this.config.mode === 'cloudflare') return this.db.me();
    return this.getUsuario(id);
  }
  async trocarMinhaSenha(usuario, senhaAtual, novaSenha) {
    if (String(novaSenha || '').length < 6) throw new Error('A nova senha deve ter pelo menos 6 caracteres.');
    if (novaSenha === SENHA_PADRAO) throw new Error('Escolha uma senha diferente da senha padrão.');
    if (this.config.mode === 'cloudflare') return this.db.trocarSenha(senhaAtual, novaSenha);
    const u = await this.db.get('usuarios', usuario.id);
    if (!u || u.senhaHash !== await hashSenha(senhaAtual)) throw new Error('A senha atual está incorreta.');
    return this._semSenha(await this.db.update('usuarios', u.id, { senhaHash: await hashSenha(novaSenha), trocarSenha: false }));
  }

  /* ---------- Master: laboratórios (somente na nuvem) ---------- */
  _exigirNuvem() { if (this.config.mode !== 'cloudflare') throw new Error('A gestão de laboratórios só funciona na versão em nuvem.'); }
  async listLaboratorios() { this._exigirNuvem(); return this.db.master('/laboratorios'); }
  async criarLaboratorio(d) { this._exigirNuvem(); return this.db.master('/laboratorios', { method: 'POST', body: d }); }
  async atualizarLaboratorio(id, d) { this._exigirNuvem(); return this.db.master(`/laboratorios/${encodeURIComponent(id)}`, { method: 'PATCH', body: d }); }
  async excluirLaboratorio(id, confirmarNome) {
    this._exigirNuvem();
    return this.db.master(`/laboratorios/${encodeURIComponent(id)}`, { method: 'DELETE', body: { confirmarNome } });
  }
  async listUsuariosLaboratorio(id) { this._exigirNuvem(); return this.db.master(`/laboratorios/${encodeURIComponent(id)}/usuarios`); }
  async resetarSenhaUsuario(labId, uid) {
    this._exigirNuvem();
    return this.db.master(`/laboratorios/${encodeURIComponent(labId)}/usuarios/${encodeURIComponent(uid)}/resetar-senha`, { method: 'POST' });
  }
  async ativarUsuarioLaboratorio(labId, uid, ativo) {
    this._exigirNuvem();
    return this.db.master(`/laboratorios/${encodeURIComponent(labId)}/usuarios/${encodeURIComponent(uid)}`, { method: 'PATCH', body: { ativo } });
  }

  /* ---------- Clientes ---------- */
  async listClientes() {
    return (await this.db.list('clientes')).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  }
  async getCliente(id) { return this.db.get('clientes', id); }
  async salvarCliente(dados) {
    const nome = String(dados.nome || '').trim();
    if (!nome) throw new Error('Informe o nome do cliente.');
    if (!TIPOS_CLIENTE[dados.tipo]) throw new Error('Selecione o tipo do cliente.');
    const todos = await this.db.list('clientes');
    if (todos.some((c) => norm(c.nome) === norm(nome) && c.id !== dados.id)) {
      throw new Error('Já existe um cliente com esse nome.');
    }
    const campos = {
      nome, tipo: dados.tipo,
      documento: String(dados.documento || '').trim(),
      telefone: String(dados.telefone || '').trim(),
      email: String(dados.email || '').trim(),
      observacoes: String(dados.observacoes || '').trim(),
    };
    if (dados.id) return this.db.update('clientes', dados.id, campos);
    return this.db.insert('clientes', this._novo('cli', campos));
  }
  async removerCliente(id) {
    const trabalhos = (await this.db.list('trabalhos')).filter((t) => t.clienteId === id);
    if (trabalhos.length) throw new Error('Este cliente possui trabalhos registrados e não pode ser excluído.');
    for (const p of (await this.db.list('pacientes')).filter((p) => p.clienteId === id)) {
      await this.db.remove('pacientes', p.id);
    }
    await this.db.remove('clientes', id);
  }

  /* ---------- Pacientes ---------- */
  async listPacientes(clienteId) {
    const todos = await this.db.list('pacientes');
    return (clienteId ? todos.filter((p) => p.clienteId === clienteId) : todos)
      .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
  }
  async getPaciente(id) { return this.db.get('pacientes', id); }
  async salvarPaciente(dados) {
    const nome = String(dados.nome || '').trim();
    if (!dados.clienteId) throw new Error('Paciente precisa estar vinculado a um cliente.');
    if (!nome) throw new Error('Informe o nome do paciente.');
    const cpf = onlyDigits(dados.cpf);
    if (cpf && cpf.length !== 11) throw new Error('CPF deve ter 11 dígitos.');
    const mesmos = (await this.db.list('pacientes')).filter((p) => p.clienteId === dados.clienteId && p.id !== dados.id);
    if (cpf && mesmos.some((p) => p.cpf === cpf)) throw new Error('Já existe paciente com este CPF neste cliente.');
    const campos = { clienteId: dados.clienteId, nome, cpf, dataNascimento: dados.dataNascimento || '' };
    if (dados.id) return this.db.update('pacientes', dados.id, campos);
    return this.db.insert('pacientes', this._novo('pac', campos));
  }
  /** Usa paciente existente (por id, CPF ou nome) ou cria um novo para o cliente. */
  async resolverPaciente({ clienteId, pacienteId, nome, cpf, dataNascimento }) {
    const lista = await this.listPacientes(clienteId);
    const digits = onlyDigits(cpf);
    let p = pacienteId ? lista.find((x) => x.id === pacienteId) : null;
    if (!p && digits) p = lista.find((x) => x.cpf === digits);
    if (!p && !digits) p = lista.find((x) => norm(x.nome) === norm(nome));
    if (p) {
      const patch = {};
      if (nome && nome.trim() !== p.nome) patch.nome = nome.trim();
      if (digits && digits !== p.cpf) patch.cpf = digits;
      if (dataNascimento && dataNascimento !== p.dataNascimento) patch.dataNascimento = dataNascimento;
      return Object.keys(patch).length ? this.salvarPaciente({ ...p, ...patch }) : p;
    }
    return this.salvarPaciente({ clienteId, nome, cpf: digits, dataNascimento });
  }

  /* ---------- Etapas ---------- */
  async listEtapas() {
    return (await this.db.list('etapas')).sort((a, b) => (a.ordem || 0) - (b.ordem || 0));
  }
  async salvarEtapa(dados) {
    const nome = String(dados.nome || '').trim();
    if (!nome) throw new Error('Informe o nome da etapa.');
    const custo = round2(dados.custo), faturamento = round2(dados.faturamento);
    if (custo < 0 || faturamento < 0) throw new Error('Valores não podem ser negativos.');
    const todas = await this.db.list('etapas');
    if (todas.some((e) => norm(e.nome) === norm(nome) && e.id !== dados.id)) throw new Error('Já existe uma etapa com esse nome.');
    const campos = { nome, custo, faturamento, perguntaCobranca: !!dados.perguntaCobranca, ativo: !!dados.ativo };
    if (dados.id) return this.db.update('etapas', dados.id, campos);
    const ordem = todas.reduce((m, e) => Math.max(m, e.ordem || 0), 0) + 1;
    return this.db.insert('etapas', this._novo('etp', { ...campos, ordem }));
  }

  /* ---------- Trabalhos ---------- */
  async listTrabalhos() { return this.db.list('trabalhos'); }
  async getTrabalho(id) { return this.db.get('trabalhos', id); }

  async _evento(trabalhoId, tipo, descricao, usuario) {
    await this.db.insert('trabalho_eventos', this._novo('evt', {
      trabalhoId, tipo, descricao,
      usuarioId: usuario ? usuario.id : null,
      usuarioNome: usuario ? usuario.nome : 'Sistema',
    }));
  }
  async listEventos(trabalhoId) {
    return (await this.db.list('trabalho_eventos', { trabalhoId }))
      .filter((e) => e.trabalhoId === trabalhoId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async criarTrabalho(d, usuario) {
    if (!d.clienteId) throw new Error('Selecione o cliente.');
    if (!String(d.pacienteNome || '').trim()) throw new Error('Informe o nome do paciente.');
    if (!String(d.descricao || '').trim()) throw new Error('Descreva o trabalho.');
    if (!d.etapaId) throw new Error('Selecione a etapa.');
    if (!d.dataRecebimento || !d.dataPrazo) throw new Error('Informe as datas de recebimento e prazo.');
    if (d.dataPrazo < d.dataRecebimento) throw new Error('O prazo de entrega não pode ser antes do recebimento.');
    const cliente = await this.getCliente(d.clienteId);
    if (!cliente) throw new Error('Cliente não encontrado.');
    const etapa = (await this.listEtapas()).find((e) => e.id === d.etapaId);
    if (!etapa) throw new Error('Etapa não encontrada.');
    if (etapa.perguntaCobranca && d.geraCobranca !== true && d.geraCobranca !== false) {
      throw new Error(`Informe se o ${etapa.nome} gera cobrança.`);
    }

    const paciente = await this.resolverPaciente({
      clienteId: d.clienteId, pacienteId: d.pacienteId,
      nome: d.pacienteNome, cpf: d.cpf, dataNascimento: d.dataNascimento,
    });

    // No D1, `numero` pode ser um AUTOINCREMENT / sequência no Worker.
    const numero = (Number(await this.db.getMeta('seqTrabalho')) || 0) + 1;
    await this.db.setMeta('seqTrabalho', numero);

    const t = await this.db.insert('trabalhos', this._novo('trb', {
      numero,
      clienteId: cliente.id,
      pacienteId: paciente.id,
      etapaId: etapa.id,
      descricao: String(d.descricao).trim(),
      geraCobranca: etapa.perguntaCobranca ? !!d.geraCobranca : true,
      dataRecebimento: d.dataRecebimento,
      dataPrazo: d.dataPrazo,
      status: STATUS.A_COMECAR,
      criadoPorId: usuario ? usuario.id : null,
      tecnicoId: null, enviadoPorId: null,
      iniciadoEm: null, concluidoEm: null, enviadoEm: null,
    }));
    await this._evento(t.id, 'criado', `Entrada registrada — etapa ${etapa.nome}. Status: A começar.`, usuario);
    return t;
  }

  async atualizarTrabalho(id, d, usuario) {
    const t = await this.getTrabalho(id);
    if (!t) throw new Error('Trabalho não encontrado.');
    if (t.status === STATUS.ENVIADO) throw new Error('Trabalho já enviado não pode ser editado.');
    if (!String(d.descricao || '').trim()) throw new Error('Descreva o trabalho.');
    if (d.dataPrazo < d.dataRecebimento) throw new Error('O prazo de entrega não pode ser antes do recebimento.');
    const patch = { descricao: String(d.descricao).trim(), dataRecebimento: d.dataRecebimento, dataPrazo: d.dataPrazo };
    const podeTrocarEtapa = t.status === STATUS.A_COMECAR || t.status === STATUS.EM_ANDAMENTO;
    if (podeTrocarEtapa && d.etapaId) {
      const etapa = (await this.listEtapas()).find((e) => e.id === d.etapaId);
      if (!etapa) throw new Error('Etapa não encontrada.');
      patch.etapaId = etapa.id;
      patch.geraCobranca = etapa.perguntaCobranca ? !!d.geraCobranca : true;
    }
    const novo = await this.db.update('trabalhos', id, patch);
    await this._evento(id, 'editado', 'Dados do trabalho atualizados.', usuario);
    return novo;
  }

  async _exigirStatus(id, esperado) {
    const t = await this.getTrabalho(id);
    if (!t) throw new Error('Trabalho não encontrado.');
    if (t.status !== esperado) {
      throw new Error(`Ação inválida: o trabalho está "${STATUS_LABEL[t.status]}".`);
    }
    return t;
  }

  /** A começar → Em andamento (Técnico). */
  async iniciarTrabalho(id, usuario) {
    await this._exigirStatus(id, STATUS.A_COMECAR);
    const t = await this.db.update('trabalhos', id, {
      status: STATUS.EM_ANDAMENTO, iniciadoEm: nowISO(), tecnicoId: usuario.id,
    });
    await this._evento(id, 'iniciado', 'Trabalho iniciado. Status: Em andamento.', usuario);
    return t;
  }

  /** Em andamento → Pronto para envio (Técnico) + registro financeiro da etapa. */
  async concluirTrabalho(id, usuario) {
    const t0 = await this._exigirStatus(id, STATUS.EM_ANDAMENTO);
    const [etapa, cliente, paciente] = await Promise.all([
      this.db.get('etapas', t0.etapaId), this.getCliente(t0.clienteId), this.getPaciente(t0.pacienteId),
    ]);
    const agora = nowISO();
    const t = await this.db.update('trabalhos', id, { status: STATUS.PRONTO, concluidoEm: agora });

    const custo = round2(etapa ? etapa.custo : 0);
    const faturamento = t0.geraCobranca === false ? 0 : round2(etapa ? etapa.faturamento : 0);
    await this.db.insert('etapas_concluidas', this._novo('etc', {
      trabalhoId: t0.id,
      clienteId: t0.clienteId, pacienteId: t0.pacienteId, etapaId: t0.etapaId,
      clienteNome: cliente ? cliente.nome : '—',
      clienteTipo: cliente ? cliente.tipo : '',
      pacienteNome: paciente ? paciente.nome : '—',
      etapaNome: etapa ? etapa.nome : '—',
      geraCobranca: t0.geraCobranca !== false,
      custo, faturamento,
      tecnicoId: usuario.id, tecnicoNome: usuario.nome,
      concluidoEm: agora,
    }));
    await this._evento(id, 'concluido', 'Trabalho terminado. Status: Pronto para envio.', usuario);
    return t;
  }

  /** Pronto para envio → Trabalho enviado (Recepção). */
  async enviarTrabalho(id, usuario) {
    await this._exigirStatus(id, STATUS.PRONTO);
    const t = await this.db.update('trabalhos', id, {
      status: STATUS.ENVIADO, enviadoEm: nowISO(), enviadoPorId: usuario.id,
    });
    await this._evento(id, 'enviado', 'Trabalho enviado ao cliente.', usuario);
    return t;
  }

  async excluirTrabalho(id) {
    const t = await this.getTrabalho(id);
    if (!t) return;
    if (t.status !== STATUS.A_COMECAR) throw new Error('Só é possível excluir trabalhos que ainda estão "A começar".');
    for (const a of await this.listAnexos(id)) await this.db.remove('anexos', a.id);
    for (const e of await this.listEventos(id)) await this.db.remove('trabalho_eventos', e.id);
    await this.db.remove('trabalhos', id);
  }

  async listEtapasConcluidas() {
    return (await this.db.list('etapas_concluidas')).sort((a, b) => b.concluidoEm.localeCompare(a.concluidoEm));
  }

  /* ---------- Anexos (local: dataUrl | futuro: Cloudflare R2) ---------- */
  async adicionarAnexo(trabalhoId, file, usuario) {
    let anexo;
    if (this.config.mode === 'cloudflare') {
      // ☁️ R2: o Worker grava o arquivo no bucket e devolve os metadados.
      anexo = await this.db.uploadAnexo(trabalhoId, file);
    } else {
      const ehImagem = /^image\//.test(file.type);
      const ehPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      if (!ehImagem && !ehPdf) throw new Error(`"${file.name}": use apenas imagem ou PDF.`);
      let dataUrl = await lerArquivoComoDataURL(file);
      let mimeType = ehPdf ? 'application/pdf' : file.type;
      let nome = file.name;
      if (ehImagem && !/gif|svg/.test(file.type)) {
        try {
          const menor = await comprimirImagem(dataUrl);
          if (menor.length < dataUrl.length) {
            dataUrl = menor; mimeType = 'image/jpeg';
            nome = nome.replace(/\.[^.]+$/, '') + '.jpg';
          }
        } catch { /* mantém original */ }
      }
      const tamanho = Math.round((dataUrl.length - dataUrl.indexOf(',') - 1) * 3 / 4);
      if (tamanho > this.config.maxAnexoBytes) {
        throw new Error(`"${file.name}" tem ${fmtBytes(tamanho)}. Limite por arquivo na versão local: ${fmtBytes(this.config.maxAnexoBytes)}.`);
      }
      anexo = await this.db.insert('anexos', this._novo('anx', {
        trabalhoId, nome, mimeType, tamanho,
        armazenamento: 'local', r2Key: null, anexoUrl: null, dataUrl,
      }));
    }
    await this._evento(trabalhoId, 'anexo', `Anexo adicionado: ${anexo.nome}`, usuario);
    return anexo;
  }
  /** Lista metadados (sem o conteúdo base64). */
  async listAnexos(trabalhoId) {
    return (await this.db.list('anexos', trabalhoId ? { trabalhoId } : undefined))
      .filter((a) => !trabalhoId || a.trabalhoId === trabalhoId)
      .map(({ dataUrl, ...meta }) => meta);
  }
  /** Retorna o conteúdo do anexo como Blob (local: dataUrl; R2: download). */
  async getAnexoBlob(id) {
    const a = await this.db.get('anexos', id);
    if (!a) throw new Error('Anexo não encontrado.');
    if (a.armazenamento === 'r2' || a.anexoUrl) return this.db.baixarAnexo(id);
    return dataUrlToBlob(a.dataUrl);
  }
  async removerAnexo(id, usuario) {
    const a = await this.db.get('anexos', id);
    if (!a) return;
    await this.db.remove('anexos', id);
    await this._evento(a.trabalhoId, 'anexo', `Anexo removido: ${a.nome}`, usuario);
  }

  /* ---------- Backup ---------- */
  async exportarBackup() {
    const dados = {};
    for (const t of TABELAS) dados[t] = await this.db.list(t);
    return {
      app: 'controlelabprotese',
      versao: this.config.versaoBackup,
      exportadoEm: nowISO(),
      meta: { seqTrabalho: await this.db.getMeta('seqTrabalho') || 0 },
      dados,
    };
  }
  async importarBackup(obj) {
    if (!obj || obj.app !== 'controlelabprotese' || !obj.dados) throw new Error('Arquivo de backup inválido.');
    if (this.config.mode === 'local' && (!Array.isArray(obj.dados.usuarios) || !obj.dados.usuarios.some((u) => u.perfil === 'admin' && u.ativo))) {
      throw new Error('O backup não contém nenhum Admin ativo.');
    }
    if (this.config.mode === 'cloudflare') return this.db.importar(obj);
    for (const t of TABELAS) await this.db.replaceAll(t, obj.dados[t] || []);
    await this.db.setMeta('seqTrabalho', Number(obj.meta && obj.meta.seqTrabalho) || 0);
    await this.db.setMeta('seededAt', nowISO());
  }
  async limparTudo() { await this.db.limparTudo(); await this.init(); }
  usoArmazenamento() { return this.db.usoBytes(); }

  /* ---------- Dados de demonstração ---------- */
  async carregarDemo(usuario) {
    const hoje = todayStr();
    const etapas = await this.listEtapas();
    const e = (nome) => etapas.find((x) => x.nome === nome) || etapas[0];
    const c1 = await this.salvarCliente({ nome: 'Clínica Sorriso Exemplo (demo)', tipo: 'clinica', telefone: '(85) 3333-0000' });
    const c2 = await this.salvarCliente({ nome: 'Secretaria Municipal de Saúde (demo)', tipo: 'orgao_publico' });
    const c3 = await this.salvarCliente({ nome: 'Dr. João Particular (demo)', tipo: 'particular' });
    const base = [
      [c1, 'Maria das Graças Silva', '52998224725', '1958-04-12', 'Prótese total superior', 'Plano de Cera', -6, 2],
      [c1, 'José Ribamar Costa', '', '1962-09-30', 'PPR inferior com grampos', 'Grade', -3, 7],
      [c2, 'Francisca Oliveira', '', '1970-01-05', 'Prótese total inferior — programa municipal', 'Mont. Dentes', -10, 1],
      [c2, 'Antônio Pereira', '', '1949-07-22', 'Conserto de fratura na base', 'Conserto', -4, -1],
      [c3, 'Ana Beatriz Lima', '', '1985-11-14', 'Ajuste de oclusão', 'Ajustes', -1, 10],
    ];
    const criados = [];
    for (const [c, nome, cpf, nasc, desc, etapa, recDelta, prazoDelta] of base) {
      criados.push(await this.criarTrabalho({
        clienteId: c.id, pacienteNome: nome, cpf, dataNascimento: nasc, descricao: desc,
        etapaId: e(etapa).id, geraCobranca: etapa === 'Conserto' ? false : true,
        dataRecebimento: addDays(hoje, recDelta), dataPrazo: addDays(hoje, prazoDelta),
      }, usuario));
    }
    await this.iniciarTrabalho(criados[0].id, usuario);
    await this.iniciarTrabalho(criados[2].id, usuario);
    await this.concluirTrabalho(criados[2].id, usuario);
    await this.iniciarTrabalho(criados[4].id, usuario);
    await this.concluirTrabalho(criados[4].id, usuario);
    await this.enviarTrabalho(criados[4].id, usuario);
  }
}


/* ==========================================================================
   6. SESSÃO
   ========================================================================== */
const Session = {
  key: APP_CONFIG.storagePrefix + 'session',
  get() {
    try { return JSON.parse(localStorage.getItem(this.key) || 'null'); } catch { return null; }
  },
  set(usuario, token = null) {
    localStorage.setItem(this.key, JSON.stringify({ usuarioId: usuario.id, token, em: nowISO() }));
  },
  getToken() { const s = this.get(); return s ? s.token : null; },
  clear() { localStorage.removeItem(this.key); },
};


/* ==========================================================================
   7. REGRAS DE PRAZO (Verde / Amarelo / Laranja / Vermelho)
   ========================================================================== */
function calcPrazo(t) {
  if (t.status === STATUS.ENVIADO) {
    const envio = isoToLocalDate(t.enviadoEm) || todayStr();
    const atraso = diffDays(t.dataPrazo, envio);
    return atraso > 0
      ? { nivel: 'enviado', label: 'Enviado', detalhe: `Enviado em ${fmtDate(envio)} — ${atraso} dia(s) após o prazo` }
      : { nivel: 'enviado', label: 'Enviado', detalhe: `Enviado em ${fmtDate(envio)} — dentro do prazo` };
  }
  const hoje = todayStr();
  const total = Math.max(diffDays(t.dataRecebimento, t.dataPrazo), 0);
  const restante = diffDays(hoje, t.dataPrazo);
  if (restante < 0) return { nivel: 'vermelho', label: `Atrasado ${-restante}d`, detalhe: `Atrasado há ${-restante} dia(s)`, ordem: 0 };
  if (restante === 0) return { nivel: 'vermelho', label: 'Vence hoje', detalhe: 'O prazo vence hoje', ordem: 1 };
  const pct = total > 0 ? restante / total : 0;
  const detalhe = `${restante} dia(s) restantes de ${total} (${Math.round(pct * 100)}% do prazo)`;
  if (restante === 1) return { nivel: 'laranja', label: 'Vence amanhã', detalhe, ordem: 2 };
  if (pct > 0.5) return { nivel: 'verde', label: `${restante} dias`, detalhe, ordem: 5 };
  if (pct >= 0.25) return { nivel: 'amarelo', label: `${restante} dias`, detalhe, ordem: 4 };
  return { nivel: 'laranja', label: `${restante} dias`, detalhe, ordem: 3 };
}
function badgePrazo(t) {
  const p = calcPrazo(t);
  const marca = p.nivel === 'enviado' ? ico('check') : '<i></i>';
  return `<span class="prazo prazo-${p.nivel}" title="${esc(p.detalhe)}">${marca}${esc(p.label)}</span>`;
}
function badgeStatus(status) {
  return `<span class="status st-${status}">${esc(STATUS_LABEL[status] || status)}</span>`;
}
function ordenarPorUrgencia(a, b) {
  const pa = calcPrazo(a), pb = calcPrazo(b);
  return (pa.ordem ?? 9) - (pb.ordem ?? 9) || a.dataPrazo.localeCompare(b.dataPrazo) || a.numero - b.numero;
}


/* ==========================================================================
   8. ESTADO DA INTERFACE E UTILITÁRIOS DE UI
   ========================================================================== */
const repo = new LabRepository(APP_CONFIG);

const state = {
  user: null,
  view: null,
  entradaArquivos: [],
  entradaPrefill: null,
  filtroTrab: { busca: '', status: 'ativos', prazo: '', clienteId: '' },
  filtroClientes: { busca: '', tipo: '' },
  clienteSel: null,
  painel: { preset: 'mes', de: '', ate: '', tipo: '', clienteId: '' },
  blobUrls: [],
  modalCallback: null,
  cache: null,
};

const NAV = {
  admin: [
    ['painel', 'Painel financeiro', 'chart-column'],
    ['trabalhos', 'Trabalhos', 'clipboard-list'],
    ['entrada', 'Nova entrada', 'circle-plus'],
    ['fila', 'Fila técnica', 'wrench'],
    ['prontos', 'Trabalhos prontos', 'package-check'],
    ['clientes', 'Clientes e pacientes', 'hospital'],
    ['etapas', 'Etapas e valores', 'sliders-horizontal'],
    ['usuarios', 'Usuários', 'users'],
    // A aba de backup só aparece no modo local; na nuvem o backup fica no Painel financeiro.
    ...(APP_CONFIG.mode === 'local' ? [['backup', 'Backup e dados', 'database-backup']] : []),
  ],
  recepcao: [
    ['entrada', 'Nova entrada', 'circle-plus'],
    ['trabalhos', 'Acompanhamento', 'clipboard-list'],
    ['prontos', 'Trabalhos prontos', 'package-check'],
    ['clientes', 'Clientes e pacientes', 'hospital'],
  ],
  tecnico: [
    ['fila', 'Fila de trabalhos', 'wrench'],
    ['trabalhos', 'Todos os trabalhos', 'clipboard-list'],
  ],
};
NAV.master = [['laboratorios', 'Laboratórios', 'flask-conical']];
const VIEW_INICIAL = { admin: 'painel', recepcao: 'entrada', tecnico: 'fila', master: 'laboratorios' };

const pode = {
  iniciar: (u) => ['admin', 'tecnico'].includes(u.perfil),
  concluir: (u) => ['admin', 'tecnico'].includes(u.perfil),
  enviar: (u) => ['admin', 'recepcao'].includes(u.perfil),
  editar: (u) => ['admin', 'recepcao'].includes(u.perfil),
  anexar: (u) => ['admin', 'recepcao'].includes(u.perfil),
  excluir: (u) => u.perfil === 'admin',
  financeiro: (u) => u.perfil === 'admin',
  clientes: (u) => ['admin', 'recepcao'].includes(u.perfil),
};

function toast(msg, tipo = 'ok') {
  const el = document.createElement('div');
  el.className = `toast toast-${tipo}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), 3800);
  setTimeout(() => el.remove(), 4300);
}

function openModal(titulo, html, { size = '' } = {}) {
  $('#modal-title').textContent = titulo;
  $('#modal-body').innerHTML = html;
  const box = $('#modal .modal-box');
  box.className = 'modal-box' + (size ? ' ' + size : '');
  $('#modal').hidden = false;
  document.body.classList.add('no-scroll');
  const first = $('#modal-body input:not([type=hidden]), #modal-body select, #modal-body textarea');
  if (first) setTimeout(() => first.focus(), 30);
}
function closeModal(forcar = false) {
  if (state.modalBloqueado && !forcar) return; // troca de senha obrigatória
  state.modalBloqueado = false;
  $('#modal').hidden = true;
  $('#modal-body').innerHTML = '';
  document.body.classList.remove('no-scroll');
  state.blobUrls.forEach((u) => URL.revokeObjectURL(u));
  state.blobUrls = [];
  if (state.confirmResolve) { state.confirmResolve(false); state.confirmResolve = null; }
}
function confirmar(mensagem, { ok = 'Confirmar', perigo = false, titulo = 'Confirmação' } = {}) {
  return new Promise((resolve) => {
    openModal(titulo, `
      <p class="confirm-msg">${mensagem}</p>
      <div class="form-actions">
        <button class="btn ghost" data-action="confirm-nao">Cancelar</button>
        <button class="btn ${perigo ? 'danger' : 'primary'}" data-action="confirm-sim">${esc(ok)}</button>
      </div>`, { size: 'sm' });
    state.confirmResolve = resolve;
  });
}

/** Carrega tudo o que as telas precisam (uma vez por renderização). */
async function carregarDados() {
  const [trabalhos, clientes, pacientes, etapas, usuarios, anexos] = await Promise.all([
    repo.listTrabalhos(), repo.listClientes(), repo.listPacientes(), repo.listEtapas(),
    repo.listUsuarios(), repo.listAnexos(),
  ]);
  const idx = (arr) => Object.fromEntries(arr.map((x) => [x.id, x]));
  const anexosPorTrab = {};
  anexos.forEach((a) => { anexosPorTrab[a.trabalhoId] = (anexosPorTrab[a.trabalhoId] || 0) + 1; });
  state.cache = {
    trabalhos, clientes, pacientes, etapas, usuarios,
    cli: idx(clientes), pac: idx(pacientes), etp: idx(etapas), usr: idx(usuarios), anexosPorTrab,
  };
  return state.cache;
}

function nomeEtapa(c, t) {
  const e = c.etp[t.etapaId];
  let n = e ? e.nome : '—';
  if (e && e.perguntaCobranca) n += t.geraCobranca ? ' (com cobrança)' : ' (sem cobrança)';
  return n;
}


/* ==========================================================================
   9. RENDERIZAÇÃO PRINCIPAL
   ========================================================================== */
async function render() {
  if (!state.user) {
    $('#app').hidden = true;
    $('#login-screen').hidden = false;
    $('.login-quick').hidden = APP_CONFIG.mode !== 'local';
    $('#login-hint').innerHTML = APP_CONFIG.mode === 'local'
      ? 'Acessos iniciais: <b>admin</b>/admin123 · <b>recepcao</b>/recepcao123 · <b>tecnico</b>/tecnico123 — altere as senhas em Usuários.'
      : '';
    return;
  }
  $('#login-screen').hidden = true;
  $('#app').hidden = false;
  $('#user-name').textContent = state.user.nome;
  const labEl = $('#user-lab');
  if (labEl) { labEl.textContent = state.user.laboratorioNome || ''; labEl.hidden = !state.user.laboratorioNome; }
  const rb = $('#user-role');
  rb.textContent = PERFIS_TODOS[state.user.perfil];
  rb.className = `role-badge role-${state.user.perfil}`;

  const itens = NAV[state.user.perfil];
  if (!itens.some(([v]) => v === state.view)) state.view = VIEW_INICIAL[state.user.perfil];

  const c = state.user.perfil === 'master'
    ? { trabalhos: [], clientes: [], pacientes: [], etapas: [], usuarios: [], cli: {}, pac: {}, etp: {}, usr: {}, anexosPorTrab: {} }
    : await carregarDados();
  const nProntos = c.trabalhos.filter((t) => t.status === STATUS.PRONTO).length;
  const nFila = c.trabalhos.filter((t) => t.status === STATUS.A_COMECAR || t.status === STATUS.EM_ANDAMENTO).length;
  const contador = { prontos: nProntos, fila: nFila };

  $('#sidebar').innerHTML = itens.map(([v, label, icone]) => `
    <button class="nav-item ${state.view === v ? 'active' : ''}" data-action="nav" data-view="${v}">
      <span class="nav-ico">${ico(icone)}</span><span class="nav-label">${esc(label)}</span>
      ${contador[v] ? `<span class="nav-count">${contador[v]}</span>` : ''}
    </button>`).join('');

  const view = $('#view');
  try {
    view.innerHTML = await VIEWS[state.view](c);
    if (AFTER[state.view]) await AFTER[state.view](c);
  } catch (e) {
    console.error(e);
    view.innerHTML = `<div class="card empty">Erro ao carregar a tela: ${esc(e.message)}</div>`;
  }
  if (state.user && state.user.trocarSenha && $('#modal').hidden) {
    modalTrocarSenha(true);
  }
}

function pageHead(titulo, sub = '', acoes = '') {
  return `<div class="page-head">
    <div><h1>${esc(titulo)}</h1>${sub ? `<p>${sub}</p>` : ''}</div>
    ${acoes ? `<div class="page-actions">${acoes}</div>` : ''}
  </div>`;
}

/* ---------- Componente: cartão de trabalho ---------- */
function cardTrabalho(t, c, { acoes = true, compacto = false } = {}) {
  const cli = c.cli[t.clienteId], pac = c.pac[t.pacienteId];
  const p = calcPrazo(t);
  const nAnx = c.anexosPorTrab[t.id] || 0;
  const u = state.user;
  let botoes = '';
  if (acoes) {
    if (t.status === STATUS.A_COMECAR && pode.iniciar(u)) botoes += `<button class="btn primary sm" data-action="iniciar" data-id="${t.id}">${ico('play')}Iniciar trabalho</button>`;
    if (t.status === STATUS.EM_ANDAMENTO && pode.concluir(u)) botoes += `<button class="btn success sm" data-action="concluir" data-id="${t.id}">${ico('circle-check')}Trabalho terminado</button>`;
    if (t.status === STATUS.PRONTO && pode.enviar(u)) botoes += `<button class="btn send sm" data-action="enviar" data-id="${t.id}">${ico('truck')}Trabalho enviado</button>`;
  }
  botoes += `<button class="btn ghost sm" data-action="detalhes" data-id="${t.id}">Detalhes</button>`;
  return `
    <article class="job-card nivel-${p.nivel}">
      <header>
        <span class="job-num">${numTrab(t.numero)}</span>
        ${badgeStatus(t.status)}
        ${badgePrazo(t)}
      </header>
      <h3>${esc(pac ? pac.nome : '—')}</h3>
      <p class="job-cli">${esc(cli ? cli.nome : '—')} <span class="tipo-tag">${esc(cli ? TIPOS_CLIENTE[cli.tipo] : '')}</span></p>
      <p class="job-etapa"><b>${esc(nomeEtapa(c, t))}</b></p>
      ${compacto ? '' : `<p class="job-desc">${esc(t.descricao)}</p>`}
      <dl class="job-datas">
        <div><dt>Recebido</dt><dd>${fmtDate(t.dataRecebimento)}</dd></div>
        <div><dt>Prazo</dt><dd>${fmtDate(t.dataPrazo)}</dd></div>
        ${nAnx ? `<div><dt>Anexos</dt><dd class="com-ico">${ico('paperclip')}${nAnx}</dd></div>` : ''}
      </dl>
      <footer>${botoes}</footer>
    </article>`;
}


/* ==========================================================================
   10. TELAS
   ========================================================================== */
const VIEWS = {};
const AFTER = {};

/* ---------- Nova entrada (Recepção) ---------- */
VIEWS.entrada = async (c) => {
  const etapasAtivas = c.etapas.filter((e) => e.ativo);
  const hoje = todayStr();
  const uso = repo.usoArmazenamento();
  const grupos = Object.entries(TIPOS_CLIENTE).map(([tipo, label]) => {
    const cs = c.clientes.filter((x) => x.tipo === tipo);
    return cs.length ? `<optgroup label="${esc(label)}">${cs.map((x) => `<option value="${x.id}">${esc(x.nome)}</option>`).join('')}</optgroup>` : '';
  }).join('');
  return pageHead('Nova entrada de trabalho',
    'Após a checagem inicial, registre o trabalho. Ele entra automaticamente na fila <b>“A começar”</b> do técnico.') + `
  <form class="card entrada-form" data-form="entrada" id="form-entrada" autocomplete="off" novalidate>
    <fieldset>
      <legend>1 · Cliente</legend>
      <div class="row-inline">
        <label class="grow">Cliente
          <select name="clienteId" id="ent-cliente" required data-change="entrada-cliente">
            <option value="">Selecione o cliente…</option>${grupos}
          </select>
        </label>
        <button type="button" class="btn ghost" data-action="novo-cliente" data-origem="entrada">${ico('plus')}Cadastro rápido</button>
      </div>
    </fieldset>

    <fieldset>
      <legend>2 · Paciente</legend>
      <input type="hidden" name="pacienteId" id="ent-paciente-id">
      <div class="grid-3">
        <label class="span-3">Nome do paciente
          <input name="pacienteNome" id="ent-paciente-nome" list="ent-pacientes-list" required
                 placeholder="Digite para buscar pacientes do cliente" data-input="entrada-paciente">
          <datalist id="ent-pacientes-list"></datalist>
        </label>
        <label>CPF do paciente
          <input name="cpf" id="ent-cpf" inputmode="numeric" placeholder="000.000.000-00" data-input="mask-cpf">
        </label>
        <label>Data de nascimento
          <input type="date" name="dataNascimento" id="ent-nasc" max="${hoje}">
        </label>
        <div class="paciente-info" id="ent-paciente-info"><span class="muted">Selecione um cliente para listar seus pacientes.</span></div>
      </div>
    </fieldset>

    <fieldset>
      <legend>3 · Trabalho</legend>
      <label>Descrição do trabalho
        <textarea name="descricao" rows="3" required placeholder="Ex.: Prótese total superior, cor A2, dentes…"></textarea>
      </label>
      <div class="grid-3">
        <label>Etapa
          <select name="etapaId" id="ent-etapa" required data-change="entrada-etapa">
            <option value="">Selecione…</option>
            ${etapasAtivas.map((e) => `<option value="${e.id}" data-pergunta="${e.perguntaCobranca ? 1 : 0}">${esc(e.nome)}</option>`).join('')}
          </select>
        </label>
        <label>Data de recebimento
          <input type="date" name="dataRecebimento" value="${hoje}" required>
        </label>
        <label>Data prazo de entrega
          <input type="date" name="dataPrazo" value="${addDays(hoje, 7)}" required>
        </label>
      </div>
      <div class="cobranca-box" id="ent-cobranca" hidden>
        <span>Gera cobrança?</span>
        <label class="radio"><input type="radio" name="geraCobranca" value="sim"> Sim</label>
        <label class="radio"><input type="radio" name="geraCobranca" value="nao"> Não <small class="muted">(faturamento R$ 0,00, mantém o custo)</small></label>
      </div>
    </fieldset>

    <fieldset>
      <legend>4 · Anexos (imagem / PDF)</legend>
      <label class="dropzone">
        <input type="file" id="ent-anexos" accept="image/*,application/pdf" multiple data-change="entrada-anexos">
        <span>${ico('paperclip')} Clique para anexar fotos, escaneamentos ou PDFs</span>
      </label>
      ${APP_CONFIG.mode === 'cloudflare' ? `<p class="notice">Anexos são enviados para o armazenamento na nuvem (Cloudflare R2), até ${fmtBytes(APP_CONFIG.maxAnexoBytes)} por arquivo.</p>` : `<p class="notice">
        <b>Armazenamento local:</b> nesta versão os anexos ficam salvos no próprio navegador (limite total ≈ ${fmtBytes(APP_CONFIG.limiteLocalBytes)};
        uso atual ${fmtBytes(uso)}). Imagens são reduzidas automaticamente e cada arquivo pode ter até ${fmtBytes(APP_CONFIG.maxAnexoBytes)}.
        Faça backups com frequência. Na versão com Cloudflare R2 esse limite deixa de existir.
      </p>`}
      <div class="anexo-preview" id="ent-anexos-preview"></div>
    </fieldset>

    <div class="form-actions">
      <button type="button" class="btn ghost" data-action="limpar-entrada">Limpar</button>
      <button type="submit" class="btn primary">Salvar entrada</button>
    </div>
  </form>`;
};
AFTER.entrada = async () => {
  state.entradaArquivos = [];
  const pf = state.entradaPrefill;
  state.entradaPrefill = null;
  if (pf) {
    $('#ent-cliente').value = pf.clienteId || '';
    await atualizarPacientesEntrada();
    if (pf.pacienteId) {
      const p = state.cache.pac[pf.pacienteId];
      if (p) { $('#ent-paciente-nome').value = p.nome; preencherPaciente(p); }
    }
    if (pf.etapaId) { $('#ent-etapa').value = pf.etapaId; toggleCobrancaEntrada(); }
  }
};
async function atualizarPacientesEntrada() {
  const clienteId = $('#ent-cliente').value;
  const lista = clienteId ? await repo.listPacientes(clienteId) : [];
  $('#ent-pacientes-list').innerHTML = lista.map((p) =>
    `<option value="${esc(p.nome)}">${esc(p.cpf ? 'CPF ' + fmtCPF(p.cpf) : 'sem CPF')}${p.dataNascimento ? ' · ' + fmtDate(p.dataNascimento) : ''}</option>`).join('');
  state.entradaPacientes = lista;
  $('#ent-paciente-id').value = '';
  $('#ent-paciente-info').innerHTML = clienteId
    ? `<span class="muted">${lista.length} paciente(s) cadastrados neste cliente. Digite o nome para buscar ou cadastre um novo.</span>`
    : '<span class="muted">Selecione um cliente para listar seus pacientes.</span>';
}
function preencherPaciente(p) {
  $('#ent-paciente-id').value = p.id;
  $('#ent-cpf').value = p.cpf ? maskCPF(p.cpf) : '';
  $('#ent-nasc').value = p.dataNascimento || '';
  $('#ent-paciente-info').innerHTML = `<span class="ok-text">${ico('check')} Paciente existente selecionado${p.dataNascimento ? ' · ' + idade(p.dataNascimento) : ''}.</span>`;
}
function toggleCobrancaEntrada() {
  const opt = $('#ent-etapa').selectedOptions[0];
  const mostra = opt && opt.dataset.pergunta === '1';
  $('#ent-cobranca').hidden = !mostra;
  if (!mostra) $$('#ent-cobranca input').forEach((i) => { i.checked = false; });
}
function renderPreviewArquivos() {
  const box = $('#ent-anexos-preview');
  if (!box) return;
  box.innerHTML = state.entradaArquivos.map((f, i) => {
    const ehImg = f.type.startsWith('image/');
    const thumb = ehImg ? `<img src="${f._url}" alt="">` : '<span class="pdf-ico">PDF</span>';
    return `<div class="anexo-chip">${thumb}<div><b>${esc(f.name)}</b><small>${fmtBytes(f.size)}</small></div>
      <button type="button" class="icon-btn" data-action="remover-arquivo-entrada" data-i="${i}" aria-label="Remover">${ico('x')}</button></div>`;
  }).join('');
}

/* ---------- Trabalhos (lista geral / acompanhamento) ---------- */
VIEWS.trabalhos = async (c) => {
  const f = state.filtroTrab;
  const titulo = state.user.perfil === 'recepcao' ? 'Acompanhamento de trabalhos' : 'Trabalhos';
  return pageHead(titulo, 'Busque por paciente, cliente, CPF, descrição ou número.',
    pode.editar(state.user) ? `<button class="btn primary" data-action="nav" data-view="entrada">${ico('plus')}Nova entrada</button>` : '') + `
  <div class="card filtros">
    <input type="search" placeholder="Buscar…" value="${esc(f.busca)}" data-input="filtro-trab" data-campo="busca" class="grow">
    <select data-change="filtro-trab" data-campo="status">
      <option value="ativos" ${f.status === 'ativos' ? 'selected' : ''}>Em aberto (não enviados)</option>
      <option value="" ${f.status === '' ? 'selected' : ''}>Todos os status</option>
      ${Object.entries(STATUS_LABEL).map(([k, v]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
    </select>
    <select data-change="filtro-trab" data-campo="prazo">
      <option value="">Todos os prazos</option>
      ${[['vermelho', 'Crítico / atrasado'], ['laranja', 'Urgente'], ['amarelo', 'Atenção'], ['verde', 'Confortável']]
        .map(([k, v]) => `<option value="${k}" ${f.prazo === k ? 'selected' : ''}>${v}</option>`).join('')}
    </select>
    <select data-change="filtro-trab" data-campo="clienteId">
      <option value="">Todos os clientes</option>
      ${c.clientes.map((x) => `<option value="${x.id}" ${f.clienteId === x.id ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}
    </select>
  </div>
  <div id="trab-tabela"></div>`;
};
AFTER.trabalhos = (c) => renderTabelaTrabalhos(c);
function renderTabelaTrabalhos(c = state.cache) {
  const f = state.filtroTrab;
  const q = norm(f.busca);
  const lista = c.trabalhos.filter((t) => {
    if (f.status === 'ativos' && t.status === STATUS.ENVIADO) return false;
    if (f.status && f.status !== 'ativos' && t.status !== f.status) return false;
    if (f.clienteId && t.clienteId !== f.clienteId) return false;
    if (f.prazo && calcPrazo(t).nivel !== f.prazo) return false;
    if (q) {
      const cli = c.cli[t.clienteId], pac = c.pac[t.pacienteId];
      const alvo = norm([numTrab(t.numero), t.numero, t.descricao, cli && cli.nome, pac && pac.nome, pac && pac.cpf, pac && fmtCPF(pac.cpf)].join(' '));
      if (!alvo.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => {
    if ((a.status === STATUS.ENVIADO) !== (b.status === STATUS.ENVIADO)) return a.status === STATUS.ENVIADO ? 1 : -1;
    return a.status === STATUS.ENVIADO ? b.enviadoEm.localeCompare(a.enviadoEm) : ordenarPorUrgencia(a, b);
  });

  const u = state.user;
  const linhas = lista.map((t) => {
    const cli = c.cli[t.clienteId], pac = c.pac[t.pacienteId];
    let acao = '';
    if (t.status === STATUS.A_COMECAR && pode.iniciar(u)) acao = `<button class="btn primary xs" data-action="iniciar" data-id="${t.id}">Iniciar</button>`;
    else if (t.status === STATUS.EM_ANDAMENTO && pode.concluir(u)) acao = `<button class="btn success xs" data-action="concluir" data-id="${t.id}">Terminado</button>`;
    else if (t.status === STATUS.PRONTO && pode.enviar(u)) acao = `<button class="btn send xs" data-action="enviar" data-id="${t.id}">Enviado</button>`;
    return `<tr class="nivel-${calcPrazo(t).nivel}">
      <td data-label="Nº"><b>${numTrab(t.numero)}</b></td>
      <td data-label="Paciente">${esc(pac ? pac.nome : '—')}${c.anexosPorTrab[t.id] ? ' <span title="Anexos" class="anexo-flag">' + ico('paperclip') + '</span>' : ''}</td>
      <td data-label="Cliente">${esc(cli ? cli.nome : '—')}<br><small class="muted">${esc(cli ? TIPOS_CLIENTE[cli.tipo] : '')}</small></td>
      <td data-label="Etapa">${esc(nomeEtapa(c, t))}</td>
      <td data-label="Recebido">${fmtDate(t.dataRecebimento)}</td>
      <td data-label="Prazo">${fmtDate(t.dataPrazo)}</td>
      <td data-label="Alerta">${badgePrazo(t)}</td>
      <td data-label="Status">${badgeStatus(t.status)}</td>
      <td data-label="" class="acoes">${acao}<button class="btn ghost xs" data-action="detalhes" data-id="${t.id}">Ver</button></td>
    </tr>`;
  }).join('');
  $('#trab-tabela').innerHTML = lista.length ? `
    <div class="card table-wrap">
      <table class="tabela responsive">
        <thead><tr><th>Nº</th><th>Paciente</th><th>Cliente</th><th>Etapa</th><th>Recebido</th><th>Prazo</th><th>Alerta</th><th>Status</th><th></th></tr></thead>
        <tbody>${linhas}</tbody>
      </table>
      <p class="table-foot muted">${lista.length} trabalho(s)</p>
    </div>` : '<div class="card empty">Nenhum trabalho encontrado com esses filtros.</div>';
}

/* ---------- Fila do técnico ---------- */
VIEWS.fila = async (c) => {
  const aComecar = c.trabalhos.filter((t) => t.status === STATUS.A_COMECAR).sort(ordenarPorUrgencia);
  const andamento = c.trabalhos.filter((t) => t.status === STATUS.EM_ANDAMENTO).sort(ordenarPorUrgencia);
  const concluidas = (await repo.listEtapasConcluidas()).slice(0, 8);
  const col = (titulo, cls, lista, vazio) => `
    <section class="kanban-col ${cls}">
      <h2>${titulo} <span class="count">${lista.length}</span></h2>
      ${lista.length ? lista.map((t) => cardTrabalho(t, c)).join('') : `<div class="empty small">${vazio}</div>`}
    </section>`;
  return pageHead('Fila de trabalhos', 'Ordenada por urgência do prazo. Inicie um trabalho e, ao terminar, envie para a recepção.') + `
    <div class="legenda-prazo card">
      <span class="prazo prazo-verde"><i></i>Confortável (&gt; 50%)</span>
      <span class="prazo prazo-amarelo"><i></i>Atenção (25–50%)</span>
      <span class="prazo prazo-laranja"><i></i>Urgente (&lt; 25% / véspera)</span>
      <span class="prazo prazo-vermelho"><i></i>Vence hoje / atrasado</span>
    </div>
    <div class="kanban">
      ${col('A começar', 'col-comecar', aComecar, 'Nenhum trabalho aguardando.')}
      ${col('Em andamento', 'col-andamento', andamento, 'Nenhum trabalho em andamento.')}
    </div>
    <section class="card">
      <h2 class="card-title">Últimas etapas terminadas</h2>
      ${concluidas.length ? `<ul class="lista-simples">${concluidas.map((e) => `
        <li><span>${fmtDateTime(e.concluidoEm)}</span><b>${esc(e.pacienteNome)}</b><span>${esc(e.etapaNome)}</span><span class="muted">${esc(e.clienteNome)} · ${esc(e.tecnicoNome)}</span></li>`).join('')}</ul>`
        : '<p class="muted">Nenhuma etapa concluída ainda.</p>'}
    </section>`;
};

/* ---------- Trabalhos prontos (Recepção) ---------- */
VIEWS.prontos = async (c) => {
  const prontos = c.trabalhos.filter((t) => t.status === STATUS.PRONTO)
    .sort((a, b) => a.dataPrazo.localeCompare(b.dataPrazo));
  const enviados = c.trabalhos.filter((t) => t.status === STATUS.ENVIADO)
    .sort((a, b) => b.enviadoEm.localeCompare(a.enviadoEm)).slice(0, 12);
  return pageHead('Trabalhos prontos', 'Trabalhos terminados pelo técnico aguardando despacho. Após entregar, clique em <b>“Trabalho enviado”</b>.') + `
    <div class="banner-pronto">${ico('package-check')} ${prontos.length} trabalho(s) <b>Pronto para envio</b></div>
    ${prontos.length ? `<div class="cards-grid">${prontos.map((t) => cardTrabalho(t, c)).join('')}</div>`
      : '<div class="card empty">Nenhum trabalho pronto para envio no momento.</div>'}
    <h2 class="section-title">Enviados recentemente</h2>
    ${enviados.length ? `<div class="cards-grid">${enviados.map((t) => cardTrabalho(t, c, { compacto: true })).join('')}</div>`
      : '<div class="card empty small">Nenhum envio registrado.</div>'}`;
};

/* ---------- Clientes e pacientes ---------- */
VIEWS.clientes = async (c) => {
  const f = state.filtroClientes;
  const podeEditar = pode.clientes(state.user);
  const q = norm(f.busca);
  const pacPorCli = {};
  c.pacientes.forEach((p) => { (pacPorCli[p.clienteId] = pacPorCli[p.clienteId] || []).push(p); });
  const lista = c.clientes.filter((x) => (!f.tipo || x.tipo === f.tipo) &&
    (!q || norm(x.nome).includes(q) || (pacPorCli[x.id] || []).some((p) => norm(p.nome).includes(q) || p.cpf.includes(onlyDigits(f.busca) || '###'))));
  if (state.clienteSel && !c.cli[state.clienteSel]) state.clienteSel = null;
  if (!state.clienteSel && lista[0]) state.clienteSel = lista[0].id;
  const sel = c.cli[state.clienteSel];

  const tabs = [['', 'Todos'], ...Object.entries(TIPOS_CLIENTE)].map(([k, v]) =>
    `<button class="tab ${f.tipo === k ? 'active' : ''}" data-action="filtro-tipo-cliente" data-tipo="${k}">${esc(v)}
      <span>${k ? c.clientes.filter((x) => x.tipo === k).length : c.clientes.length}</span></button>`).join('');

  let detalhe = '<div class="card empty">Cadastre o primeiro cliente para começar.</div>';
  if (sel) {
    const pacs = (pacPorCli[sel.id] || []).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));
    const trabs = c.trabalhos.filter((t) => t.clienteId === sel.id);
    const contaPac = {};
    trabs.forEach((t) => { contaPac[t.pacienteId] = (contaPac[t.pacienteId] || 0) + 1; });
    const abertos = trabs.filter((t) => t.status !== STATUS.ENVIADO).sort(ordenarPorUrgencia);
    detalhe = `
      <div class="card">
        <div class="cliente-head">
          <div>
            <span class="tipo-tag tipo-${sel.tipo}">${esc(TIPOS_CLIENTE[sel.tipo])}</span>
            <h2>${esc(sel.nome)}</h2>
            <p class="muted">${[sel.documento, sel.telefone, sel.email].filter(Boolean).map(esc).join(' · ') || 'Sem dados de contato'}</p>
            ${sel.observacoes ? `<p class="obs">${esc(sel.observacoes)}</p>` : ''}
          </div>
          ${podeEditar ? `<div class="btn-row">
            <button class="btn ghost sm" data-action="editar-cliente" data-id="${sel.id}">Editar</button>
            ${!trabs.length ? `<button class="btn ghost sm danger-text" data-action="excluir-cliente" data-id="${sel.id}">Excluir</button>` : ''}
          </div>` : ''}
        </div>
        <div class="mini-stats">
          <div><b>${pacs.length}</b><span>pacientes</span></div>
          <div><b>${abertos.length}</b><span>em aberto</span></div>
          <div><b>${trabs.filter((t) => t.status === STATUS.ENVIADO).length}</b><span>enviados</span></div>
        </div>
      </div>
      <div class="card">
        <div class="card-title-row">
          <h3 class="card-title">Pacientes</h3>
          ${podeEditar ? `<button class="btn primary sm" data-action="novo-paciente" data-cliente="${sel.id}">${ico('plus')}Paciente</button>` : ''}
        </div>
        ${pacs.length ? `<div class="table-wrap"><table class="tabela responsive">
          <thead><tr><th>Nome</th><th>CPF</th><th>Nascimento</th><th>Trabalhos</th><th></th></tr></thead>
          <tbody>${pacs.map((p) => `<tr>
            <td data-label="Nome"><b>${esc(p.nome)}</b></td>
            <td data-label="CPF">${esc(fmtCPF(p.cpf))}</td>
            <td data-label="Nascimento">${fmtDate(p.dataNascimento)} <small class="muted">${idade(p.dataNascimento)}</small></td>
            <td data-label="Trabalhos">${contaPac[p.id] || 0}</td>
            <td class="acoes">
              <button class="btn ghost xs" data-action="historico-paciente" data-id="${p.id}">Histórico</button>
              ${podeEditar ? `<button class="btn ghost xs" data-action="editar-paciente" data-id="${p.id}">Editar</button>
              <button class="btn ghost xs" data-action="nova-entrada-paciente" data-id="${p.id}">${ico('plus')}Trabalho</button>` : ''}
            </td></tr>`).join('')}</tbody></table></div>`
          : '<p class="muted">Nenhum paciente cadastrado para este cliente.</p>'}
      </div>
      <div class="card">
        <h3 class="card-title">Trabalhos em aberto</h3>
        ${abertos.length ? `<div class="cards-grid">${abertos.map((t) => cardTrabalho(t, c, { compacto: true })).join('')}</div>`
          : '<p class="muted">Nenhum trabalho em aberto.</p>'}
      </div>`;
  }

  return pageHead('Clientes e pacientes', 'Clientes por tipo: Clínica, Órgão Público e Particular — cada um com seus pacientes.',
    podeEditar ? '<button class="btn primary" data-action="novo-cliente">' + ico('plus') + 'Novo cliente</button>' : '') + `
    <div class="tabs">${tabs}</div>
    <div class="clientes-layout">
      <aside class="card cliente-lista">
        <input type="search" placeholder="Buscar cliente, paciente ou CPF…" value="${esc(f.busca)}" data-input="filtro-clientes">
        <ul>${lista.map((x) => `
          <li><button class="${x.id === state.clienteSel ? 'active' : ''}" data-action="sel-cliente" data-id="${x.id}">
            <b>${esc(x.nome)}</b><small>${esc(TIPOS_CLIENTE[x.tipo])} · ${(pacPorCli[x.id] || []).length} paciente(s)</small>
          </button></li>`).join('') || '<li class="muted pad">Nenhum cliente encontrado.</li>'}</ul>
      </aside>
      <div class="cliente-detalhe">${detalhe}</div>
    </div>`;
};

/* ---------- Etapas e valores (Admin) ---------- */
VIEWS.etapas = async (c) => pageHead('Etapas, custos e faturamento',
  'Defina o <b>custo</b> e o <b>valor cobrado</b> de cada etapa. Alterações valem para as próximas etapas concluídas; o histórico mantém os valores da época.',
  '<button class="btn primary" data-action="nova-etapa">' + ico('plus') + 'Nova etapa</button>') + `
  <div class="card table-wrap">
    <table class="tabela responsive">
      <thead><tr><th>#</th><th>Etapa</th><th class="num">Custo</th><th class="num">Faturamento</th><th class="num">Lucro unitário</th><th>Pergunta cobrança?</th><th>Situação</th><th></th></tr></thead>
      <tbody>${c.etapas.map((e) => `<tr class="${e.ativo ? '' : 'inativo'}">
        <td data-label="#">${e.ordem}</td>
        <td data-label="Etapa"><b>${esc(e.nome)}</b></td>
        <td data-label="Custo" class="num">${money(e.custo)}</td>
        <td data-label="Faturamento" class="num">${money(e.faturamento)}</td>
        <td data-label="Lucro unitário" class="num ${e.faturamento - e.custo < 0 ? 'neg' : 'pos'}">${money(e.faturamento - e.custo)}</td>
        <td data-label="Pergunta cobrança?">${e.perguntaCobranca ? 'Sim — “Gera cobrança?”' : 'Não'}</td>
        <td data-label="Situação">${e.ativo ? '<span class="pill ok">Ativa</span>' : '<span class="pill off">Inativa</span>'}</td>
        <td class="acoes"><button class="btn ghost xs" data-action="editar-etapa" data-id="${e.id}">Editar</button></td>
      </tr>`).join('')}</tbody>
    </table>
  </div>
  <p class="notice">Na etapa com “Gera cobrança?” (ex.: <b>Conserto</b>), quando a recepção marcar <b>Não</b>, o faturamento da ocorrência é R$ 0,00 e o custo é mantido.</p>`;

/* ---------- Usuários (Admin) ---------- */
VIEWS.usuarios = async (c) => pageHead('Usuários e acessos', 'Crie e gerencie os acessos de Recepção, Técnico e Admin.',
  '<button class="btn primary" data-action="novo-usuario">' + ico('plus') + 'Novo usuário</button>') + `
  <div class="card table-wrap">
    <table class="tabela responsive">
      <thead><tr><th>Nome</th><th>Usuário</th><th>Perfil</th><th>Situação</th><th>Criado em</th><th></th></tr></thead>
      <tbody>${c.usuarios.map((u) => `<tr class="${u.ativo ? '' : 'inativo'}">
        <td data-label="Nome"><b>${esc(u.nome)}</b>${u.id === state.user.id ? ' <small class="muted">(você)</small>' : ''}</td>
        <td data-label="Usuário"><code>${esc(u.login)}</code></td>
        <td data-label="Perfil"><span class="role-badge role-${u.perfil}">${PERFIS[u.perfil]}</span></td>
        <td data-label="Situação">${u.ativo ? '<span class="pill ok">Ativo</span>' : '<span class="pill off">Inativo</span>'}</td>
        <td data-label="Criado em">${fmtDate(u.createdAt)}</td>
        <td class="acoes">
          <button class="btn ghost xs" data-action="editar-usuario" data-id="${u.id}">Editar</button>
          ${u.id !== state.user.id ? `<button class="btn ghost xs" data-action="toggle-usuario" data-id="${u.id}">${u.ativo ? 'Desativar' : 'Ativar'}</button>` : ''}
        </td></tr>`).join('')}</tbody>
    </table>
  </div>`;

/* ---------- Painel financeiro (Admin) ---------- */
function periodoPainel() {
  const p = state.painel;
  const hoje = todayStr();
  const ym = hoje.slice(0, 7);
  switch (p.preset) {
    case 'hoje': return [hoje, hoje];
    case 'mes': return [ym + '-01', hoje];
    case 'mes_anterior': {
      const [y, m] = ym.split('-').map(Number);
      const ini = new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
      const fim = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
      return [ini, fim];
    }
    case '30d': return [addDays(hoje, -29), hoje];
    case 'ano': return [hoje.slice(0, 4) + '-01-01', hoje];
    case 'personalizado': return [p.de || '0000-01-01', p.ate || '9999-12-31'];
    default: return ['0000-01-01', '9999-12-31'];
  }
}
function filtrarConcluidas(lista) {
  const [de, ate] = periodoPainel();
  const p = state.painel;
  return lista.filter((e) => {
    const d = isoToLocalDate(e.concluidoEm);
    return d >= de && d <= ate && (!p.tipo || e.clienteTipo === p.tipo) && (!p.clienteId || e.clienteId === p.clienteId);
  });
}
VIEWS.painel = async (c) => {
  const p = state.painel;
  const todas = await repo.listEtapasConcluidas();
  const lista = filtrarConcluidas(todas);
  const fat = round2(lista.reduce((s, e) => s + e.faturamento, 0));
  const custo = round2(lista.reduce((s, e) => s + e.custo, 0));
  const lucro = round2(fat - custo);
  const margem = fat > 0 ? (lucro / fat) * 100 : 0;
  const ativos = c.trabalhos.filter((t) => t.status !== STATUS.ENVIADO);
  const atrasados = ativos.filter((t) => calcPrazo(t).nivel === 'vermelho').length;
  const contaStatus = (s) => c.trabalhos.filter((t) => t.status === s).length;

  const agrupar = (chave, nome) => {
    const g = {};
    lista.forEach((e) => {
      const k = e[chave] || '—';
      g[k] = g[k] || { nome: nome(e), qtd: 0, fat: 0, custo: 0 };
      g[k].qtd++; g[k].fat += e.faturamento; g[k].custo += e.custo;
    });
    return Object.values(g).sort((a, b) => b.fat - a.fat || b.qtd - a.qtd);
  };
  const tabelaGrupo = (titulo, linhas) => `
    <div class="card">
      <h3 class="card-title">${titulo}</h3>
      ${linhas.length ? `<div class="table-wrap"><table class="tabela compacta">
        <thead><tr><th></th><th class="num">Qtd</th><th class="num">Faturamento</th><th class="num">Custo</th><th class="num">Lucro</th></tr></thead>
        <tbody>${linhas.map((l) => `<tr><td>${esc(l.nome)}</td><td class="num">${l.qtd}</td><td class="num">${money(l.fat)}</td>
          <td class="num">${money(l.custo)}</td><td class="num ${l.fat - l.custo < 0 ? 'neg' : 'pos'}">${money(l.fat - l.custo)}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">Sem dados no período.</p>'}
    </div>`;

  const presets = [['hoje', 'Hoje'], ['mes', 'Este mês'], ['mes_anterior', 'Mês anterior'], ['30d', 'Últimos 30 dias'], ['ano', 'Este ano'], ['tudo', 'Tudo'], ['personalizado', 'Personalizado']];
  const [de, ate] = periodoPainel();
  const periodoTxt = p.preset === 'tudo' ? 'todo o período' : `${fmtDate(de)} a ${fmtDate(ate)}`;

  return pageHead('Painel financeiro', `Faturamento, custos e lucro das etapas concluídas — ${periodoTxt}.`,
    `<button class="btn ghost" data-action="exportar-csv">${ico('download')}Exportar CSV</button>
     <button class="btn ghost" data-action="exportar-backup" title="Cópia de segurança completa em JSON">${ico('database-backup')}Exportar backup</button>`) + `
  <div class="card filtros">
    <select data-change="painel" data-campo="preset">
      ${presets.map(([k, v]) => `<option value="${k}" ${p.preset === k ? 'selected' : ''}>${v}</option>`).join('')}
    </select>
    ${p.preset === 'personalizado' ? `
      <label class="inline">De <input type="date" value="${esc(p.de)}" data-change="painel" data-campo="de"></label>
      <label class="inline">Até <input type="date" value="${esc(p.ate)}" data-change="painel" data-campo="ate"></label>` : ''}
    <select data-change="painel" data-campo="tipo">
      <option value="">Todos os tipos de cliente</option>
      ${Object.entries(TIPOS_CLIENTE).map(([k, v]) => `<option value="${k}" ${p.tipo === k ? 'selected' : ''}>${v}</option>`).join('')}
    </select>
    <select data-change="painel" data-campo="clienteId">
      <option value="">Todos os clientes</option>
      ${c.clientes.map((x) => `<option value="${x.id}" ${p.clienteId === x.id ? 'selected' : ''}>${esc(x.nome)}</option>`).join('')}
    </select>
  </div>

  <div class="kpis">
    <div class="kpi kpi-fat"><span>Faturamento</span><b>${money(fat)}</b><small>${lista.length} etapa(s) concluída(s)</small></div>
    <div class="kpi kpi-custo"><span>Custo</span><b>${money(custo)}</b><small>soma dos custos das etapas</small></div>
    <div class="kpi kpi-lucro ${lucro < 0 ? 'neg' : ''}"><span>Lucro líquido</span><b>${money(lucro)}</b><small>Faturamento − Custo</small></div>
    <div class="kpi"><span>Margem</span><b>${margem.toFixed(1).replace('.', ',')}%</b><small>lucro / faturamento</small></div>
  </div>

  <div class="status-strip">
    <button data-action="ir-trabalhos" data-status="a_comecar"><b>${contaStatus(STATUS.A_COMECAR)}</b><span>A começar</span></button>
    <button data-action="ir-trabalhos" data-status="em_andamento"><b>${contaStatus(STATUS.EM_ANDAMENTO)}</b><span>Em andamento</span></button>
    <button data-action="ir-trabalhos" data-status="pronto_envio"><b>${contaStatus(STATUS.PRONTO)}</b><span>Prontos para envio</span></button>
    <button data-action="ir-trabalhos" data-status="enviado"><b>${contaStatus(STATUS.ENVIADO)}</b><span>Enviados</span></button>
    <button data-action="ir-trabalhos" data-prazo="vermelho" class="${atrasados ? 'alerta' : ''}"><b>${atrasados}</b><span>Vencem hoje / atrasados</span></button>
  </div>

  <div class="grid-2">
    ${tabelaGrupo('Por etapa', agrupar('etapaId', (e) => e.etapaNome))}
    ${tabelaGrupo('Por cliente', agrupar('clienteId', (e) => e.clienteNome))}
  </div>

  <div class="card">
    <h3 class="card-title">Etapas concluídas <small class="muted">(${lista.length})</small></h3>
    ${lista.length ? `<div class="table-wrap"><table class="tabela responsive">
      <thead><tr><th>Data/hora</th><th>Cliente</th><th>Paciente</th><th>Etapa</th><th>Técnico</th><th class="num">Custo</th><th class="num">Faturamento</th><th class="num">Lucro</th></tr></thead>
      <tbody>${lista.map((e) => `<tr>
        <td data-label="Data/hora">${fmtDateTime(e.concluidoEm)}</td>
        <td data-label="Cliente">${esc(e.clienteNome)}<br><small class="muted">${esc(TIPOS_CLIENTE[e.clienteTipo] || '')}</small></td>
        <td data-label="Paciente"><button class="link" data-action="detalhes" data-id="${e.trabalhoId}">${esc(e.pacienteNome)}</button></td>
        <td data-label="Etapa">${esc(e.etapaNome)}${e.geraCobranca ? '' : ' <span class="pill off" title="Sem cobrança">sem cobrança</span>'}</td>
        <td data-label="Técnico">${esc(e.tecnicoNome || '—')}</td>
        <td data-label="Custo" class="num">${money(e.custo)}</td>
        <td data-label="Faturamento" class="num">${money(e.faturamento)}</td>
        <td data-label="Lucro" class="num ${e.faturamento - e.custo < 0 ? 'neg' : 'pos'}">${money(e.faturamento - e.custo)}</td>
      </tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="5"><b>Total</b></td><td class="num"><b>${money(custo)}</b></td><td class="num"><b>${money(fat)}</b></td><td class="num ${lucro < 0 ? 'neg' : 'pos'}"><b>${money(lucro)}</b></td></tr></tfoot>
    </table></div>` : '<p class="muted">Nenhuma etapa concluída no período selecionado.</p>'}
  </div>`;
};

/* ---------- Backup e dados (Admin) ---------- */
VIEWS.backup = async () => {
  const uso = repo.usoArmazenamento();
  const pct = Math.min(100, (uso / APP_CONFIG.limiteLocalBytes) * 100);
  const nuvem = APP_CONFIG.mode === 'cloudflare';
  return pageHead('Backup e dados', nuvem
    ? 'Os dados ficam na nuvem (Cloudflare D1 + R2) e são compartilhados entre todos os computadores.'
    : 'Os dados desta versão ficam apenas neste navegador/computador. Exporte backups regularmente.') + `
  <div class="grid-2">
    <div class="card">
      <h3 class="card-title">Exportar backup</h3>
      <p>Gera um arquivo <code>.json</code> com usuários, clientes, pacientes, etapas, trabalhos e histórico${nuvem ? ' (os arquivos anexados ficam no R2 e não entram no JSON)' : ' e anexos'}.</p>
      <button class="btn primary" data-action="exportar-backup">${ico('download')}Baixar backup (JSON)</button>
    </div>
    <div class="card">
      <h3 class="card-title">Importar backup</h3>
      <p>Substitui <b>todos</b> os dados atuais pelo conteúdo do arquivo.${nuvem ? ' Use para trazer os dados da versão local para a nuvem — os anexos vão para o R2 e os <b>usuários da nuvem são mantidos</b>.' : ''}</p>
      <label class="btn ghost file-btn">${ico('upload')}Escolher arquivo…
        <input type="file" accept="application/json,.json" data-change="importar-backup" hidden>
      </label>
    </div>
    ${nuvem ? '' : `<div class="card">
      <h3 class="card-title">Uso do armazenamento local</h3>
      <div class="meter"><div style="width:${pct.toFixed(1)}%" class="${pct > 80 ? 'alto' : ''}"></div></div>
      <p>${fmtBytes(uso)} de ≈ ${fmtBytes(APP_CONFIG.limiteLocalBytes)} (${pct.toFixed(0)}%). Anexos são os itens que mais ocupam espaço.</p>
    </div>`}
    <div class="card">
      <h3 class="card-title">Modo de armazenamento</h3>
      <p>Modo atual: <span class="pill ok">${nuvem ? 'Nuvem (Cloudflare)' : 'Local (navegador)'}</span></p>
      <p class="muted">${nuvem ? `API: <code>${esc(APP_CONFIG.apiBaseUrl)}</code>` : 'Para usar a nuvem, preencha <code>apiBaseUrl</code> no início do <code>script.js</code>.'}</p>
    </div>
    <div class="card">
      <h3 class="card-title">Dados de demonstração</h3>
      <p>Adiciona 3 clientes e 5 trabalhos de exemplo em vários status para testar o fluxo.</p>
      <button class="btn ghost" data-action="carregar-demo">Carregar demonstração</button>
    </div>
    ${nuvem ? '' : `<div class="card danger-zone">
      <h3 class="card-title">Apagar todos os dados</h3>
      <p>Remove tudo e restaura usuários e etapas iniciais. Faça um backup antes.</p>
      <button class="btn danger" data-action="limpar-tudo">Apagar tudo</button>
    </div>`}
  </div>`;
};


/* ==========================================================================
   11. MODAIS (detalhes, formulários)
   ========================================================================== */
async function abrirDetalhes(id) {
  const c = state.cache || await carregarDados();
  const t = await repo.getTrabalho(id);
  if (!t) return toast('Trabalho não encontrado.', 'erro');
  const [eventos, anexos] = await Promise.all([repo.listEventos(id), repo.listAnexos(id)]);
  const cli = c.cli[t.clienteId], pac = c.pac[t.pacienteId], etp = c.etp[t.etapaId];
  const u = state.user;
  const p = calcPrazo(t);
  const registro = pode.financeiro(u) ? (await repo.listEtapasConcluidas()).find((e) => e.trabalhoId === id) : null;

  let fin = '';
  if (pode.financeiro(u) && etp) {
    const custo = registro ? registro.custo : etp.custo;
    const fat = registro ? registro.faturamento : (t.geraCobranca === false ? 0 : etp.faturamento);
    fin = `<div class="fin-box">
      <div><span>Custo</span><b>${money(custo)}</b></div>
      <div><span>Faturamento</span><b>${money(fat)}</b></div>
      <div><span>Lucro</span><b class="${fat - custo < 0 ? 'neg' : 'pos'}">${money(fat - custo)}</b></div>
      <small class="muted">${registro ? 'Valores registrados na conclusão.' : 'Previsão com os valores atuais da etapa.'}</small>
    </div>`;
  }

  let botoes = '';
  if (t.status === STATUS.A_COMECAR && pode.iniciar(u)) botoes += `<button class="btn primary" data-action="iniciar" data-id="${t.id}">${ico('play')}Iniciar trabalho</button>`;
  if (t.status === STATUS.EM_ANDAMENTO && pode.concluir(u)) botoes += `<button class="btn success" data-action="concluir" data-id="${t.id}">${ico('circle-check')}Trabalho terminado</button>`;
  if (t.status === STATUS.PRONTO && pode.enviar(u)) botoes += `<button class="btn send" data-action="enviar" data-id="${t.id}">${ico('truck')}Trabalho enviado</button>`;
  if (t.status !== STATUS.ENVIADO && pode.editar(u)) botoes += `<button class="btn ghost" data-action="editar-trabalho" data-id="${t.id}">Editar</button>`;
  if (pode.editar(u)) botoes += `<button class="btn ghost" data-action="nova-entrada-paciente" data-id="${t.pacienteId}" data-etapa="">${ico('plus')}Nova etapa p/ este paciente</button>`;
  if (t.status === STATUS.A_COMECAR && pode.excluir(u)) botoes += `<button class="btn ghost danger-text" data-action="excluir-trabalho" data-id="${t.id}">Excluir</button>`;

  openModal(`Trabalho ${numTrab(t.numero)}`, `
    <div class="det-top">
      ${badgeStatus(t.status)} ${badgePrazo(t)}
      <span class="muted">${esc(p.detalhe)}</span>
    </div>
    <div class="det-grid">
      <div><span>Paciente</span><b>${esc(pac ? pac.nome : '—')}</b></div>
      <div><span>CPF</span><b>${esc(pac ? fmtCPF(pac.cpf) : '—')}</b></div>
      <div><span>Nascimento</span><b>${pac ? fmtDate(pac.dataNascimento) : '—'} <small class="muted">${pac ? idade(pac.dataNascimento) : ''}</small></b></div>
      <div><span>Cliente</span><b>${esc(cli ? cli.nome : '—')}</b><small class="muted">${esc(cli ? TIPOS_CLIENTE[cli.tipo] : '')}</small></div>
      <div><span>Etapa</span><b>${esc(nomeEtapa(c, t))}</b></div>
      <div><span>Recebimento</span><b>${fmtDate(t.dataRecebimento)}</b></div>
      <div><span>Prazo de entrega</span><b>${fmtDate(t.dataPrazo)}</b></div>
      <div><span>Técnico</span><b>${esc(t.tecnicoId && c.usr[t.tecnicoId] ? c.usr[t.tecnicoId].nome : '—')}</b></div>
      <div class="span-all"><span>Descrição</span><p>${esc(t.descricao)}</p></div>
    </div>
    ${fin}
    <h3 class="sub">Anexos</h3>
    <div class="anexo-preview">
      ${anexos.map((a) => `<div class="anexo-chip">
        <span class="${a.mimeType === 'application/pdf' ? 'pdf-ico' : 'img-ico'}">${a.mimeType === 'application/pdf' ? 'PDF' : 'IMG'}</span>
        <div><b>${esc(a.nome)}</b><small>${fmtBytes(a.tamanho || 0)} · ${fmtDateTime(a.createdAt)}</small></div>
        <button class="btn ghost xs" data-action="ver-anexo" data-id="${a.id}" data-trab="${t.id}">Abrir</button>
        ${pode.anexar(u) ? `<button class="icon-btn" data-action="remover-anexo" data-id="${a.id}" data-trab="${t.id}" title="Remover">${ico('x')}</button>` : ''}
      </div>`).join('') || '<p class="muted">Nenhum anexo.</p>'}
    </div>
    ${pode.anexar(u) ? `<label class="btn ghost sm file-btn">${ico('paperclip')}Adicionar anexo
      <input type="file" accept="image/*,application/pdf" multiple hidden data-change="anexar-trabalho" data-id="${t.id}"></label>` : ''}
    <h3 class="sub">Histórico</h3>
    <ol class="timeline">${eventos.map((e) => `<li><time>${fmtDateTime(e.createdAt)}</time><span>${esc(e.descricao)}</span><small class="muted">${esc(e.usuarioNome)}</small></li>`).join('')}</ol>
    <div class="form-actions wrap">${botoes}</div>`, { size: 'lg' });
}

async function abrirAnexo(id, trabalhoId) {
  const meta = (await repo.listAnexos(trabalhoId)).find((a) => a.id === id);
  const blob = await repo.getAnexoBlob(id);
  const url = URL.createObjectURL(blob);
  state.blobUrls.push(url);
  const ehPdf = blob.type === 'application/pdf';
  openModal(meta ? meta.nome : 'Anexo', `
    <div class="viewer">${ehPdf ? `<iframe src="${url}" title="PDF"></iframe>` : `<img src="${url}" alt="${esc(meta ? meta.nome : '')}">`}</div>
    <div class="form-actions wrap">
      <button class="btn ghost" data-action="detalhes" data-id="${trabalhoId}">← Voltar ao trabalho</button>
      <a class="btn ghost" href="${url}" target="_blank" rel="noopener">Abrir em nova aba</a>
      <a class="btn primary" href="${url}" download="${esc(meta ? meta.nome : 'anexo')}">Baixar</a>
    </div>`, { size: 'lg' });
}

function modalCliente(cli = null, origem = '') {
  const x = cli || { tipo: 'clinica' };
  state.modalOrigem = origem;
  openModal(cli ? 'Editar cliente' : 'Novo cliente', `
    <form data-form="cliente" class="form-stack">
      <input type="hidden" name="id" value="${esc(x.id || '')}">
      <label>Nome <input name="nome" required value="${esc(x.nome || '')}" placeholder="Nome da clínica, órgão ou dentista"></label>
      <label>Tipo
        <select name="tipo" required>${Object.entries(TIPOS_CLIENTE).map(([k, v]) => `<option value="${k}" ${x.tipo === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      </label>
      <div class="grid-2">
        <label>CNPJ / CPF / CRO <input name="documento" value="${esc(x.documento || '')}"></label>
        <label>Telefone <input name="telefone" value="${esc(x.telefone || '')}" inputmode="tel"></label>
      </div>
      <label>E-mail <input name="email" type="email" value="${esc(x.email || '')}"></label>
      <label>Observações <textarea name="observacoes" rows="2">${esc(x.observacoes || '')}</textarea></label>
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
        <button class="btn primary">Salvar cliente</button>
      </div>
    </form>`);
}

function modalPaciente(pac, clienteId) {
  const x = pac || { clienteId };
  const c = state.cache;
  openModal(pac ? 'Editar paciente' : 'Novo paciente', `
    <form data-form="paciente" class="form-stack">
      <input type="hidden" name="id" value="${esc(x.id || '')}">
      <label>Cliente
        <select name="clienteId" required>${c.clientes.map((k) => `<option value="${k.id}" ${x.clienteId === k.id ? 'selected' : ''}>${esc(k.nome)}</option>`).join('')}</select>
      </label>
      <label>Nome do paciente <input name="nome" required value="${esc(x.nome || '')}"></label>
      <div class="grid-2">
        <label>CPF <input name="cpf" value="${esc(x.cpf ? maskCPF(x.cpf) : '')}" data-input="mask-cpf" inputmode="numeric" placeholder="000.000.000-00"></label>
        <label>Data de nascimento <input type="date" name="dataNascimento" value="${esc(x.dataNascimento || '')}" max="${todayStr()}"></label>
      </div>
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
        <button class="btn primary">Salvar paciente</button>
      </div>
    </form>`);
}

function modalEtapa(e = null) {
  const x = e || { ativo: true, custo: 0, faturamento: 0 };
  openModal(e ? `Editar etapa — ${e.nome}` : 'Nova etapa', `
    <form data-form="etapa" class="form-stack">
      <input type="hidden" name="id" value="${esc(x.id || '')}">
      <label>Nome da etapa <input name="nome" required value="${esc(x.nome || '')}"></label>
      <div class="grid-2">
        <label>Custo (R$) <input name="custo" type="number" min="0" step="0.01" required value="${x.custo}"></label>
        <label>Valor cobrado / faturamento (R$) <input name="faturamento" type="number" min="0" step="0.01" required value="${x.faturamento}"></label>
      </div>
      <label class="check"><input type="checkbox" name="perguntaCobranca" ${x.perguntaCobranca ? 'checked' : ''}>
        Perguntar “Gera cobrança?” na entrada (quando “Não”, faturamento = R$ 0,00)</label>
      <label class="check"><input type="checkbox" name="ativo" ${x.ativo ? 'checked' : ''}> Etapa ativa (aparece na entrada de trabalhos)</label>
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
        <button class="btn primary">Salvar etapa</button>
      </div>
    </form>`);
}

function modalUsuario(u = null) {
  const x = u || { perfil: 'recepcao', ativo: true };
  openModal(u ? 'Editar usuário' : 'Novo usuário', `
    <form data-form="usuario" class="form-stack" autocomplete="off">
      <input type="hidden" name="id" value="${esc(x.id || '')}">
      <label>Nome <input name="nome" required value="${esc(x.nome || '')}"></label>
      <div class="grid-2">
        <label>Usuário (login) <input name="login" required value="${esc(x.login || '')}" autocapitalize="none"></label>
        <label>Perfil
          <select name="perfil">${Object.entries(PERFIS).map(([k, v]) => `<option value="${k}" ${x.perfil === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
      </div>
      <label>${u ? 'Nova senha (deixe em branco para manter)' : 'Senha'}
        <input name="senha" type="password" autocomplete="new-password" ${u ? '' : 'required'} minlength="4"></label>
      <label class="check"><input type="checkbox" name="ativo" ${x.ativo ? 'checked' : ''}> Acesso ativo</label>
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
        <button class="btn primary">Salvar usuário</button>
      </div>
    </form>`);
}

async function modalEditarTrabalho(id) {
  const t = await repo.getTrabalho(id);
  const c = state.cache;
  const podeEtapa = t.status === STATUS.A_COMECAR || t.status === STATUS.EM_ANDAMENTO;
  const etp = c.etp[t.etapaId];
  openModal(`Editar trabalho ${numTrab(t.numero)}`, `
    <form data-form="editar-trabalho" class="form-stack">
      <input type="hidden" name="id" value="${t.id}">
      <label>Descrição <textarea name="descricao" rows="3" required>${esc(t.descricao)}</textarea></label>
      <label>Etapa
        <select name="etapaId" ${podeEtapa ? '' : 'disabled'} data-change="editar-etapa">
          ${c.etapas.filter((e) => e.ativo || e.id === t.etapaId).map((e) => `<option value="${e.id}" data-pergunta="${e.perguntaCobranca ? 1 : 0}" ${e.id === t.etapaId ? 'selected' : ''}>${esc(e.nome)}</option>`).join('')}
        </select>
        ${podeEtapa ? '' : '<small class="muted">A etapa não pode ser alterada após o término (já registrada no financeiro).</small>'}
      </label>
      <div class="cobranca-box" id="edit-cobranca" ${etp && etp.perguntaCobranca && podeEtapa ? '' : 'hidden'}>
        <span>Gera cobrança?</span>
        <label class="radio"><input type="radio" name="geraCobranca" value="sim" ${t.geraCobranca ? 'checked' : ''}> Sim</label>
        <label class="radio"><input type="radio" name="geraCobranca" value="nao" ${t.geraCobranca ? '' : 'checked'}> Não</label>
      </div>
      <div class="grid-2">
        <label>Data de recebimento <input type="date" name="dataRecebimento" required value="${t.dataRecebimento}"></label>
        <label>Data prazo de entrega <input type="date" name="dataPrazo" required value="${t.dataPrazo}"></label>
      </div>
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="detalhes" data-id="${t.id}">Cancelar</button>
        <button class="btn primary">Salvar alterações</button>
      </div>
    </form>`);
}

async function abrirHistoricoPaciente(id) {
  const c = state.cache;
  const p = c.pac[id];
  if (!p) return;
  const trabs = c.trabalhos.filter((t) => t.pacienteId === id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  openModal(`Histórico — ${p.nome}`, `
    <p class="muted">${esc(c.cli[p.clienteId] ? c.cli[p.clienteId].nome : '')} · CPF ${esc(fmtCPF(p.cpf))} · Nasc. ${fmtDate(p.dataNascimento)} ${idade(p.dataNascimento)}</p>
    ${trabs.length ? `<div class="table-wrap"><table class="tabela responsive">
      <thead><tr><th>Nº</th><th>Etapa</th><th>Recebido</th><th>Prazo</th><th>Alerta</th><th>Status</th><th></th></tr></thead>
      <tbody>${trabs.map((t) => `<tr>
        <td data-label="Nº">${numTrab(t.numero)}</td>
        <td data-label="Etapa">${esc(nomeEtapa(c, t))}<br><small class="muted">${esc(t.descricao)}</small></td>
        <td data-label="Recebido">${fmtDate(t.dataRecebimento)}</td>
        <td data-label="Prazo">${fmtDate(t.dataPrazo)}</td>
        <td data-label="Alerta">${badgePrazo(t)}</td>
        <td data-label="Status">${badgeStatus(t.status)}</td>
        <td class="acoes"><button class="btn ghost xs" data-action="detalhes" data-id="${t.id}">Ver</button></td>
      </tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum trabalho para este paciente.</p>'}
    ${pode.editar(state.user) ? `<div class="form-actions"><button class="btn primary" data-action="nova-entrada-paciente" data-id="${p.id}">${ico('plus')}Novo trabalho para este paciente</button></div>` : ''}`,
  { size: 'lg' });
}


/* ==========================================================================
   12. AÇÕES (cliques)
   ========================================================================== */
const ACTIONS = {
  'nav': (el) => { state.view = el.dataset.view; render(); $('#view').focus(); window.scrollTo(0, 0); },
  'logout': () => { closeModal(true); Session.clear(); state.user = null; state.view = null; render(); },
  'login-rapido': (el) => { $('#login-user').value = el.dataset.login; $('#login-screen input[name=senha]').focus(); },
  'fechar-modal': () => closeModal(),
  'confirm-sim': () => { const r = state.confirmResolve; state.confirmResolve = null; closeModal(); r && r(true); },
  'confirm-nao': () => closeModal(),

  'detalhes': (el) => abrirDetalhes(el.dataset.id),
  'ver-anexo': (el) => abrirAnexo(el.dataset.id, el.dataset.trab),
  'remover-anexo': async (el) => {
    const trab = el.dataset.trab;
    if (!await confirmar('Remover este anexo?', { ok: 'Remover', perigo: true })) return abrirDetalhes(trab);
    await repo.removerAnexo(el.dataset.id, state.user);
    toast('Anexo removido.');
    await render(); abrirDetalhes(trab);
  },

  'iniciar': async (el) => {
    await repo.iniciarTrabalho(el.dataset.id, state.user);
    toast('Trabalho iniciado — status “Em andamento”.');
    closeModal(); render();
  },
  'concluir': async (el) => {
    const t = await repo.getTrabalho(el.dataset.id);
    const pac = state.cache.pac[t.pacienteId];
    if (!await confirmar(`Marcar o trabalho ${numTrab(t.numero)} de <b>${esc(pac ? pac.nome : '')}</b> como <b>terminado</b>?<br><small class="muted">Ele vai para “Trabalhos prontos” da recepção e a etapa é registrada no financeiro.</small>`, { ok: 'Trabalho terminado' })) return;
    await repo.concluirTrabalho(t.id, state.user);
    toast('Trabalho terminado — “Pronto para envio”.');
    render();
  },
  'enviar': async (el) => {
    const t = await repo.getTrabalho(el.dataset.id);
    const pac = state.cache.pac[t.pacienteId];
    if (!await confirmar(`Confirmar que o trabalho ${numTrab(t.numero)} de <b>${esc(pac ? pac.nome : '')}</b> foi <b>enviado</b> ao cliente?`, { ok: 'Trabalho enviado' })) return;
    await repo.enviarTrabalho(t.id, state.user);
    toast('Trabalho enviado registrado.');
    render();
  },
  'editar-trabalho': (el) => modalEditarTrabalho(el.dataset.id),
  'excluir-trabalho': async (el) => {
    if (!await confirmar('Excluir este trabalho definitivamente? Anexos e histórico também serão apagados.', { ok: 'Excluir', perigo: true })) return;
    await repo.excluirTrabalho(el.dataset.id);
    toast('Trabalho excluído.');
    render();
  },

  'limpar-entrada': () => { render(); },
  'remover-arquivo-entrada': (el) => {
    const [f] = state.entradaArquivos.splice(Number(el.dataset.i), 1);
    if (f && f._url) URL.revokeObjectURL(f._url);
    renderPreviewArquivos();
  },
  'nova-entrada-paciente': (el) => {
    const p = state.cache.pac[el.dataset.id];
    if (!p) return;
    state.entradaPrefill = { clienteId: p.clienteId, pacienteId: p.id };
    closeModal();
    state.view = 'entrada';
    render();
  },

  'novo-cliente': (el) => modalCliente(null, el.dataset.origem || ''),
  'editar-cliente': (el) => modalCliente(state.cache.cli[el.dataset.id]),
  'excluir-cliente': async (el) => {
    const cli = state.cache.cli[el.dataset.id];
    if (!await confirmar(`Excluir o cliente <b>${esc(cli.nome)}</b> e seus pacientes?`, { ok: 'Excluir', perigo: true })) return;
    await repo.removerCliente(cli.id);
    state.clienteSel = null;
    toast('Cliente excluído.');
    render();
  },
  'sel-cliente': (el) => { state.clienteSel = el.dataset.id; render(); },
  'filtro-tipo-cliente': (el) => { state.filtroClientes.tipo = el.dataset.tipo; state.clienteSel = null; render(); },
  'novo-paciente': (el) => modalPaciente(null, el.dataset.cliente),
  'editar-paciente': (el) => modalPaciente(state.cache.pac[el.dataset.id]),
  'historico-paciente': (el) => abrirHistoricoPaciente(el.dataset.id),

  'nova-etapa': () => modalEtapa(),
  'editar-etapa': (el) => modalEtapa(state.cache.etp[el.dataset.id]),

  'novo-usuario': () => modalUsuario(),
  'editar-usuario': (el) => modalUsuario(state.cache.usr[el.dataset.id]),
  'toggle-usuario': async (el) => {
    const u = state.cache.usr[el.dataset.id];
    await repo.salvarUsuario({ ...u, ativo: !u.ativo }, state.user);
    toast(u.ativo ? 'Acesso desativado.' : 'Acesso ativado.');
    render();
  },

  'ir-trabalhos': (el) => {
    state.filtroTrab = { busca: '', status: el.dataset.status || 'ativos', prazo: el.dataset.prazo || '', clienteId: '' };
    state.view = 'trabalhos';
    render();
  },
  'exportar-csv': async () => {
    const lista = filtrarConcluidas(await repo.listEtapasConcluidas());
    const n = (v) => (Number(v) || 0).toFixed(2).replace('.', ',');
    const q = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const linhas = [['Data/hora', 'Cliente', 'Tipo', 'Paciente', 'Etapa', 'Gera cobrança', 'Técnico', 'Custo', 'Faturamento', 'Lucro'].join(';')];
    lista.forEach((e) => linhas.push([q(fmtDateTime(e.concluidoEm)), q(e.clienteNome), q(TIPOS_CLIENTE[e.clienteTipo] || ''),
      q(e.pacienteNome), q(e.etapaNome), e.geraCobranca ? 'Sim' : 'Não', q(e.tecnicoNome), n(e.custo), n(e.faturamento), n(e.faturamento - e.custo)].join(';')));
    baixarArquivo(`etapas-concluidas-${todayStr()}.csv`, '﻿' + linhas.join('\r\n'), 'text/csv;charset=utf-8');
  },
  'exportar-backup': async () => {
    const dados = await repo.exportarBackup();
    baixarArquivo(`backup-controlelabprotese-${todayStr()}.json`, JSON.stringify(dados, null, 2), 'application/json');
    toast('Backup gerado.');
  },
  'carregar-demo': async () => {
    if (!await confirmar('Adicionar dados de demonstração aos dados atuais?', { ok: 'Carregar' })) return;
    await repo.carregarDemo(state.user);
    toast('Dados de demonstração carregados.');
    render();
  },
  'limpar-tudo': async () => {
    if (!await confirmar('<b>Apagar TODOS os dados</b> deste navegador? Esta ação não pode ser desfeita.', { ok: 'Apagar tudo', perigo: true })) return;
    await repo.limparTudo();
    Session.clear(); state.user = null;
    toast('Dados apagados. Entre novamente.');
    render();
  },
};


/* ==========================================================================
   13. FORMULÁRIOS (submit)
   ========================================================================== */
const formData = (f) => Object.fromEntries(new FormData(f).entries());

const FORMS = {
  login: async (f) => {
    const d = formData(f);
    const u = await repo.autenticar(d.login, d.senha);
    Session.set(u, repo.tokenSessao || null);
    state.user = u;
    if (!PERFIS_TODOS[u.perfil]) throw new Error('Perfil desconhecido.');
    state.view = VIEW_INICIAL[u.perfil];
    f.reset();
    render();
  },

  entrada: async (f) => {
    const d = formData(f);
    const etapaOpt = $('#ent-etapa').selectedOptions[0];
    if (etapaOpt && etapaOpt.dataset.pergunta === '1') {
      if (!d.geraCobranca) throw new Error(`Informe se o ${etapaOpt.textContent} gera cobrança.`);
      d.geraCobranca = d.geraCobranca === 'sim';
    } else delete d.geraCobranca;
    if (d.cpf && !validarCPF(d.cpf)) {
      if (!await confirmar('O CPF informado parece inválido. Deseja salvar mesmo assim?', { ok: 'Salvar assim mesmo' })) return;
    }
    const btn = f.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const t = await repo.criarTrabalho(d, state.user);
      const falhas = [];
      for (const file of state.entradaArquivos) {
        try { await repo.adicionarAnexo(t.id, file, state.user); } catch (e) { falhas.push(e.message); }
      }
      state.entradaArquivos.forEach((x) => x._url && URL.revokeObjectURL(x._url));
      state.entradaArquivos = [];
      if (falhas.length) toast(`Trabalho salvo, mas ${falhas.length} anexo(s) falharam: ${falhas[0]}`, 'erro');
      else toast(`Trabalho ${numTrab(t.numero)} registrado — fila “A começar”.`);
      await render();
    } finally { btn.disabled = false; }
  },

  cliente: async (f) => {
    const cli = await repo.salvarCliente(formData(f));
    const origem = state.modalOrigem;
    closeModal();
    toast('Cliente salvo.');
    if (origem === 'entrada' && $('#ent-cliente')) {
      // Atualiza apenas o select, preservando o que já foi digitado no formulário.
      await carregarDados();
      const sel = $('#ent-cliente');
      let og = Array.from(sel.querySelectorAll('optgroup')).find((g) => g.label === TIPOS_CLIENTE[cli.tipo]);
      if (!og) { og = document.createElement('optgroup'); og.label = TIPOS_CLIENTE[cli.tipo]; sel.appendChild(og); }
      const opt = document.createElement('option');
      opt.value = cli.id; opt.textContent = cli.nome;
      og.appendChild(opt);
      sel.value = cli.id;
      await atualizarPacientesEntrada();
      return;
    }
    state.clienteSel = cli.id;
    render();
  },

  paciente: async (f) => {
    const d = formData(f);
    if (d.cpf && !validarCPF(d.cpf)) toast('Atenção: o CPF informado parece inválido.', 'aviso');
    await repo.salvarPaciente(d);
    closeModal();
    toast('Paciente salvo.');
    render();
  },

  etapa: async (f) => {
    const d = formData(f);
    d.perguntaCobranca = !!f.perguntaCobranca.checked;
    d.ativo = !!f.ativo.checked;
    await repo.salvarEtapa(d);
    closeModal();
    toast('Etapa salva.');
    render();
  },

  usuario: async (f) => {
    const d = formData(f);
    d.ativo = !!f.ativo.checked;
    const u = await repo.salvarUsuario(d, state.user);
    if (u.id === state.user.id) { state.user = u; }
    closeModal();
    toast('Usuário salvo.');
    render();
  },

  'editar-trabalho': async (f) => {
    const d = formData(f);
    d.geraCobranca = d.geraCobranca !== 'nao';
    await repo.atualizarTrabalho(d.id, d, state.user);
    toast('Trabalho atualizado.');
    await render();
    abrirDetalhes(d.id);
  },
};


/* ==========================================================================
   14. EVENTOS DE CAMPO (change / input)
   ========================================================================== */
let buscaTimer = null;
const CHANGES = {
  'entrada-cliente': () => {
    $('#ent-paciente-nome').value = '';
    $('#ent-cpf').value = '';
    $('#ent-nasc').value = '';
    return atualizarPacientesEntrada();
  },
  'entrada-etapa': () => toggleCobrancaEntrada(),
  'editar-etapa': (el) => {
    const opt = el.selectedOptions[0];
    $('#edit-cobranca').hidden = !(opt && opt.dataset.pergunta === '1');
  },
  'entrada-anexos': (el) => {
    Array.from(el.files || []).forEach((file) => {
      if (!/^image\//.test(file.type) && file.type !== 'application/pdf') {
        toast(`"${file.name}" ignorado: use imagem ou PDF.`, 'erro');
        return;
      }
      if (file.type === 'application/pdf' && file.size > APP_CONFIG.maxAnexoBytes) {
        toast(`"${file.name}" excede ${fmtBytes(APP_CONFIG.maxAnexoBytes)} (limite local).`, 'erro');
        return;
      }
      file._url = file.type.startsWith('image/') ? URL.createObjectURL(file) : null;
      state.entradaArquivos.push(file);
    });
    el.value = '';
    renderPreviewArquivos();
  },
  'anexar-trabalho': async (el) => {
    const id = el.dataset.id;
    const files = Array.from(el.files || []);
    let ok = 0;
    for (const file of files) {
      try { await repo.adicionarAnexo(id, file, state.user); ok++; } catch (e) { toast(e.message, 'erro'); }
    }
    if (ok) toast(`${ok} anexo(s) adicionado(s).`);
    await render();
    abrirDetalhes(id);
  },
  'filtro-trab': (el) => { state.filtroTrab[el.dataset.campo] = el.value; renderTabelaTrabalhos(); },
  'painel': (el) => {
    state.painel[el.dataset.campo] = el.value;
    if (el.dataset.campo === 'preset' && el.value === 'personalizado' && !state.painel.de) {
      const [de, ate] = [todayStr().slice(0, 7) + '-01', todayStr()];
      state.painel.de = de; state.painel.ate = ate;
    }
    render();
  },
  'importar-backup': async (el) => {
    const file = el.files && el.files[0];
    el.value = '';
    if (!file) return;
    let obj;
    try { obj = JSON.parse(await file.text()); } catch { throw new Error('Arquivo JSON inválido.'); }
    const n = obj && obj.dados && obj.dados.trabalhos ? obj.dados.trabalhos.length : 0;
    if (!await confirmar(`Importar o backup de ${esc(fmtDateTime(obj.exportadoEm))} com ${n} trabalho(s)? <b>Os dados atuais serão substituídos.</b>`, { ok: 'Importar', perigo: true })) return;
    toast('Importando… isso pode levar alguns segundos.');
    await repo.importarBackup(obj);
    const u = await repo.getUsuario(state.user.id);
    if (!u || !u.ativo) { Session.clear(); state.user = null; toast('Backup importado. Entre novamente.'); }
    else { state.user = u; toast('Backup importado com sucesso.'); }
    render();
  },
};
const INPUTS = {
  'mask-cpf': (el) => { el.value = maskCPF(el.value); },
  'entrada-paciente': (el) => {
    const lista = state.entradaPacientes || [];
    const p = lista.find((x) => norm(x.nome) === norm(el.value.trim()));
    if (p) { preencherPaciente(p); return; }
    if ($('#ent-paciente-id').value) {
      $('#ent-paciente-id').value = '';
      $('#ent-cpf').value = '';
      $('#ent-nasc').value = '';
    }
    $('#ent-paciente-info').innerHTML = el.value.trim()
      ? (($('#ent-cliente').value) ? `<span class="novo-text">${ico('user-plus')} Novo paciente — será cadastrado neste cliente ao salvar.</span>` : '<span class="muted">Selecione o cliente primeiro.</span>')
      : '<span class="muted">Digite o nome para buscar.</span>';
  },
  'filtro-trab': (el) => {
    state.filtroTrab[el.dataset.campo] = el.value;
    clearTimeout(buscaTimer);
    buscaTimer = setTimeout(() => renderTabelaTrabalhos(), 150);
  },
  'filtro-clientes': (el) => {
    state.filtroClientes.busca = el.value;
    clearTimeout(buscaTimer);
    buscaTimer = setTimeout(async () => {
      state.clienteSel = null;
      await render();
      const inp = $('.cliente-lista input[type=search]');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    }, 300);
  },
};


/* ==========================================================================
   14-B. TROCA DE SENHA E ÁREA MASTER (gestão de laboratórios)
   ========================================================================== */
function modalTrocarSenha(obrigatorio = false) {
  openModal(obrigatorio ? 'Defina uma nova senha' : 'Alterar minha senha', `
    <form data-form="minha-senha" class="form-stack" autocomplete="off">
      ${obrigatorio ? `<p class="notice">Por segurança, troque a senha provisória antes de continuar.</p>` : ''}
      <input type="text" name="usuario" value="${esc(state.user.login || '')}" autocomplete="username" hidden>
      <label>Senha atual <input name="senhaAtual" type="password" required autocomplete="current-password"></label>
      <div class="grid-2">
        <label>Nova senha <input name="novaSenha" type="password" required minlength="6" autocomplete="new-password"></label>
        <label>Repita a nova senha <input name="confirmar" type="password" required minlength="6" autocomplete="new-password"></label>
      </div>
      <small class="muted">Mínimo de 6 caracteres e diferente da senha padrão.</small>
      <div class="form-actions">
        ${obrigatorio
          ? '<button type="button" class="btn ghost" data-action="logout">Sair</button>'
          : '<button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>'}
        <button class="btn primary">Salvar nova senha</button>
      </div>
    </form>`, { size: 'sm' });
  state.modalBloqueado = obrigatorio;
}

const STATUS_LAB = { ativo: 'Ativo', suspenso: 'Suspenso' };
state.filtroLabs = { busca: '', status: '' };
state.labs = [];

VIEWS.laboratorios = async () => {
  const labs = await repo.listLaboratorios();
  state.labs = labs;
  const f = state.filtroLabs;
  const q = norm(f.busca);
  const lista = labs.filter((l) => (!f.status || l.status === f.status) &&
    (!q || norm([l.nome, l.responsavel, l.documento, l.email, l.telefone, l.adminLogin].join(' ')).includes(q)));
  const ativos = labs.filter((l) => l.status === 'ativo').length;
  const abertos = labs.reduce((s, l) => s + (l.trabalhosAbertos || 0), 0);
  return pageHead('Laboratórios', 'Clientes que usam o sistema. Crie, suspenda, reative ou exclua o acesso de cada laboratório.',
    '<button class="btn primary" data-action="novo-lab">' + ico('plus') + 'Novo laboratório</button>') + `
  <div class="kpis">
    <div class="kpi kpi-fat"><span>Laboratórios</span><b>${labs.length}</b><small>cadastrados</small></div>
    <div class="kpi kpi-lucro"><span>Ativos</span><b>${ativos}</b><small>com acesso liberado</small></div>
    <div class="kpi kpi-custo"><span>Suspensos</span><b>${labs.length - ativos}</b><small>acesso bloqueado</small></div>
    <div class="kpi"><span>Trabalhos em aberto</span><b>${abertos}</b><small>somando todos os laboratórios</small></div>
  </div>
  <div class="card filtros">
    <input type="search" class="grow" placeholder="Buscar laboratório, responsável, contato ou login…" value="${esc(f.busca)}" data-input="filtro-labs">
    <select data-change="filtro-labs-status">
      <option value="">Todos os status</option>
      ${Object.entries(STATUS_LAB).map(([k, v]) => `<option value="${k}" ${f.status === k ? 'selected' : ''}>${v}</option>`).join('')}
    </select>
  </div>
  ${lista.length ? `<div class="card table-wrap"><table class="tabela responsive">
    <thead><tr><th>Laboratório</th><th>Contato</th><th>Admin</th><th class="num">Usuários</th><th class="num">Trabalhos</th><th>Último trabalho</th><th>Status</th><th></th></tr></thead>
    <tbody>${lista.map((l) => `<tr class="${l.status === 'ativo' ? '' : 'inativo-lab'}">
      <td data-label="Laboratório"><b>${esc(l.nome)}</b><br><small class="muted">${esc(l.responsavel || '')}${l.documento ? ' · ' + esc(l.documento) : ''}</small></td>
      <td data-label="Contato">${esc(l.telefone || '—')}<br><small class="muted">${esc(l.email || '')}</small></td>
      <td data-label="Admin"><code>${esc(l.adminLogin || '—')}</code></td>
      <td data-label="Usuários" class="num">${l.totalUsuarios || 0}</td>
      <td data-label="Trabalhos" class="num">${l.trabalhosAbertos || 0} em aberto<br><small class="muted">${l.totalTrabalhos || 0} no total</small></td>
      <td data-label="Último trabalho">${l.ultimoTrabalhoEm ? fmtDate(l.ultimoTrabalhoEm) : '—'}<br><small class="muted">cliente desde ${fmtDate(l.createdAt)}</small></td>
      <td data-label="Status"><span class="pill ${l.status === 'ativo' ? 'ok' : 'susp'}">${STATUS_LAB[l.status]}</span></td>
      <td class="acoes acoes-lab">
        <button class="btn ghost xs" data-action="usuarios-lab" data-id="${l.id}">Usuários</button>
        <button class="btn ghost xs" data-action="editar-lab" data-id="${l.id}">Editar</button>
        <button class="btn ${l.status === 'ativo' ? 'ghost' : 'success'} xs" data-action="status-lab" data-id="${l.id}">${l.status === 'ativo' ? 'Suspender' : 'Reativar'}</button>
        <button class="btn ghost xs danger-text" data-action="excluir-lab" data-id="${l.id}">Excluir</button>
      </td></tr>`).join('')}</tbody></table></div>`
    : `<div class="card empty">${labs.length ? 'Nenhum laboratório encontrado com esses filtros.' : 'Nenhum laboratório cadastrado ainda. Clique em “+ Novo laboratório”.'}</div>`}`;
};

function modalLaboratorio(lab = null) {
  const x = lab || {};
  openModal(lab ? `Editar — ${lab.nome}` : 'Novo laboratório', `
    <form data-form="laboratorio" class="form-stack">
      <input type="hidden" name="id" value="${esc(x.id || '')}">
      <label>Nome do laboratório <input name="nome" required value="${esc(x.nome || '')}"></label>
      <div class="grid-2">
        <label>Responsável <input name="responsavel" value="${esc(x.responsavel || '')}"></label>
        <label>CNPJ / CPF <input name="documento" value="${esc(x.documento || '')}"></label>
        <label>Telefone / WhatsApp <input name="telefone" value="${esc(x.telefone || '')}" inputmode="tel"></label>
        <label>E-mail <input name="email" type="email" value="${esc(x.email || '')}"></label>
      </div>
      <label>Observações <textarea name="observacoes" rows="2">${esc(x.observacoes || '')}</textarea></label>
      ${lab ? '' : `
      <fieldset class="sub-box">
        <legend>Acesso do administrador do laboratório</legend>
        <div class="grid-2">
          <label>Nome do administrador <input name="adminNome" placeholder="Ex.: Maria Souza"></label>
          <label>Usuário (login) <input name="adminLogin" required autocapitalize="none" placeholder="Ex.: admin.labsorriso"></label>
        </div>
        <small class="muted">Senha inicial: <b>${SENHA_PADRAO}</b> — o sistema pede a troca no primeiro acesso. As 6 etapas padrão são criadas automaticamente.</small>
      </fieldset>`}
      <div class="form-actions">
        <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
        <button class="btn primary">${lab ? 'Salvar alterações' : 'Criar laboratório'}</button>
      </div>
    </form>`);
}

async function abrirUsuariosLab(labId) {
  const lab = state.labs.find((l) => l.id === labId);
  const usuarios = await repo.listUsuariosLaboratorio(labId);
  openModal(`Usuários — ${lab ? lab.nome : ''}`, `
    <p class="muted">Use <b>Resetar senha</b> quando alguém esquecer a senha: ela volta para <b>${SENHA_PADRAO}</b> e a pessoa define uma nova no próximo acesso.</p>
    ${usuarios.length ? `<div class="table-wrap"><table class="tabela responsive">
      <thead><tr><th>Nome</th><th>Usuário</th><th>Perfil</th><th>Situação</th><th></th></tr></thead>
      <tbody>${usuarios.map((u) => `<tr class="${u.ativo ? '' : 'inativo'}">
        <td data-label="Nome"><b>${esc(u.nome)}</b>${u.trocarSenha ? '<br><small class="muted">aguardando troca de senha</small>' : ''}</td>
        <td data-label="Usuário"><code>${esc(u.login)}</code></td>
        <td data-label="Perfil"><span class="role-badge role-${u.perfil}">${PERFIS_TODOS[u.perfil] || u.perfil}</span></td>
        <td data-label="Situação">${u.ativo ? '<span class="pill ok">Ativo</span>' : '<span class="pill off">Inativo</span>'}</td>
        <td class="acoes">
          <button class="btn ghost xs" data-action="reset-senha" data-lab="${labId}" data-id="${u.id}" data-nome="${esc(u.nome)}">Resetar senha</button>
          <button class="btn ghost xs" data-action="toggle-usuario-lab" data-lab="${labId}" data-id="${u.id}" data-ativo="${u.ativo ? 1 : 0}">${u.ativo ? 'Desativar' : 'Ativar'}</button>
        </td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nenhum usuário neste laboratório.</p>'}`, { size: 'lg' });
}

Object.assign(ACTIONS, {
  'minha-senha': () => modalTrocarSenha(false),
  'novo-lab': () => modalLaboratorio(),
  'editar-lab': (el) => modalLaboratorio(state.labs.find((l) => l.id === el.dataset.id)),
  'usuarios-lab': (el) => abrirUsuariosLab(el.dataset.id),
  'status-lab': async (el) => {
    const lab = state.labs.find((l) => l.id === el.dataset.id);
    const suspender = lab.status === 'ativo';
    const ok = await confirmar(suspender
      ? `Suspender o acesso de <b>${esc(lab.nome)}</b>?<br><small class="muted">Ninguém do laboratório consegue entrar até você reativar. Os dados ficam guardados.</small>`
      : `Reativar o acesso de <b>${esc(lab.nome)}</b>?`, { ok: suspender ? 'Suspender' : 'Reativar', perigo: suspender });
    if (!ok) return;
    await repo.atualizarLaboratorio(lab.id, { status: suspender ? 'suspenso' : 'ativo' });
    toast(suspender ? 'Laboratório suspenso.' : 'Laboratório reativado.');
    render();
  },
  'excluir-lab': (el) => {
    const lab = state.labs.find((l) => l.id === el.dataset.id);
    openModal('Excluir laboratório', `
      <form data-form="excluir-lab" class="form-stack">
        <input type="hidden" name="id" value="${esc(lab.id)}">
        <p class="confirm-msg">Isso apaga <b>definitivamente</b> o laboratório <b>${esc(lab.nome)}</b>, com todos os usuários, clientes, pacientes, trabalhos, financeiro e anexos. Não há como desfazer.</p>
        <p class="muted">Se a ideia é só bloquear o acesso, use <b>Suspender</b>.</p>
        <label>Para confirmar, digite o nome do laboratório: <b>${esc(lab.nome)}</b>
          <input name="confirmarNome" required autocomplete="off"></label>
        <div class="form-actions">
          <button type="button" class="btn ghost" data-action="fechar-modal">Cancelar</button>
          <button class="btn danger">Excluir definitivamente</button>
        </div>
      </form>`, { size: 'sm' });
  },
  'reset-senha': async (el) => {
    const { lab, id, nome } = el.dataset;
    if (!await confirmar(`Redefinir a senha de <b>${esc(nome)}</b> para <b>${SENHA_PADRAO}</b>?<br><small class="muted">Na próxima entrada, o sistema pede uma senha nova. Se o acesso estiver desativado, ele é reativado.</small>`, { ok: 'Resetar senha' })) {
      return abrirUsuariosLab(lab);
    }
    await repo.resetarSenhaUsuario(lab, id);
    toast(`Senha de ${nome} redefinida para ${SENHA_PADRAO}.`);
    abrirUsuariosLab(lab);
  },
  'toggle-usuario-lab': async (el) => {
    await repo.ativarUsuarioLaboratorio(el.dataset.lab, el.dataset.id, el.dataset.ativo !== '1');
    toast(el.dataset.ativo === '1' ? 'Usuário desativado.' : 'Usuário ativado.');
    abrirUsuariosLab(el.dataset.lab);
  },
});

Object.assign(FORMS, {
  'minha-senha': async (f) => {
    const d = formData(f);
    if (d.novaSenha !== d.confirmar) throw new Error('A confirmação não confere com a nova senha.');
    const u = await repo.trocarMinhaSenha(state.user, d.senhaAtual, d.novaSenha);
    state.user = { ...state.user, ...u, trocarSenha: false };
    closeModal(true);
    toast('Senha alterada com sucesso.');
    render();
  },
  laboratorio: async (f) => {
    const d = formData(f);
    if (d.id) {
      const { id, ...dados } = d;
      await repo.atualizarLaboratorio(id, dados);
      closeModal(); toast('Laboratório atualizado.'); render();
      return;
    }
    delete d.id;
    const lab = await repo.criarLaboratorio(d);
    openModal('Laboratório criado', `
      <p>O laboratório <b>${esc(lab.nome)}</b> está pronto. Envie estes dados de acesso ao responsável:</p>
      <pre class="credenciais">Endereço: ${esc(location.origin + location.pathname)}
Usuário: ${esc(String(d.adminLogin).trim().toLowerCase())}
Senha provisória: ${SENHA_PADRAO}</pre>
      <p class="muted">No primeiro acesso, o sistema pede uma senha nova.</p>
      <div class="form-actions"><button class="btn primary" data-action="fechar-modal">Ok</button></div>`, { size: 'sm' });
    render();
  },
  'excluir-lab': async (f) => {
    const d = formData(f);
    await repo.excluirLaboratorio(d.id, d.confirmarNome.trim());
    closeModal(); toast('Laboratório excluído.'); render();
  },
});
Object.assign(INPUTS, {
  'filtro-labs': (el) => {
    state.filtroLabs.busca = el.value;
    clearTimeout(buscaTimer);
    buscaTimer = setTimeout(async () => {
      await render();
      const inp = $('input[data-input=filtro-labs]');
      if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
    }, 300);
  },
});
Object.assign(CHANGES, { 'filtro-labs-status': (el) => { state.filtroLabs.status = el.value; render(); } });


/* ==========================================================================
   15. LIGAÇÃO DOS EVENTOS E INICIALIZAÇÃO
   ========================================================================== */
async function executar(fn, ...args) {
  try { await fn(...args); }
  catch (e) { console.error(e); toast(e.message || 'Ocorreu um erro.', 'erro'); }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const fn = ACTIONS[el.dataset.action];
  if (!fn) return;
  e.preventDefault();
  executar(fn, el, e);
});
document.addEventListener('submit', (e) => {
  const f = e.target;
  const fn = FORMS[f.dataset.form];
  if (!fn) return;
  e.preventDefault();
  if (!f.checkValidity()) { f.reportValidity(); return; }
  executar(fn, f);
});
document.addEventListener('change', (e) => {
  const fn = CHANGES[e.target.dataset && e.target.dataset.change];
  if (fn) executar(fn, e.target);
});
document.addEventListener('input', (e) => {
  const fn = INPUTS[e.target.dataset && e.target.dataset.input];
  if (fn) executar(fn, e.target);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').hidden) executar(ACTIONS['fechar-modal']);
});

// Atualiza os alertas de prazo quando o dia vira (aba aberta de um dia para o outro).
let diaAtual = todayStr();
setInterval(() => {
  if (todayStr() !== diaAtual && $('#modal').hidden) { diaAtual = todayStr(); render(); }
}, 60 * 1000);

(async function iniciar() {
  try {
    await repo.init();
    const s = Session.get();
    if (s && s.usuarioId) {
      try {
        const u = await repo.usuarioAtual(s.usuarioId);
        if (u && u.ativo) { state.user = u; state.view = VIEW_INICIAL[u.perfil]; }
        else Session.clear();
      } catch (e) {
        Session.clear();
        if (!/Sessão/.test(e.message)) toast(e.message, 'erro');
      }
    }
  } catch (e) {
    console.error(e);
    toast('Não foi possível iniciar o armazenamento: ' + e.message, 'erro');
  }
  render();
})();
