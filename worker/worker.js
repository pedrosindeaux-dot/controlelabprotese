/* ==========================================================================
   controlelabprotese-api — Cloudflare Worker (D1 + R2)
   --------------------------------------------------------------------------
   Bindings necessários (Settings → Bindings do Worker):
     DB      → D1 database  "controlelabprotese-db"
     BUCKET  → R2 bucket    "controlelabprotese-anexos"
   Variáveis (Settings → Variables and Secrets):
     AUTH_SECRET     (Secret)  texto longo aleatório para assinar os tokens
     ALLOWED_ORIGINS (Text)    ex.: https://pedrosindeaux-dot.github.io
   ========================================================================== */

const TOKEN_HORAS = 24 * 7;
const MAX_ANEXO_BYTES = 10 * 1024 * 1024;

/* Colunas permitidas por tabela (camelCase no app ⇄ snake_case no D1). */
const TABELAS = {
  usuarios: { cols: ['id', 'nome', 'login', 'senhaHash', 'perfil', 'ativo', 'createdAt', 'updatedAt'], bool: ['ativo'] },
  clientes: { cols: ['id', 'nome', 'tipo', 'documento', 'telefone', 'email', 'observacoes', 'createdAt', 'updatedAt'], bool: [] },
  pacientes: { cols: ['id', 'clienteId', 'nome', 'cpf', 'dataNascimento', 'createdAt', 'updatedAt'], bool: [] },
  etapas: { cols: ['id', 'nome', 'ordem', 'custo', 'faturamento', 'perguntaCobranca', 'ativo', 'createdAt', 'updatedAt'], bool: ['perguntaCobranca', 'ativo'] },
  trabalhos: {
    cols: ['id', 'numero', 'clienteId', 'pacienteId', 'etapaId', 'descricao', 'geraCobranca', 'dataRecebimento', 'dataPrazo',
      'status', 'criadoPorId', 'tecnicoId', 'enviadoPorId', 'iniciadoEm', 'concluidoEm', 'enviadoEm', 'createdAt', 'updatedAt'],
    bool: ['geraCobranca'],
  },
  trabalho_eventos: { cols: ['id', 'trabalhoId', 'tipo', 'descricao', 'usuarioId', 'usuarioNome', 'createdAt', 'updatedAt'], bool: [] },
  etapas_concluidas: {
    cols: ['id', 'trabalhoId', 'clienteId', 'pacienteId', 'etapaId', 'clienteNome', 'clienteTipo', 'pacienteNome', 'etapaNome',
      'geraCobranca', 'custo', 'faturamento', 'tecnicoId', 'tecnicoNome', 'concluidoEm', 'createdAt', 'updatedAt'],
    bool: ['geraCobranca'],
  },
  anexos: { cols: ['id', 'trabalhoId', 'nome', 'mimeType', 'tamanho', 'armazenamento', 'r2Key', 'anexoUrl', 'createdAt', 'updatedAt'], bool: [] },
};

/* Quem pode escrever em cada tabela (leitura: qualquer usuário logado). */
const ESCRITA = {
  usuarios: ['admin'],
  clientes: ['admin', 'recepcao'],
  pacientes: ['admin', 'recepcao'],
  etapas: ['admin'],
  trabalhos: ['admin', 'recepcao', 'tecnico'], // regras finas em validarTrabalho()
  trabalho_eventos: ['admin', 'recepcao', 'tecnico'],
  etapas_concluidas: ['admin', 'tecnico'],
  anexos: ['admin', 'recepcao'],
};

/* Transições de status permitidas: [de, para, perfis]. */
const TRANSICOES = [
  ['a_comecar', 'em_andamento', ['admin', 'tecnico']],
  ['em_andamento', 'pronto_envio', ['admin', 'tecnico']],
  ['pronto_envio', 'enviado', ['admin', 'recepcao']],
];

/* Dados iniciais — gravados automaticamente no primeiro acesso, se o banco estiver vazio. */
const SEED_ADMIN = {
  id: 'usr_e495cc32-f077-4b99-93f8-7de338356517', nome: 'Administrador', login: 'admin', perfil: 'admin',
  senhaHash: 'sha256:17d1aa7260bdef305161e2391a14349a13549b5411d1f4ec5fa0d653a91b18cd',
};
const SEED_ETAPAS = [
  ['Grade', 40, 120, 0], ['Mont. Dentes', 60, 180, 0], ['Acrilização', 50, 150, 0],
  ['Plano de Cera', 20, 60, 0], ['Conserto', 30, 90, 1], ['Ajustes', 15, 50, 0],
];

/* ---------------- utilitários ---------------- */
const snake = (s) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());
const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const nowISO = () => new Date().toISOString();

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function deRow(tabela, row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) out[camel(k)] = v;
  for (const b of TABELAS[tabela].bool) if (b in out && out[b] !== null) out[b] = !!out[b];
  if (tabela === 'usuarios') delete out.senhaHash;
  return out;
}
function paraColunas(tabela, obj) {
  const def = TABELAS[tabela];
  const cols = [], vals = [];
  for (const c of def.cols) {
    if (!(c in obj) || obj[c] === undefined) continue;
    let v = obj[c];
    if (def.bool.includes(c)) v = v ? 1 : 0;
    else if (typeof v === 'boolean') v = v ? 1 : 0;
    else if (v !== null && typeof v === 'object') v = JSON.stringify(v);
    cols.push(snake(c)); vals.push(v);
  }
  return { cols, vals };
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlTxt = (txt) => b64url(new TextEncoder().encode(txt));
const deB64url = (s) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

async function hmac(secret, data) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}
async function hashSenha(senha) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('controlelabprotese::' + senha));
  return 'sha256:' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function criarToken(env, u) {
  const payload = b64urlTxt(JSON.stringify({ uid: u.id, exp: Date.now() + TOKEN_HORAS * 3600e3 }));
  return payload + '.' + await hmac(env.AUTH_SECRET, payload);
}
async function lerToken(env, req) {
  const h = req.headers.get('Authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  const [payload, sig] = tok.split('.');
  if (!payload || !sig || sig !== await hmac(env.AUTH_SECRET, payload)) throw new HttpError(401, 'Sessão inválida. Entre novamente.');
  const { uid, exp } = JSON.parse(deB64url(payload));
  if (Date.now() > exp) throw new HttpError(401, 'Sessão expirada. Entre novamente.');
  const u = await env.DB.prepare('SELECT * FROM usuarios WHERE id = ?').bind(uid).first();
  if (!u || !u.ativo) throw new HttpError(401, 'Acesso desativado. Entre novamente.');
  return deRow('usuarios', u);
}

function cors(env, req) {
  const origin = req.headers.get('Origin') || '';
  const permitidas = String(env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ok = !permitidas.length || permitidas.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : permitidas[0],
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (data, status = 200, headers = {}) =>
  new Response(data === null ? null : JSON.stringify(data), { status: data === null ? 204 : status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });

/* ---------------- dados iniciais ---------------- */
let seedVerificado = false;
async function garantirSeed(env) {
  if (seedVerificado) return;
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM usuarios').first('n');
  if (n > 0) { seedVerificado = true; return; }
  const t = nowISO();
  const stmts = [
    env.DB.prepare('INSERT INTO usuarios (id,nome,login,senha_hash,perfil,ativo,created_at,updated_at) VALUES (?,?,?,?,?,1,?,?)')
      .bind(SEED_ADMIN.id, SEED_ADMIN.nome, SEED_ADMIN.login, SEED_ADMIN.senhaHash, SEED_ADMIN.perfil, t, t),
  ];
  const ne = await env.DB.prepare('SELECT COUNT(*) AS n FROM etapas').first('n');
  if (!ne) {
    SEED_ETAPAS.forEach(([nome, custo, fat, perg], i) => stmts.push(
      env.DB.prepare('INSERT INTO etapas (id,nome,ordem,custo,faturamento,pergunta_cobranca,ativo,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?)')
        .bind('etp_' + crypto.randomUUID(), nome, i + 1, custo, fat, perg, t, t)));
  }
  stmts.push(env.DB.prepare("INSERT OR IGNORE INTO meta (chave, valor) VALUES ('seqTrabalho','0'), ('seededAt', ?)").bind(JSON.stringify(t)));
  await env.DB.batch(stmts);
  seedVerificado = true;
}

/* ---------------- regras de negócio ---------------- */
async function validarTrabalho(env, user, metodo, atual, body) {
  const p = user.perfil;
  if (metodo === 'POST' && !['admin', 'recepcao'].includes(p)) throw new HttpError(403, 'Apenas Recepção/Admin cadastram trabalhos.');
  if (metodo === 'DELETE') {
    if (p !== 'admin') throw new HttpError(403, 'Apenas o Admin exclui trabalhos.');
    if (atual.status !== 'a_comecar') throw new HttpError(409, 'Só é possível excluir trabalhos "A começar".');
  }
  if (metodo === 'PATCH') {
    if (body.status && body.status !== atual.status) {
      const ok = TRANSICOES.find(([de, para, perfis]) => de === atual.status && para === body.status && perfis.includes(p));
      if (!ok) throw new HttpError(409, `Mudança de status não permitida (${atual.status} → ${body.status}).`);
    } else if (p === 'tecnico') {
      throw new HttpError(403, 'O Técnico só pode iniciar e terminar trabalhos.');
    }
    if (atual.status === 'enviado') throw new HttpError(409, 'Trabalho já enviado não pode ser alterado.');
  }
}

/* ---------------- handlers ---------------- */
async function login(env, req) {
  const { login, senha } = await req.json();
  const u = await env.DB.prepare('SELECT * FROM usuarios WHERE lower(login) = lower(?)').bind(String(login || '').trim()).first();
  if (!u) throw new HttpError(401, 'Usuário não encontrado.');
  if (!u.ativo) throw new HttpError(403, 'Este acesso está desativado. Procure o administrador.');
  if (u.senha_hash !== await hashSenha(String(senha || ''))) throw new HttpError(401, 'Senha incorreta.');
  const usuario = deRow('usuarios', u);
  return json({ token: await criarToken(env, usuario), usuario });
}

async function crud(env, req, user, tabela, id, url) {
  const def = TABELAS[tabela];
  const m = req.method;

  if (m === 'GET') {
    if (id) {
      const row = deRow(tabela, await env.DB.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).bind(id).first());
      if (!row) throw new HttpError(404, 'Registro não encontrado.');
      return json(ocultar(tabela, row, user));
    }
    const where = [], binds = [];
    for (const [k, v] of url.searchParams) {
      if (def.cols.includes(k)) { where.push(`${snake(k)} = ?`); binds.push(v); }
    }
    const sql = `SELECT * FROM ${tabela}${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    return json(results.map((r) => ocultar(tabela, deRow(tabela, r), user)));
  }

  if (!ESCRITA[tabela].includes(user.perfil)) throw new HttpError(403, 'Seu perfil não tem permissão para esta ação.');

  if (m === 'POST') {
    const body = await req.json();
    const t = nowISO();
    const row = { ...body, id: body.id || `${tabela.slice(0, 3)}_${crypto.randomUUID()}`, createdAt: body.createdAt || t, updatedAt: t };
    if (tabela === 'trabalhos') {
      await validarTrabalho(env, user, 'POST', null, row);
      row.numero = ((await env.DB.prepare('SELECT MAX(numero) AS n FROM trabalhos').first('n')) || 0) + 1;
      row.status = 'a_comecar';
    }
    if (tabela === 'etapas_concluidas') {
      // Valores sempre calculados no servidor (o Técnico não recebe custo/faturamento).
      const trab = await env.DB.prepare('SELECT * FROM trabalhos WHERE id = ?').bind(row.trabalhoId).first();
      if (!trab) throw new HttpError(404, 'Trabalho não encontrado.');
      const etp = await env.DB.prepare('SELECT * FROM etapas WHERE id = ?').bind(trab.etapa_id).first();
      row.etapaId = trab.etapa_id;
      row.geraCobranca = trab.gera_cobranca !== 0;
      row.custo = etp ? Number(etp.custo) || 0 : 0;
      row.faturamento = trab.gera_cobranca === 0 ? 0 : (etp ? Number(etp.faturamento) || 0 : 0);
      row.tecnicoId = user.id; row.tecnicoNome = user.nome;
    }
    const { cols, vals } = paraColunas(tabela, row);
    await env.DB.prepare(`INSERT INTO ${tabela} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals).run();
    return json(deRow(tabela, await env.DB.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).bind(row.id).first()), 201);
  }

  if (!id) throw new HttpError(400, 'Informe o id.');
  const atualRaw = await env.DB.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).bind(id).first();
  if (!atualRaw) throw new HttpError(404, 'Registro não encontrado.');
  const atual = deRow(tabela, atualRaw);

  if (m === 'PATCH') {
    const body = await req.json();
    delete body.id; delete body.createdAt; delete body.numero;
    if (tabela === 'trabalhos') await validarTrabalho(env, user, 'PATCH', atual, body);
    if (tabela === 'usuarios' && body.senha) { body.senhaHash = await hashSenha(body.senha); }
    body.updatedAt = nowISO();
    const { cols, vals } = paraColunas(tabela, body);
    await env.DB.prepare(`UPDATE ${tabela} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...vals, id).run();
    return json(deRow(tabela, await env.DB.prepare(`SELECT * FROM ${tabela} WHERE id = ?`).bind(id).first()));
  }

  if (m === 'DELETE') {
    if (tabela === 'trabalhos') await validarTrabalho(env, user, 'DELETE', atual);
    if (tabela === 'usuarios') throw new HttpError(403, 'Usuários não são excluídos; desative o acesso.');
    if (tabela === 'anexos' && atual.r2Key) await env.BUCKET.delete(atual.r2Key);
    await env.DB.prepare(`DELETE FROM ${tabela} WHERE id = ?`).bind(id).run();
    return json(null);
  }
  throw new HttpError(405, 'Método não suportado.');
}

/** Valores financeiros só para o Admin. */
function ocultar(tabela, row, user) {
  if (tabela === 'etapas_concluidas' && user.perfil !== 'admin') return { ...row, custo: 0, faturamento: 0 };
  if (tabela === 'etapas' && user.perfil === 'tecnico') return { ...row, custo: 0, faturamento: 0 };
  return row;
}

async function uploadAnexo(env, req, user) {
  if (!ESCRITA.anexos.includes(user.perfil)) throw new HttpError(403, 'Sem permissão para anexar.');
  const fd = await req.formData();
  const trabalhoId = String(fd.get('trabalhoId') || '');
  const arquivo = fd.get('arquivo');
  if (!trabalhoId || !arquivo || typeof arquivo === 'string') throw new HttpError(400, 'Arquivo ou trabalho ausente.');
  const tipo = arquivo.type || 'application/octet-stream';
  if (!/^image\//.test(tipo) && tipo !== 'application/pdf') throw new HttpError(400, 'Use apenas imagem ou PDF.');
  if (arquivo.size > MAX_ANEXO_BYTES) throw new HttpError(413, `Arquivo acima de ${MAX_ANEXO_BYTES / 1024 / 1024} MB.`);
  const existe = await env.DB.prepare('SELECT id FROM trabalhos WHERE id = ?').bind(trabalhoId).first();
  if (!existe) throw new HttpError(404, 'Trabalho não encontrado.');
  const id = 'anx_' + crypto.randomUUID();
  const r2Key = `trabalhos/${trabalhoId}/${id}`;
  await env.BUCKET.put(r2Key, arquivo.stream(), { httpMetadata: { contentType: tipo }, customMetadata: { nome: arquivo.name || '' } });
  const t = nowISO();
  const row = { id, trabalhoId, nome: arquivo.name || 'anexo', mimeType: tipo, tamanho: arquivo.size, armazenamento: 'r2', r2Key, anexoUrl: `/api/anexos/${id}/arquivo`, createdAt: t, updatedAt: t };
  const { cols, vals } = paraColunas('anexos', row);
  await env.DB.prepare(`INSERT INTO anexos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals).run();
  return json(row, 201);
}

async function baixarAnexo(env, id) {
  const a = await env.DB.prepare('SELECT * FROM anexos WHERE id = ?').bind(id).first();
  if (!a || !a.r2_key) throw new HttpError(404, 'Anexo não encontrado.');
  const obj = await env.BUCKET.get(a.r2_key);
  if (!obj) throw new HttpError(404, 'Arquivo não encontrado no R2.');
  return new Response(obj.body, {
    headers: {
      'Content-Type': a.mime_type || 'application/octet-stream',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(a.nome || 'anexo')}`,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}

async function meta(env, req, user, chave) {
  if (req.method === 'GET') {
    const v = await env.DB.prepare('SELECT valor FROM meta WHERE chave = ?').bind(chave).first('valor');
    return json({ chave, valor: v == null ? null : JSON.parse(v) });
  }
  if (req.method === 'PUT') {
    if (!['admin', 'recepcao'].includes(user.perfil)) throw new HttpError(403, 'Sem permissão.');
    const { valor } = await req.json();
    await env.DB.prepare('INSERT INTO meta (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor')
      .bind(chave, JSON.stringify(valor)).run();
    return json({ chave, valor });
  }
  throw new HttpError(405, 'Método não suportado.');
}

/** Importa um backup JSON da versão local. Usuários NÃO são importados (ficam os da nuvem). */
async function importar(env, req, user) {
  if (user.perfil !== 'admin') throw new HttpError(403, 'Apenas o Admin importa backups.');
  const obj = await req.json();
  if (!obj || obj.app !== 'controlelabprotese' || !obj.dados) throw new HttpError(400, 'Arquivo de backup inválido.');
  const d = obj.dados;
  const ordem = ['clientes', 'pacientes', 'etapas', 'trabalhos', 'trabalho_eventos', 'etapas_concluidas'];
  const apagar = ['anexos', 'etapas_concluidas', 'trabalho_eventos', 'trabalhos', 'pacientes', 'clientes', 'etapas'];
  const antigos = await env.DB.prepare('SELECT r2_key FROM anexos WHERE r2_key IS NOT NULL').all();
  for (const a of antigos.results) await env.BUCKET.delete(a.r2_key);
  await env.DB.batch(apagar.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));

  const stmts = [];
  for (const t of ordem) {
    for (const r of d[t] || []) {
      const { cols, vals } = paraColunas(t, r);
      stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals));
    }
  }
  for (let i = 0; i < stmts.length; i += 80) await env.DB.batch(stmts.slice(i, i + 80));

  let anexos = 0;
  for (const a of d.anexos || []) {
    if (!a.dataUrl) continue;
    const [head, b64] = a.dataUrl.split(',');
    const mime = (head.match(/data:(.*?);/) || [])[1] || a.mimeType || 'application/octet-stream';
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const r2Key = `trabalhos/${a.trabalhoId}/${a.id}`;
    await env.BUCKET.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
    const row = { ...a, mimeType: mime, tamanho: bytes.length, armazenamento: 'r2', r2Key, anexoUrl: `/api/anexos/${a.id}/arquivo` };
    delete row.dataUrl;
    const { cols, vals } = paraColunas('anexos', row);
    await env.DB.prepare(`INSERT OR REPLACE INTO anexos (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).bind(...vals).run();
    anexos++;
  }
  const seq = (await env.DB.prepare('SELECT MAX(numero) AS n FROM trabalhos').first('n')) || 0;
  await env.DB.prepare("INSERT INTO meta (chave, valor) VALUES ('seqTrabalho', ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor").bind(String(seq)).run();
  return json({ ok: true, trabalhos: (d.trabalhos || []).length, anexos });
}

/* ---------------- roteador ---------------- */
export default {
  async fetch(req, env) {
    const headers = cors(env, req);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    try {
      if (!env.DB || !env.BUCKET || !env.AUTH_SECRET) throw new HttpError(500, 'Worker sem configuração: confira os bindings DB, BUCKET e o secret AUTH_SECRET.');
      const url = new URL(req.url);
      const partes = url.pathname.replace(/\/+$/, '').split('/').filter(Boolean).map(decodeURIComponent);
      if (partes[0] !== 'api') {
        return json({ app: 'controlelabprotese-api', ok: true });
      }
      await garantirSeed(env);
      let res;
      if (partes[1] === 'auth' && partes[2] === 'login' && req.method === 'POST') {
        res = await login(env, req);
      } else {
        const user = await lerToken(env, req);
        if (partes[1] === 'me') res = json(user);
        else if (partes[1] === 'meta' && partes[2]) res = await meta(env, req, user, partes[2]);
        else if (partes[1] === 'admin' && partes[2] === 'import' && req.method === 'POST') res = await importar(env, req, user);
        else if (partes[1] === 'anexos' && partes[2] === 'upload' && req.method === 'POST') res = await uploadAnexo(env, req, user);
        else if (partes[1] === 'anexos' && partes[3] === 'arquivo' && req.method === 'GET') res = await baixarAnexo(env, partes[2]);
        else if (TABELAS[partes[1]]) res = await crud(env, req, user, partes[1], partes[2], url);
        else throw new HttpError(404, 'Rota não encontrada.');
      }
      for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);
      return res;
    } catch (e) {
      const status = e.status || 500;
      let msg = e.message || 'Erro interno.';
      if (/row write limit|exceeded/i.test(msg)) msg = 'Limite diário gratuito do Cloudflare D1 atingido. Tente novamente após 21h (horário de Brasília).';
      if (/UNIQUE constraint failed: usuarios.login/.test(msg)) msg = 'Já existe um usuário com esse login.';
      return json({ erro: msg }, status, headers);
    }
  },
};
